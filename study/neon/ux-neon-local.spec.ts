/**
 * Temporary independent UX review script for PR #734 (Data workspace).
 * Tests Scenario A (new empty project) and Scenario B (10 sections, 50 lines, 1,000 shots)
 * using mocked IPC, UI-driven actions, screenshots, and Playwright video capture.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test, expect, type Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  waitForMapReady,
  waitForNoDialogs,
  getStationScreenPositions,
} from './helpers/app';

const OUT_DIR = '/tmp/ux734/neon';
const SHOT_DIR = path.join(OUT_DIR, 'screenshots');
fs.mkdirSync(SHOT_DIR, { recursive: true });

test.use({
  viewport: { width: 1440, height: 900 },
  video: { mode: 'on', size: { width: 1440, height: 900 } },
  actionTimeout: 10_000,
});

type StationRef = { line_id: number; station_index: number };
type E2EWindow = Window & {
  __E2E_MOCK_UNDO_EDITS__?: boolean;
  __MOCK_EXECUTE_BATCH_CALLS__?: unknown[][];
  __MOCK_CREATE_SHOT_CALLS__?: unknown[];
  __E2E_TEST__: {
    projectStore: {
      getState: () => {
        project: {
          name: string;
          cave_sections?: Array<{ id: number; name: string; color: string }>;
          lines: Array<{
            id: number;
            name: string | null;
            color: string;
            cave_section_id?: number | null;
            shots: Array<{
              id: number;
              length: number;
              azimuth_in: number;
              azimuth_out: number;
              depth_in: number;
              depth_out: number;
              left?: number | null;
              right?: number | null;
              comment?: string | null;
              kind?: string;
            }>;
          }>;
          station_merges?: Array<{ station_a: StationRef; station_b: StationRef }>;
          loop_closures?: Array<unknown>;
        } | null;
        stations: Array<{ station_ref: StationRef; name?: string | null; comment?: string | null }>;
        createLine: (payload: unknown, caveSectionId?: number | null) => Promise<{ success: boolean; line_id?: number }>;
        createCaveSection: (name: string, color: string, lineIds?: number[]) => Promise<{ success: boolean; cave_section_id?: number }>;
        mergeStations: (a: StationRef, b: StationRef) => Promise<unknown>;
        createLoopClosure: (a: StationRef, b: StationRef, strategy: string) => Promise<unknown>;
        undo: () => Promise<unknown>;
      };
    };
    uiStore: {
      getState: () => {
        appMode: string;
        activeDialog: string | null;
        placementMode: unknown;
        selection: unknown;
        sectionsPanelOpen: boolean;
        detailPanelOpen: boolean;
        dataTableOpen: boolean;
        setSelection: (s: unknown) => void;
      };
    };
    dataWorkspaceStore: {
      getState: () => {
        activeRowKey: string | null;
        mapPaneOpen: boolean;
        mapPaneWidth: number;
        filters: { lineIds: number[] | null; rowTypes: string };
        sort: { colKey: string; dir: string } | null;
        collapsedLines: number[];
        hiddenColumns: string[];
      };
    };
  };
};

interface StepResult {
  id: string;
  status: 'OK' | 'FRICTION' | 'BLOCKED' | 'ERROR';
  notes: string;
  screenshot?: string;
}

async function snap(page: Page, filename: string): Promise<string> {
  const full = path.join(SHOT_DIR, filename);
  await page.screenshot({ path: full, fullPage: false });
  return `screenshots/${filename}`;
}

async function getProjectSnapshot(page: Page) {
  return page.evaluate(() => {
    const st = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState();
    const ui = (window as unknown as E2EWindow).__E2E_TEST__.uiStore.getState();
    const dw = (window as unknown as E2EWindow).__E2E_TEST__.dataWorkspaceStore.getState();
    const p = st.project;
    return {
      appMode: ui.appMode,
      activeDialog: ui.activeDialog,
      placementMode: ui.placementMode !== null,
      sectionsPanelOpen: ui.sectionsPanelOpen,
      sectionsCount: p?.cave_sections?.length ?? 0,
      sections: (p?.cave_sections ?? []).map((s) => ({ id: s.id, name: s.name })),
      linesCount: p?.lines.length ?? 0,
      lines: (p?.lines ?? []).map((l) => ({
        id: l.id,
        name: l.name,
        sectionId: l.cave_section_id ?? null,
        shotsCount: l.shots.length,
        shotLengths: l.shots.map((sh) => sh.length),
      })),
      totalShots: (p?.lines ?? []).reduce((sum, l) => sum + l.shots.length, 0),
      stationsCount: st.stations.length,
      mergesCount: p?.station_merges?.length ?? 0,
      merges: p?.station_merges ?? [],
      closuresCount: p?.loop_closures?.length ?? 0,
      activeRowKey: dw.activeRowKey,
      mapPaneOpen: dw.mapPaneOpen,
      mapPaneWidth: dw.mapPaneWidth,
      sort: dw.sort,
      filterLineIds: dw.filters.lineIds,
      filterRowTypes: dw.filters.rowTypes,
      collapsedLines: dw.collapsedLines.length,
    };
  });
}

async function dismissAnyDialog(page: Page) {
  for (let i = 0; i < 4; i++) {
    const dlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible');
    if ((await dlg.count()) === 0) break;
    await page.keyboard.press('Escape');
    await page.waitForTimeout(150);
    const discardBtn = page.locator('[role="alertdialog"]:visible button, [role="dialog"]:visible button').filter({ hasText: /Discard|Cancel/i }).first();
    if (await discardBtn.isVisible().catch(() => false)) {
      await discardBtn.click().catch(() => {});
      await page.waitForTimeout(150);
    }
  }
}

async function enterDataMode(page: Page) {
  await dismissAnyDialog(page);
  const mode = await page.evaluate(() => (window as unknown as E2EWindow).__E2E_TEST__.uiStore.getState().appMode);
  if (mode !== 'data') {
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible({ timeout: 8000 });
    await page.waitForTimeout(250);
  }
}

async function runStep(
  page: Page,
  results: StepResult[],
  id: string,
  fn: () => Promise<{ status?: StepResult['status']; notes: string; screenshot?: string }>,
) {
  try {
    const res = await fn();
    const entry: StepResult = {
      id,
      status: res.status ?? 'OK',
      notes: res.notes,
      ...(res.screenshot ? { screenshot: res.screenshot } : {}),
    };
    results.push(entry);
    console.log(`[STEP ${id}] ${entry.status}: ${entry.notes}${entry.screenshot ? ` [${entry.screenshot}]` : ''}`);
  } catch (err) {
    const msg = err instanceof Error ? err.message.split('\n').slice(0, 4).join(' | ') : String(err);
    const errShot = await snap(page, `err-${id}.png`).catch(() => undefined);
    const entry: StepResult = { id, status: 'ERROR', notes: msg, ...(errShot ? { screenshot: errShot } : {}) };
    results.push(entry);
    console.log(`[STEP ${id}] ERROR: ${msg}`);
    await dismissAnyDialog(page);
  }
}

test.describe('Independent UX Review PR #734', () => {
  test.setTimeout(240_000);

  test.beforeEach(async ({ context, page }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(() => {
      (window as unknown as E2EWindow).__E2E_MOCK_UNDO_EDITS__ = true;
    });
  });

  test('Scenario A: New empty project end-to-end UX', async ({ page }) => {
    const results: StepResult[] = [];
    await setupMockedPage(page);
    await createProject(page, 'UX Review Empty');
    await waitForMapReady(page);
    await waitForNoDialogs(page);

    // A1: Find Data from empty project
    await runStep(page, results, 'A1-find-data', async () => {
      const modeCarousel = page.getByTestId('mode-carousel');
      await expect(modeCarousel).toBeVisible();
      const buttons = await modeCarousel.locator('button').allTextContents();
      const s0 = await snap(page, 'a01-survey-empty.png');
      await page.getByTestId('mode-data').click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      await page.waitForTimeout(250);
      const emptyMsg = await page.getByTestId('data-empty-message').textContent();
      const hasAddLine = await page.getByTestId('data-add-line').isVisible();
      const hasCenterCta = await page.getByTestId('data-empty').locator('button').count();
      const hasSectionsPanel = await page.getByTestId('sections-panel').isVisible().catch(() => false);
      const s1 = await snap(page, 'a02-data-empty.png');
      return {
        status: hasCenterCta === 0 ? 'FRICTION' : 'OK',
        notes: `Mode buttons=[${buttons.join(', ')}]; Data empty text="${emptyMsg}"; centerCTAbuttons=${hasCenterCta}; topRightAddLine=${hasAddLine}; SectionsPanelVisible=${hasSectionsPanel}; also ${s0}`,
        screenshot: s1,
      };
    });

    // A2: Create first section from Data
    await runStep(page, results, 'A2-create-first-section', async () => {
      const btn = page.getByTestId('sections-new-section-button');
      await expect(btn).toBeVisible();
      await btn.click();
      const input = page.getByTestId('sections-new-section-input');
      await expect(input).toBeVisible();
      const defaultVal = await input.inputValue();
      await input.fill('Main Gallery');
      await input.press('Enter');
      await expect(page.locator('[data-testid^="section-name-"]').first()).toHaveText('Main Gallery');
      const state = await getProjectSnapshot(page);
      return {
        notes: `Created section "Main Gallery" from left Sections panel while in Data mode (default="${defaultVal}"); sections=${JSON.stringify(state.sections)}`,
      };
    });

    // A3: Create first line and shots by hand AND paste; check placement mode handoff!
    await runStep(page, results, 'A3-create-first-line-hand-and-paste', async () => {
      await page.getByTestId('data-add-line').click();
      const dlg = page.getByTestId('import-line-dialog');
      await expect(dlg).toBeVisible();

      const nameInput = page.getByTestId('line-name-input');
      const defaultName = await nameInput.inputValue();
      await nameInput.fill('Line Alpha');

      const secTrigger = page.getByTestId('import-line-section-select');
      await secTrigger.click();
      await page.locator('[data-testid^="import-line-section-select-option-"]').filter({ hasText: 'Main Gallery' }).first().click();
      const secSelected = (await secTrigger.textContent()) ?? '';

      const colKeys = await dlg.locator('[data-testid^="new-line-header-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-testid')?.replace('new-line-header-', '') ?? ''),
      );

      // Shot 1 & Shot 2 by hand via keyboard
      await page.getByTestId('new-line-cell-0-length').click();
      await page.keyboard.type('10');
      await page.keyboard.press('Tab');
      await page.keyboard.type('90');
      await page.keyboard.press('Tab');
      await page.keyboard.type('5');
      await page.keyboard.press('Tab');
      await page.keyboard.type('6');
      await page.keyboard.press('Enter');

      await page.getByTestId('new-line-cell-1-length').click();
      await page.keyboard.type('12.5');
      await page.keyboard.press('Tab');
      await page.keyboard.type('95');
      await page.keyboard.press('Tab');
      await page.keyboard.type('6');
      await page.keyboard.press('Tab');
      await page.keyboard.type('7');
      await page.keyboard.press('Enter');

      // Test pasting 3 rows including length=0 on row 4
      const activeCols = colKeys.slice(colKeys.indexOf('length'));
      const tsvRows = [
        { length: '8', _azimuth_avg: '100', depth_in: '7', depth_out: '8', comment: 'pasted shot 3' },
        { length: '0', _azimuth_avg: '105', depth_in: '8', depth_out: '8', comment: 'attempted zero len' },
        { length: '15', _azimuth_avg: '110', depth_in: '8', depth_out: '9', comment: 'pasted shot 5' },
      ];
      const tsv = tsvRows.map((r) => activeCols.map((k) => (r as Record<string, string>)[k] ?? '').join('\t')).join('\n');
      await page.evaluate((text) => navigator.clipboard.writeText(text), tsv);
      await page.getByTestId('new-line-cell-2-length').click();
      await page.keyboard.press('Control+v');
      await page.waitForTimeout(300);

      const zeroBlocker = await page.getByTestId('import-line-blocker').textContent();
      const sDlgZero = await snap(page, 'a03-new-line-zero-rejected.png');

      // Fix row 4 length to 5.5 so line can be created
      await page.getByTestId('new-line-cell-3-length').dblclick();
      await page.getByTestId('new-line-cell-editor').fill('5.5');
      await page.getByTestId('new-line-cell-editor').press('Enter');
      await page.waitForTimeout(200);

      await expect(page.getByTestId('import-line-create')).toBeEnabled();
      await page.getByTestId('import-line-create').click();
      await page.waitForTimeout(400);

      const afterCreateClick = await getProjectSnapshot(page);
      const sPlacement = await snap(page, 'a04-after-create-click-from-data.png');
      const box = await page.getByTestId('map-canvas').boundingBox();
      if (box) {
        await page.mouse.click(box.x + box.width * 0.5, box.y + box.height * 0.5);
        await page.waitForTimeout(450);
      }
      const afterPlace = await getProjectSnapshot(page);
      const hasBackChipAfterPlace = await page.getByTestId('back-to-data').isVisible().catch(() => false);
      const sDone = await snap(page, 'a05-after-first-line.png');
      return {
        status: 'FRICTION',
        notes: `defaultName="${defaultName}", sec="${secSelected}", zeroPasteBlocked="${zeroBlocker}" (${sDlgZero}); Create switches Data->Survey placement (mode=${afterCreateClick.appMode}, placement=${afterCreateClick.placementMode}); after placing line, stays in mode=${afterPlace.appMode} with backChip=${hasBackChipAfterPlace} (must manually click Data); lines=${afterPlace.linesCount}, shots=${afterPlace.totalShots} (${sDone})`,
        screenshot: sPlacement,
      };
    });

    // A4: Add another line (Line Beta) from Data
    await runStep(page, results, 'A4-add-second-line', async () => {
      await enterDataMode(page);
      const lingeringToast = await page.locator('[role="alert"], [role="status"]').filter({ hasText: /Pasted 17 cells/ }).count();
      await page.getByTestId('data-add-line').click();
      const dlg = page.getByTestId('import-line-dialog');
      await expect(dlg).toBeVisible();
      await page.getByTestId('line-name-input').fill('Line Beta');

      const colKeys = await dlg.locator('[data-testid^="new-line-header-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-testid')?.replace('new-line-header-', '') ?? ''),
      );
      const activeCols = colKeys.slice(colKeys.indexOf('length'));
      const tsvRows = [
        { length: '9', _azimuth_avg: '180', depth_in: '6', depth_out: '7', comment: 'beta 1' },
        { length: '11', _azimuth_avg: '185', depth_in: '7', depth_out: '8', comment: 'beta 2' },
        { length: '7.5', _azimuth_avg: '190', depth_in: '8', depth_out: '8.5', comment: 'beta 3' },
      ];
      const tsv = tsvRows.map((r) => activeCols.map((k) => (r as Record<string, string>)[k] ?? '').join('\t')).join('\n');
      await page.evaluate((text) => navigator.clipboard.writeText(text), tsv);
      await page.getByTestId('new-line-cell-0-length').click();
      await page.keyboard.press('Control+v');
      await page.waitForTimeout(250);
      await page.getByTestId('import-line-create').click();
      await page.waitForTimeout(400);

      const box = await page.getByTestId('map-canvas').boundingBox();
      if (box) {
        await page.mouse.click(box.x + box.width * 0.72, box.y + box.height * 0.55);
        await page.waitForTimeout(450);
      }
      await enterDataMode(page);
      const after = await getProjectSnapshot(page);
      return {
        status: lingeringToast > 0 ? 'FRICTION' : 'OK',
        notes: `lingeringWarningToastFromA3=${lingeringToast > 0}; created Line Beta -> kicked to Survey again; back in Data: lines=${after.linesCount}, totalShots=${after.totalShots}`,
      };
    });

    // A5: Edit shot measurements and station names/notes in Data
    await runStep(page, results, 'A5-edit-measurements-names-notes', async () => {
      await enterDataMode(page);
      const scrollMetrics = await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => ({
        scrollLeft: el.scrollLeft,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
      }));
      const snap0 = await getProjectSnapshot(page);
      const line1 = snap0.lines[0]!;
      const visibleHeaders = await page.locator('[data-testid^="data-grid-header-"]').evaluateAll((els) =>
        els.map((e) => e.getAttribute('data-testid')?.replace('data-grid-header-', '')),
      );

      const lenCell = page.getByTestId(`data-cell-sh-${line1.id}-1-length`);
      await lenCell.dblclick();
      const editor = page.getByTestId('data-grid-cell-editor');
      await editor.fill('14.2');
      await editor.press('Enter');
      await expect(lenCell).toHaveText('14.2');
      const afterEnterCell = await page.evaluate(() => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid'));

      // Check zero-length edit rejection in Data grid
      await lenCell.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('0');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.waitForTimeout(200);
      const zeroRejected = await page.getByTestId('data-grid-cell-editor').isVisible().catch(() => false);
      if (zeroRejected) await page.keyboard.press('Escape');

      // Edit shot 1 comment & station 1 comment
      const shComment = page.getByTestId(`data-cell-sh-${line1.id}-1-comment`);
      await shComment.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('edited shot note');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await expect(shComment).toHaveText('edited shot note');

      const stComment = page.getByTestId(`data-cell-st-${line1.id}-1-comment`);
      await stComment.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('junction note');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await expect(stComment).toHaveText('junction note');

      // Station name column is hidden by default -> enable via Columns menu, then edit
      const nameShownByDefault = visibleHeaders.includes('name');
      if (!nameShownByDefault) {
        await page.getByTestId('data-columns-button').click();
        await page.getByTestId('data-columns-col-name').check();
        await page.keyboard.press('Escape');
        await page.waitForTimeout(200);
      }
      const nameCell = page.getByTestId(`data-cell-st-${line1.id}-1-name`);
      await nameCell.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('ST-A1');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await expect(nameCell).toHaveText('ST-A1');

      const s = await snap(page, 'a06-edited-measurements-and-station.png');
      return {
        status: 'FRICTION',
        notes: `initialGridScroll=${JSON.stringify(scrollMetrics)}; defaultHeaders=[${visibleHeaders.join(',')}]; Enter after shot length landed on "${afterEnterCell}" (blank station cell!); zeroLengthEditRejected=${zeroRejected}; stationNameShownByDefault=${nameShownByDefault} (enabled via Columns menu -> ST-A1)`,
        screenshot: s,
      };
    });

    // A6: Keyboard navigation in Data grid
    await runStep(page, results, 'A6-keyboard-navigation', async () => {
      await enterDataMode(page);
      const line1 = (await getProjectSnapshot(page)).lines[0]!;
      await page.getByTestId(`data-cell-sh-${line1.id}-1-length`).click();
      const k0 = (await getProjectSnapshot(page)).activeRowKey;
      await page.keyboard.press('ArrowDown');
      const k1 = (await getProjectSnapshot(page)).activeRowKey;
      const cellOnStation = await page.evaluate(() => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid'));
      await page.keyboard.type('9');
      const editorOpenedOnBlank = await page.getByTestId('data-grid-cell-editor').isVisible().catch(() => false);
      await page.keyboard.press('ArrowDown');
      const k2 = (await getProjectSnapshot(page)).activeRowKey;
      await page.keyboard.press('Tab');
      const afterTab = await page.evaluate(() => document.querySelector('[data-active-cell="true"]')?.getAttribute('data-testid'));

      await page.getByTestId(`data-cell-sh-${line1.id}-2-length`).click();
      const origLen2 = await page.getByTestId(`data-cell-sh-${line1.id}-2-length`).textContent();
      await page.keyboard.type('13.5');
      await page.keyboard.press('Enter');
      const newLen2 = await page.getByTestId(`data-cell-sh-${line1.id}-2-length`).textContent();
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(250);
      const undoneLen2 = await page.getByTestId(`data-cell-sh-${line1.id}-2-length`).textContent();

      await page.keyboard.press('Alt+m');
      await page.waitForTimeout(250);
      const altMOpened = (await getProjectSnapshot(page)).mapPaneOpen;
      if (altMOpened) await page.getByTestId('data-map-pane-close').click();

      return {
        notes: `${k0} -> Down:${k1}(${cellOnStation}, typingOpenedEditor=${editorOpenedOnBlank}) -> Down:${k2}; Tab->${afterTab}; type-to-edit ${origLen2}->${newLen2}->Ctrl+Z:${undoneLen2}; Alt+M opened map pane=${altMOpened}`,
      };
    });

    // A7: Insert / add shot to existing line (Data -> Survey handoff -> Back to Data)
    await runStep(page, results, 'A7-insert-add-shot-existing-line', async () => {
      await enterDataMode(page);
      const line1 = (await getProjectSnapshot(page)).lines[0]!;
      await page.getByTestId(`data-row-sh-${line1.id}-1`).click({ button: 'right' });
      const ctxItems = await page.getByTestId('data-grid-context-menu').locator('button').allTextContents();
      await page.keyboard.press('Escape');
      const draftRowsInData = await page.locator('[data-testid="data-workspace"] .sg-row-draft').count();

      await page.getByTestId(`data-cell-sh-${line1.id}-1-length`).click();
      await page.keyboard.press('Alt+s');
      await expect.poll(async () => (await getProjectSnapshot(page)).appMode).toBe('survey');
      const backText = await page.getByTestId('back-to-data').textContent();
      await page.keyboard.press('Control+3');
      await expect(page.getByTestId('data-table')).toBeVisible({ timeout: 5000 });
      const sSurvey = await snap(page, 'a07-survey-handoff-insert-shot.png');

      const draftIdx = line1.shotsCount;
      const fillSurveyCell = async (row: number, col: string, val: string) => {
        await page.getByTestId(`grid-cell-${row}-${col}`).dblclick();
        const ed = page.getByTestId('grid-cell-editor');
        await ed.fill(val);
        await ed.press('Enter');
      };
      await fillSurveyCell(draftIdx, 'length', '6.5');
      await fillSurveyCell(draftIdx, '_azimuth_avg', '115');
      await fillSurveyCell(draftIdx, 'depth_in', '9');
      await fillSurveyCell(draftIdx, 'depth_out', '9.5');
      await page.waitForTimeout(300);

      await page.getByTestId('back-to-data').click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      const afterReturn = await getProjectSnapshot(page);
      return {
        status: 'FRICTION',
        notes: `Data ctx=[${ctxItems.join(' | ')}]; draftRowsInData=${draftRowsInData} (no in-Data insert/append shot); Alt+S backChip="${backText}"; appended in Survey DataTable (${line1.shotsCount}->${afterReturn.lines[0]?.shotsCount} shots) and returned via Back-to-Data chip`,
        screenshot: sSurvey,
      };
    });

    // A8: Delete ordinary shots (endpoint + interior; cancel/confirm/undo) + multi-row delete mismatch
    await runStep(page, results, 'A8-delete-shots-cancel-confirm-undo', async () => {
      await enterDataMode(page);
      const line1 = (await getProjectSnapshot(page)).lines[0]!;
      const beforeCount = line1.shotsCount;
      const endPos = line1.shotsCount;

      await page.getByTestId(`data-row-sh-${line1.id}-${endPos}`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const dlgEnd = (await getProjectSnapshot(page)).activeDialog;
      const sDelEnd = await snap(page, 'a08-delete-endpoint-shot-dialog.png');
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /Cancel/i }).click();
      const afterCancelEnd = (await getProjectSnapshot(page)).lines[0]!.shotsCount;

      await page.getByTestId(`data-row-sh-${line1.id}-${endPos}`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(200);
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /^Delete$/i }).click();
      await page.waitForTimeout(250);
      const afterConfirmEnd = (await getProjectSnapshot(page)).lines[0]!.shotsCount;
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(200);
      const afterUndoEnd = (await getProjectSnapshot(page)).lines[0]!.shotsCount;

      await page.getByTestId(`data-row-sh-${line1.id}-2`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const dlgInt = (await getProjectSnapshot(page)).activeDialog;
      const sDelInt = await snap(page, 'a09-delete-interior-shot-choice.png');
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /Cancel/i }).click();
      const afterCancelInt = (await getProjectSnapshot(page)).lines[0]!.shotsCount;

      await page.getByTestId(`data-row-sh-${line1.id}-2`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(200);
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /Shift Geometry/i }).click();
      await page.waitForTimeout(250);
      const afterConfirmInt = (await getProjectSnapshot(page)).lines[0]!.shotsCount;

      await page.getByTestId(`data-row-sh-${line1.id}-1`).click();
      await page.getByTestId(`data-row-sh-${line1.id}-2`).click({ modifiers: ['Shift'] });
      await page.getByTestId(`data-row-sh-${line1.id}-2`).click({ button: 'right' });
      const multiDelMenuLabel = await page.getByTestId('data-grid-context-menu').locator('button').filter({ hasText: /^Delete/ }).first().textContent();
      await page.getByTestId('data-grid-context-menu').locator('button').filter({ hasText: /^Delete/ }).first().click();
      await page.waitForTimeout(250);
      const multiToast = await page.locator('[role="status"], [role="alert"]').filter({ hasText: /Select one shot/i }).first().textContent().catch(() => '');

      return {
        status: 'FRICTION',
        notes: `Endpoint ${endPos}: ${beforeCount}->cancel:${afterCancelEnd}->confirm:${afterConfirmEnd}->Ctrl+Z:${afterUndoEnd} (mock delete_shot lacks undo); Interior 2 (${dlgInt}, ${sDelInt}): cancel:${afterCancelInt}->Shift:${afterConfirmInt}; Multi-row ctx offers "${multiDelMenuLabel}" then refuses with "${multiToast}"; zero-length manual creation blocked by length>0 validator (zero-len deletion tested in Scenario B)`,
        screenshot: sDelEnd,
      };
    });

    // A9: Move line across sections
    await runStep(page, results, 'A9-move-line-across-sections', async () => {
      await enterDataMode(page);
      const line2 = (await getProjectSnapshot(page)).lines[1]!;
      const tag = page.getByTestId(`data-line-section-${line2.id}`);
      const beforeTag = await tag.textContent();
      await tag.click();
      const search = page.getByTestId('data-section-search');
      await search.fill('Side Passage');
      await search.press('Enter');
      await expect(tag).toHaveText('Side Passage');

      await tag.click();
      await page.getByTestId('data-section-search').fill('Main Gallery');
      await page.getByTestId('data-section-search').press('Enter');
      await expect(tag).toHaveText('Main Gallery');

      await page.keyboard.press('Control+z');
      await expect(tag).toHaveText('Side Passage');
      return {
        notes: `Line Beta "${beforeTag}" -> created+moved "Side Passage" -> moved "Main Gallery" -> Ctrl+Z back to "Side Passage"`,
      };
    });

    // A10: Merge shared stations (Line Alpha:2 = Line Beta:0), edit BOTH sides (comment + name), unmerge!
    await runStep(page, results, 'A10-merge-edit-unmerge-shared-stations', async () => {
      await enterDataMode(page);
      const snap0 = await getProjectSnapshot(page);
      const line1 = snap0.lines[0]!;
      const line2 = snap0.lines[1]!;

      await page.getByTestId(`data-row-st-${line1.id}-2`).click({ button: 'right' });
      const stCtx = await page.getByTestId('data-grid-context-menu').locator('button').allTextContents();
      await page.keyboard.press('Escape');

      // Handoff to Survey via Alt+S
      await page.getByTestId(`data-cell-st-${line1.id}-2-comment`).click();
      await page.keyboard.press('Alt+s');
      await expect.poll(async () => (await getProjectSnapshot(page)).appMode).toBe('survey');

      // Inspect map positions: mock move_line doesn't translate Line Beta's rendered geometry so Line Alpha:0 and Line Beta:0 share (0,0)
      const stations = await getStationScreenPositions(page);
      const sA0 = stations.find((s) => s.lineId === line1.id && s.stationIndex === 0);
      const sA2 = stations.find((s) => s.lineId === line1.id && s.stationIndex === 2);
      const sB0 = stations.find((s) => s.lineId === line2.id && s.stationIndex === 0);
      const sB1 = stations.find((s) => s.lineId === line2.id && s.stationIndex === 1);
      // Merge Line Alpha:2 with Line Beta:1 on map if separated from Line Alpha's stations!
      let mergedViaUI = false;
      let mergePairNote = '';
      if (sA2 && sB1 && sA0 && Math.hypot(sB1.x - sA0.x, sB1.y - sA0.y) > 12 && Math.hypot(sB1.x - sA2.x, sB1.y - sA2.y) > 12) {
        await page.getByTestId('tool-merge').click();
        const box = await page.getByTestId('map-canvas').boundingBox();
        if (box) {
          await page.mouse.click(box.x + sA2.x, box.y + sA2.y);
          await page.waitForTimeout(200);
          await page.mouse.click(box.x + sB1.x, box.y + sB1.y);
          await page.waitForTimeout(350);
          const mergeDlg = page.getByTestId('merge-dialog');
          if (await mergeDlg.isVisible().catch(() => false)) {
            await snap(page, 'a10-merge-dialog.png');
            await mergeDlg.getByRole('button', { name: /Merge/i }).last().click();
            await page.waitForTimeout(300);
            mergedViaUI = (await getProjectSnapshot(page)).mergesCount === 1;
            mergePairNote = `UI map merge Line Alpha:2 <-> Line Beta:1 (Beta:0 overlapped Alpha:0 in mock)`;
          }
        }
      }
      let targetBetaIdx = 1;
      if (!mergedViaUI) {
        targetBetaIdx = 0;
        await page.evaluate(
          async ({ l1, l2 }) => {
            await (window as unknown as E2EWindow).__E2E_TEST__.projectStore
              .getState()
              .mergeStations({ line_id: l1, station_index: 2 }, { line_id: l2, station_index: 0 });
          },
          { l1: line1.id, l2: line2.id },
        );
        mergePairNote = `store fallback Line Alpha:2 <-> Line Beta:0 (mock move_line overlap: sA0=${JSON.stringify(sA0)}, sB0=${JSON.stringify(sB0)})`;
      }

      // Return to Data via Back-to-Data chip
      await page.getByTestId('back-to-data').click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      await page.waitForTimeout(200);

      // Verify merge chip on Line Alpha:2 -> Line Beta:<targetBetaIdx>
      const mergeChip = page.getByTestId(`data-chip-merge-st-${line1.id}-2-${line2.id}-${targetBetaIdx}`);
      await expect(mergeChip).toBeVisible();
      const chipText = await mergeChip.textContent();
      const sMerged = await snap(page, 'a11-data-merged-station.png');

      // Edit comment on side A (Line Alpha:2)
      await page.getByTestId(`data-cell-st-${line1.id}-2-comment`).dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('shared from A');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.waitForTimeout(250);
      const commBSeenAfterA = await page.getByTestId(`data-cell-st-${line2.id}-${targetBetaIdx}-comment`).textContent();

      // Jump to side B via merge chip
      await mergeChip.click();
      await page.waitForTimeout(200);
      const jumpedKey = (await getProjectSnapshot(page)).activeRowKey;

      // Edit comment on side B (non-owner) -> confirm via PRIMARY button ("Change the comment...")!
      await page.getByTestId(`data-cell-st-${line2.id}-${targetBetaIdx}-comment`).dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('shared from B');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.waitForTimeout(300);
      let promptOnB = false;
      let promptButtons: string[] = [];
      const sharedDlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first();
      if (await sharedDlg.isVisible().catch(() => false)) {
        promptOnB = true;
        promptButtons = await sharedDlg.locator('button').allTextContents();
        await snap(page, 'a12-shared-identity-edit-prompt.png');
        await sharedDlg.locator('button').filter({ hasText: /Change the/i }).first().click();
        await page.waitForTimeout(300);
      }
      const commASeenAfterB = await page.getByTestId(`data-cell-st-${line1.id}-2-comment`).textContent();

      // Edit station NAME on side B (non-owner) -> confirm via PRIMARY button ("Change the name...")!
      let namePromptOnB = false;
      await page.getByTestId(`data-cell-st-${line2.id}-${targetBetaIdx}-name`).dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('JUNC-AB');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.waitForTimeout(300);
      const dlgName = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first();
      if (await dlgName.isVisible().catch(() => false)) {
        namePromptOnB = true;
        await dlgName.locator('button').filter({ hasText: /Rename|Change the/i }).first().click();
        await page.waitForTimeout(300);
      }
      const nameASeenAfterB = await page.getByTestId(`data-cell-st-${line1.id}-2-name`).textContent();

      // Unmerge via Survey handoff -> DetailPanel -> detail-unmerge-...
      await page.getByTestId(`data-cell-st-${line1.id}-2-comment`).click();
      await page.keyboard.press('Alt+s');
      await expect.poll(async () => (await getProjectSnapshot(page)).appMode).toBe('survey');
      if (!(await page.getByTestId('detail-panel').isVisible().catch(() => false))) {
        await page.getByTestId('panel-open-detail').click();
      }
      await page.waitForTimeout(300);
      const unmergeBtn = page.getByTestId(`detail-unmerge-${line2.id}-${targetBetaIdx}`);
      await expect(unmergeBtn).toBeVisible();
      await unmergeBtn.click();
      await page.waitForTimeout(350);
      let unmergeDialogShown = false;
      const uDlg = page.getByTestId('unmerge-stations-dialog');
      if (await uDlg.isVisible().catch(() => false)) {
        unmergeDialogShown = true;
        await snap(page, 'a13-unmerge-dialog.png');
        await page.getByTestId('unmerge-stations-confirm').click();
        await page.waitForTimeout(300);
      }
      const mergesAfterUnmerge = (await getProjectSnapshot(page)).mergesCount;

      await page.getByTestId('back-to-data').click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      const chipAfterUnmerge = await page.getByTestId(`data-chip-merge-st-${line1.id}-2-${line2.id}-${targetBetaIdx}`).count();
      return {
        status: 'FRICTION',
        notes: `Data station ctx lacks merge/unmerge ([${stCtx.slice(-5).join('|')}]); ${mergePairNote} (mergedViaUI=${mergedViaUI}); chip="${chipText}" -> jumped=${jumpedKey}; editA->B="${commBSeenAfterA}"; editB(prompt=${promptOnB}, btns=[${promptButtons.filter(Boolean).join('|')}])->A="${commASeenAfterB}"; renameB(prompt=${namePromptOnB})->A="${nameASeenAfterB}"; Survey DetailPanel unmerge dialog=${unmergeDialogShown}, mergesAfter=${mergesAfterUnmerge}, chipAfterUnmerge=${chipAfterUnmerge}`,
        screenshot: sMerged,
      };
    });

    // A11: Delete line & delete section from Data mode (via Sections panel)
    await runStep(page, results, 'A11-delete-line-and-section', async () => {
      await enterDataMode(page);
      const snap0 = await getProjectSnapshot(page);
      const secSide = snap0.sections.find((s) => s.name === 'Side Passage');
      const lineBeta = snap0.lines.find((l) => l.name === 'Line Beta');

      await page.getByTestId(`section-header-${secSide!.id}`).click({ button: 'right' });
      await page.getByRole('button', { name: 'Delete Section' }).click();
      await page.waitForTimeout(200);
      const deletedSec = !(await getProjectSnapshot(page)).sections.some((s) => s.id === secSide!.id);
      await page.keyboard.press('Control+z');
      await page.waitForTimeout(200);
      const undoSecRestored = (await getProjectSnapshot(page)).sections.some((s) => s.id === secSide!.id);
      await page.getByTestId(`section-header-${secSide!.id}`).click({ button: 'right' });
      await page.getByRole('button', { name: 'Delete Section' }).click();
      await page.waitForTimeout(200);

      await page.getByTestId(`line-row-${lineBeta!.id}`).click({ button: 'right' });
      await page.getByRole('button', { name: /Delete Line/i }).click();
      await page.waitForTimeout(200);
      const dlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first();
      const lineDelDialog = await dlg.isVisible();
      await dlg.getByRole('button', { name: /^Delete$/i }).click();
      await page.waitForTimeout(250);
      const finalState = await getProjectSnapshot(page);
      const sFinal = await snap(page, 'a14-after-delete-line-section.png');
      return {
        notes: `deletedSection=${deletedSec}(undoRestored=${undoSecRestored}); deletedLine=${!finalState.lines.some((l) => l.id === lineBeta!.id)}(confirmDialog=${lineDelDialog}); final: sections=${finalState.sectionsCount}, lines=${finalState.linesCount}, shots=${finalState.totalShots}`,
        screenshot: sFinal,
      };
    });

    fs.writeFileSync(path.join(OUT_DIR, 'scenario-a-results.json'), JSON.stringify(results, null, 2));
    console.log('=== SCENARIO A COMPLETE ===');
  });

  test('Scenario B: Large project (10 sections, 50 lines, 1,000 shots) + 1024x768 check', async ({ page }) => {
    const results: StepResult[] = [];
    await setupMockedPage(page);
    await createProject(page, 'UX Review Large 1000');
    await waitForMapReady(page);
    await waitForNoDialogs(page);

    // Seed 10 sections, 50 lines, 20 shots per line = 1,000 shots (synthetic)
    const seededMeta = await page.evaluate(async () => {
      const store = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState();
      const colors = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#14b8a6', '#f97316', '#6366f1', '#84cc16'];
      const sectionIds: number[] = [];
      for (let s = 0; s < 10; s++) {
        const res = await store.createCaveSection(`Section ${String(s + 1).padStart(2, '0')}`, colors[s]!, []);
        sectionIds.push(res.cave_section_id!);
      }
      const lineIds: number[] = [];
      for (let i = 0; i < 50; i++) {
        const secIdx = Math.floor(i / 5);
        const lineNum = i + 1;
        const shots = Array.from({ length: 20 }, (_, j) => {
          const isZero = (lineNum === 10 && j === 0) || (lineNum === 40 && j === 10);
          let comment: string | null = null;
          if (lineNum === 47 && j === 17) comment = 'CALIBRATION_DRIFT_TARGET';
          else if (j === 5 && lineNum % 10 === 0) comment = `old_tag survey ${lineNum}`;
          else if (j === 0) comment = `start L${lineNum}`;
          const az = (lineNum * 17 + j * 9) % 360;
          const d1 = 5 + secIdx * 2 + j * 0.4;
          const d2 = isZero ? d1 : d1 + 0.4;
          return {
            azimuth_in: az,
            azimuth_out: az,
            length: isZero ? 0 : Number((4 + ((lineNum + j) % 14) + 0.5).toFixed(1)),
            depth_in: Number(d1.toFixed(1)),
            depth_out: Number(d2.toFixed(1)),
            left: 1.5,
            right: 2.0,
            up: 1.0,
            down: 0.5,
            comment,
            kind: j === 19 && lineNum % 5 === 0 ? 'Jump' : 'Normal',
          };
        });
        const res = await (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().createLine(
          {
            name: `Line ${String(lineNum).padStart(2, '0')}`,
            surveyor: `Diver ${(secIdx % 4) + 1}`,
            date: '2026-05-10',
            color: colors[secIdx]!,
            direction: 'in',
            shots,
          },
          sectionIds[secIdx],
        );
        lineIds.push(res.line_id!);
      }
      const st = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState();
      await st.mergeStations({ line_id: lineIds[0]!, station_index: 5 }, { line_id: lineIds[1]!, station_index: 0 });
      await st.mergeStations({ line_id: lineIds[0]!, station_index: 10 }, { line_id: lineIds[25]!, station_index: 0 });
      await st.mergeStations({ line_id: lineIds[10]!, station_index: 8 }, { line_id: lineIds[11]!, station_index: 0 });
      await st.mergeStations({ line_id: lineIds[20]!, station_index: 4 }, { line_id: lineIds[46]!, station_index: 0 });
      await st.mergeStations({ line_id: lineIds[35]!, station_index: 12 }, { line_id: lineIds[36]!, station_index: 0 });
      return { sectionIds, lineIds };
    });

    const initialCounts = await getProjectSnapshot(page);
    console.log(
      `[SEEDED LARGE] sections=${initialCounts.sectionsCount}, lines=${initialCounts.linesCount}, totalShots=${initialCounts.totalShots}, stations=${initialCounts.stationsCount}, merges=${initialCounts.mergesCount}`,
    );

    // B1: Enter Data at 1440x900
    await runStep(page, results, 'B1-enter-data-large-1440x900', async () => {
      const t0 = Date.now();
      await enterDataMode(page);
      await expect(page.getByTestId('data-status-counts')).toBeVisible();
      const dt = Date.now() - t0;
      const statusText = await page.getByTestId('data-status-counts').textContent();
      const scrollMetrics = await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => ({
        scrollLeft: el.scrollLeft,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        overflowPx: el.scrollWidth - el.clientWidth,
      }));
      const s1 = await snap(page, 'b01-large-data-1440x900.png');

      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 33 * 25;
      });
      await page.waitForTimeout(200);
      const cornerText = await page.locator('[data-testid^="data-line-corner-"]').first().textContent().catch(() => null);
      return {
        status: scrollMetrics.scrollLeft > 0 ? 'FRICTION' : 'OK',
        notes: `Entered Data in ${dt}ms; seeded sections=${initialCounts.sectionsCount}, lines=${initialCounts.linesCount}, shots=${initialCounts.totalShots}, stations=${initialCounts.stationsCount}, merges=${initialCounts.mergesCount}; status="${statusText}"; initialGridScroll=${JSON.stringify(scrollMetrics)} (clips Len(m) header & "Shared with"); scrolled corner="${cornerText}"`,
        screenshot: s1,
      };
    });

    // B2: Search, find distant shot (Line 47 / Shot 18), and correct it
    await runStep(page, results, 'B2-find-and-correct-distant-shot', async () => {
      const findInput = page.getByTestId('data-find-input');
      await findInput.click();
      await findInput.fill('CALIBRATION_DRIFT_TARGET');
      await expect(page.getByTestId('data-find-count')).toHaveText('1 of 1', { timeout: 5000 });
      const targetLineId = seededMeta.lineIds[46]!;
      const targetCell = page.getByTestId(`data-cell-sh-${targetLineId}-18-comment`);
      await expect(targetCell).toBeInViewport();
      const sFound = await snap(page, 'b02-found-distant-shot-line47.png');

      const lenCell = page.getByTestId(`data-cell-sh-${targetLineId}-18-length`);
      const oldLen = await lenCell.textContent();
      await lenCell.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('22.8');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await expect(lenCell).toHaveText('22.8');

      await targetCell.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('CALIBRATION_FIXED');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await expect(targetCell).toHaveText('CALIBRATION_FIXED');

      await page.getByTestId('data-find-clear').click();
      return {
        notes: `Found distant shot on Line 47 (#${targetLineId}, shot 18): length ${oldLen}->22.8, comment -> CALIBRATION_FIXED`,
        screenshot: sFound,
      };
    });

    // B3: Filter, Lines picker, Sort (also diagnose floating active-cell artifact!), Empty-filter recovery
    await runStep(page, results, 'B3-filter-lines-sort-recovery', async () => {
      await page.getByTestId('data-lines-button').click();
      const linesMenu = page.getByTestId('data-lines-menu');
      await expect(linesMenu).toBeVisible();
      const hasSectionFilterInLines = await linesMenu.getByText('Section 01').isVisible().catch(() => false);
      await page.getByTestId('data-lines-search').fill('Line 47');
      await page.locator('[data-testid^="data-lines-only-"]').first().click();
      await page.keyboard.press('Escape');
      const showingAfterLineFilter = await page.getByTestId('data-status-bar').textContent();

      await page.getByTestId('data-chips-clear-all').click();

      await page.getByTestId('data-rowtype-shots').click();
      await page.getByTestId('data-filter-button').click();
      const filterMenu = page.getByTestId('data-filter-menu');
      await expect(filterMenu).toBeVisible();
      await page.waitForTimeout(150);
      const filterHasSection = await filterMenu.getByText(/Section/i).isVisible().catch(() => false);
      await page.getByTestId('data-filter-add-op').click();
      await page.getByTestId('data-filter-add-op-option-gt').click();
      await page.getByTestId('data-filter-add-value').fill('17');
      await page.getByTestId('data-filter-add-submit').click();
      await page.keyboard.press('Escape');
      const showingFiltered = await page.getByTestId('data-status-bar').textContent();

      await page.getByTestId('data-grid-header-length').hover();
      await page.getByTestId('data-grid-sort-length').click();
      await page.waitForTimeout(250);
      const sortText = await page.getByTestId('data-sort-bar-text').textContent();

      // Inspect DOM of the floating active cell after filter+sort!
      const sortScrollDebug = await page.evaluate(() => {
        const grid = document.querySelector('[data-testid="data-workspace"] [role="grid"]') as HTMLElement | null;
        const activeCell = document.querySelector('[data-testid="data-workspace"] [data-active-cell="true"]') as HTMLElement | null;
        const rows = [...document.querySelectorAll('[data-testid="data-workspace"] [role="row"][aria-rowindex]')].map((r) => ({
          idx: r.getAttribute('aria-rowindex'),
          top: Math.round(r.getBoundingClientRect().top),
          tid: r.querySelector('[data-testid^="data-row-"]')?.getAttribute('data-testid'),
        }));
        return {
          scrollTop: grid?.scrollTop,
          scrollHeight: grid?.scrollHeight,
          clientHeight: grid?.clientHeight,
          gridBottom: grid ? Math.round(grid.getBoundingClientRect().bottom) : null,
          activeCellTid: activeCell?.getAttribute('data-testid'),
          activeCellRect: activeCell ? { top: Math.round(activeCell.getBoundingClientRect().top), bottom: Math.round(activeCell.getBoundingClientRect().bottom) } : null,
          visibleRowCount: rows.length,
          lastRowTop: rows.length ? rows[rows.length - 1]!.top : null,
          firstRowTop: rows.length ? rows[0]!.top : null,
        };
      });
      const sFilterSort = await snap(page, 'b03-filter-and-sort.png');

      // Empty filter recovery (Length > 9999)
      await page.getByTestId('data-filter-button').click();
      await page.waitForTimeout(150);
      await page.getByTestId('data-filter-add-op').click();
      await page.getByTestId('data-filter-add-op-option-gt').click();
      await page.getByTestId('data-filter-add-value').fill('9999');
      await page.getByTestId('data-filter-add-submit').click();
      await page.keyboard.press('Escape');
      const emptyRecoverVisible = await page.getByTestId('data-empty-clear-filters').isVisible();
      await page.getByTestId('data-empty-clear-filters').click();
      await page.getByTestId('data-sort-reset').click();
      await expect(page.getByTestId('data-sort-bar')).toHaveCount(0);
      return {
        status: 'FRICTION',
        notes: `LinesPicker shows sections=${hasSectionFilterInLines}, FilterMenu has section filter=${filterHasSection}; line47Only="${showingAfterLineFilter?.trim()}"; shots&len>17="${showingFiltered?.trim()}"; sort="${sortText}"; sortScrollDebug=${JSON.stringify(sortScrollDebug)}; emptyRecoveryBtn=${emptyRecoverVisible}`,
        screenshot: sFilterSort,
      };
    });

    // B4: Bulk paste (interleaved vs Shots-only), Ctrl+D fill-down, Replace All + Undo
    await runStep(page, results, 'B4-bulk-paste-fill-and-replace-all', async () => {
      await page.getByTestId('data-find-input').fill('old_tag');
      await expect(page.getByTestId('data-find-count')).toHaveText(/\d+ of 5/, { timeout: 5000 });
      const initialFindCount = await page.getByTestId('data-find-count').textContent();
      await page.getByTestId('data-find-replace-toggle').click();
      await page.getByTestId('data-replace-input').fill('verified_tag');
      const batchBefore = await page.evaluate(() => ((window as unknown as E2EWindow).__MOCK_EXECUTE_BATCH_CALLS__ ?? []).length);
      await page.getByTestId('data-replace-all').click();
      const confirmTxt = await page.getByTestId('data-replace-confirm-text').textContent();
      await page.getByTestId('data-replace-confirm-ok').click();
      await expect(page.getByTestId('data-find-count')).toHaveText('No results');
      const batchAfterReplace = await page.evaluate(() => ((window as unknown as E2EWindow).__MOCK_EXECUTE_BATCH_CALLS__ ?? []).length);
      await page.getByTestId('data-find-clear').click();
      await page.getByTestId('data-find-replace-toggle').click();

      const l1 = seededMeta.lineIds[0]!;
      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await page.waitForTimeout(250);

      // 1) Paste 3-row TSV in All (interleaved) mode onto shot 1 length
      await page.evaluate(() => navigator.clipboard.writeText('9.1\n9.2\n9.3'));
      await page.getByTestId(`data-cell-sh-${l1}-1-length`).click();
      await page.keyboard.press('Control+v');
      await page.waitForTimeout(350);
      const toastInterleaved = await page.locator('[role="status"], [role="alert"]').filter({ hasText: /Pasted|skip/i }).allTextContents();
      const l1Interleaved = await page.evaluate((lid) => {
        const l = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!;
        return l.shots.slice(0, 4).map((s) => s.length);
      }, l1);

      // 2) Switch to Shots-only mode, paste 3-row TSV, then test Ctrl+D fill-down + selection summary
      await page.getByTestId('data-rowtype-shots').click();
      await page.waitForTimeout(250);
      await page.evaluate(() => navigator.clipboard.writeText('10.1\n10.2\n10.3'));
      await page.getByTestId(`data-cell-sh-${l1}-1-length`).click();
      await page.keyboard.press('Control+v');
      await page.waitForTimeout(350);
      const l1ShotsOnly = await page.evaluate((lid) => {
        const l = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!;
        return l.shots.slice(0, 4).map((s) => s.length);
      }, l1);

      // Ctrl+D fill-down left column on shots 1..3
      await page.getByTestId(`data-cell-sh-${l1}-1-left`).dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('3.3');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.getByTestId(`data-cell-sh-${l1}-1-left`).click();
      await page.getByTestId(`data-cell-sh-${l1}-3-left`).click({ modifiers: ['Shift'] });
      await page.waitForTimeout(250);
      const selSummary = await page.getByTestId('data-status-selection').textContent().catch(() => null);
      await page.keyboard.press('Control+d');
      await page.waitForTimeout(300);
      const leftAfterFill = await page.evaluate((lid) => {
        const l = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!;
        return l.shots.slice(0, 3).map((s) => s.left);
      }, l1);
      await page.getByTestId('data-rowtype-all').click();
      await page.waitForTimeout(200);
      return {
        status: 'FRICTION',
        notes: `ReplaceAll(start="${initialFindCount}", confirm="${confirmTxt}"): 1 batch (${batchBefore}->${batchAfterReplace}); Interleaved 3-row paste -> l1.shots[0..3]=${JSON.stringify(l1Interleaved)} (skips middle station row! toast=${JSON.stringify(toastInterleaved)}); Shots-only 3-row paste -> l1.shots[0..3]=${JSON.stringify(l1ShotsOnly)}; Ctrl+D fill-down left=${JSON.stringify(leftAfterFill)}; selectionSummary="${selSummary}"`,
      };
    });

    // B5: Section & line management at scale + zero-length delete (endpoint & interior) + shared station jump/edit + delete section/line
    await runStep(page, results, 'B5-sections-zero-length-shared-stations-scale', async () => {
      // Collapse all / Expand all
      await page.getByTestId('data-view-button').click();
      await page.getByTestId('data-view-collapse-all').click();
      await page.keyboard.press('Escape');
      const collapsedCount = (await getProjectSnapshot(page)).collapsedLines;
      await page.getByTestId('data-view-button').click();
      await page.getByTestId('data-view-expand-all').click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(250);

      // Scroll to top before clicking Line 01's section tag
      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 0;
        el.scrollLeft = 0;
      });
      await page.waitForTimeout(250);

      const l1 = seededMeta.lineIds[0]!;
      const tag1 = page.getByTestId(`data-line-section-${l1}`);
      await expect(tag1).toBeVisible();
      await tag1.click();
      const secSearch = page.getByTestId('data-section-search');
      await expect(secSearch).toBeVisible({ timeout: 5000 });
      await secSearch.fill('Section 08');
      await secSearch.press('Enter');
      await expect(tag1).toHaveText('Section 08');
      await page.keyboard.press('Control+z');
      await expect(tag1).toHaveText('Section 01');

      // Distant merge chip Line 01:10 -> Line 26:0
      const l26 = seededMeta.lineIds[25]!;
      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 33 * 18;
      });
      await page.waitForTimeout(250);
      const jumpChip = page.getByTestId(`data-chip-merge-st-${l1}-10-${l26}-0`);
      await expect(jumpChip).toBeVisible();
      await jumpChip.click();
      await page.waitForTimeout(250);
      const distantJumpOk = (await getProjectSnapshot(page)).activeRowKey === `st:${l26}:0`;

      // Edit non-owner side (Line 26:0) comment at scale -> confirm via primary button
      const c26 = page.getByTestId(`data-cell-st-${l26}-0-comment`);
      await c26.dblclick();
      await page.getByTestId('data-grid-cell-editor').fill('junction 1-26 verified');
      await page.getByTestId('data-grid-cell-editor').press('Enter');
      await page.waitForTimeout(300);
      let sharedPromptAtScale = false;
      const sharedDlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first();
      if (await sharedDlg.isVisible().catch(() => false)) {
        sharedPromptAtScale = true;
        await sharedDlg.locator('button').filter({ hasText: /Change the/i }).first().click();
        await page.waitForTimeout(250);
      }

      // Delete endpoint zero-length shot on Line 10 (shot 1) -> Cancel then Confirm
      const l10 = seededMeta.lineIds[9]!;
      await page.getByTestId('data-lines-button').click();
      await page.getByTestId('data-lines-search').fill('Line 10');
      await page.locator('[data-testid^="data-lines-only-"]').first().click();
      await page.keyboard.press('Escape');
      await page.waitForTimeout(200);
      const l10ScrollTopAfterOnly = await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => el.scrollTop);
      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 0;
      });
      await page.waitForTimeout(200);
      await page.getByTestId(`data-row-sh-${l10}-1`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(200);
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /Cancel/i }).click();
      const l10AfterCancel = await page.evaluate((lid) => {
        return (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!.shots.length;
      }, l10);
      await page.getByTestId(`data-row-sh-${l10}-1`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(200);
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /^Delete$/i }).click();
      await page.waitForTimeout(250);
      const l10AfterConfirm = await page.evaluate((lid) => {
        return (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!.shots.length;
      }, l10);

      // Delete interior zero-length shot on Line 40 (shot 11) -> Shift Geometry
      const l40 = seededMeta.lineIds[39]!;
      await page.getByTestId('data-chips-clear-all').click();
      await page.getByTestId('data-lines-button').click();
      await page.getByTestId('data-lines-search').fill('Line 40');
      await page.locator('[data-testid^="data-lines-only-"]').first().click();
      await page.keyboard.press('Escape');
      await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
        el.scrollTop = 33 * 18;
      });
      await page.waitForTimeout(250);
      await page.getByTestId(`data-row-sh-${l40}-11`).click();
      await page.keyboard.press('Delete');
      await page.waitForTimeout(250);
      const l40DlgType = (await getProjectSnapshot(page)).activeDialog;
      await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /Shift Geometry/i }).click();
      await page.waitForTimeout(250);
      const l40AfterConfirm = await page.evaluate((lid) => {
        return (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState().project!.lines.find((x) => x.id === lid)!.shots.length;
      }, l40);
      await page.getByTestId('data-chips-clear-all').click();

      // Delete Line 50 & Section 10 via Sections panel at scale
      const sec10Id = seededMeta.sectionIds[9]!;
      const l50Id = seededMeta.lineIds[49]!;
      await page.locator('[data-testid="sections-tree"]').evaluate((el) => {
        el.scrollTop = el.scrollHeight;
      });
      await page.waitForTimeout(200);
      let deletedL50 = false;
      if (await page.getByTestId(`line-row-${l50Id}`).isVisible().catch(() => false)) {
        await page.getByTestId(`line-row-${l50Id}`).click({ button: 'right' });
        await page.getByRole('button', { name: /Delete Line/i }).click();
        await page.waitForTimeout(200);
        await page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first().getByRole('button', { name: /^Delete$/i }).click();
        await page.waitForTimeout(250);
        deletedL50 = (await getProjectSnapshot(page)).linesCount === 49;
      }
      let deletedSec10 = false;
      if (await page.getByTestId(`section-header-${sec10Id}`).isVisible().catch(() => false)) {
        await page.getByTestId(`section-header-${sec10Id}`).click({ button: 'right' });
        await page.getByRole('button', { name: 'Delete Section' }).click();
        await page.waitForTimeout(200);
        deletedSec10 = (await getProjectSnapshot(page)).sectionsCount === 9;
      }

      // Add loop closure now to verify misclosure chip rendering at scale
      await page.evaluate(
        async ({ l1Id, l2Id }) => {
          await (window as unknown as E2EWindow).__E2E_TEST__.projectStore
            .getState()
            .createLoopClosure({ line_id: l1Id, station_index: 20 }, { line_id: l2Id, station_index: 20 }, 'batch');
        },
        { l1Id: seededMeta.lineIds[0]!, l2Id: seededMeta.lineIds[1]! },
      );

      return {
        status: l10ScrollTopAfterOnly > 0 ? 'FRICTION' : 'OK',
        notes: `CollapseAll=${collapsedCount} -> ExpandAll OK; moved Line 01->Section 08 & Ctrl+Z OK; distant merge chip L1:10->L26:0 jumped=${distantJumpOk}, sharedPromptAtScale=${sharedPromptAtScale}; Lines->Only(Line 10) kept stale scrollTop=${l10ScrollTopAfterOnly}px (landed at bottom of Line 10!); Line 10 endpoint zero-len: cancel=${l10AfterCancel}, confirm=${l10AfterConfirm}; Line 40 interior zero-len: dlg=${l40DlgType}, afterShift=${l40AfterConfirm}; scale deletes: Line50=${deletedL50}, Section10=${deletedSec10}`,
      };
    });

    // B6: Map split pane, Survey handoff & Back-to-Data context preservation + Survey "Open in Data"
    await runStep(page, results, 'B6-map-split-survey-return-context', async () => {
      const l26 = seededMeta.lineIds[25]!;
      await page.getByTestId('data-rowtype-shots').click();
      await page.getByTestId('data-find-input').fill('start L26');
      await expect(page.getByTestId('data-find-count')).toHaveText('1 of 1', { timeout: 5000 });
      await page.keyboard.press('Escape');

      await page.getByTestId(`data-row-sh-${l26}-1`).hover();
      await page.getByTestId(`data-row-map-sh-${l26}-1`).click();
      await expect(page.getByTestId('data-map-pane-header')).toBeVisible();
      const sSplit = await snap(page, 'b04-data-map-split-1440x900.png');

      const splitter = page.getByTestId('data-map-pane-splitter');
      const wBefore = (await getProjectSnapshot(page)).mapPaneWidth;
      await splitter.focus();
      await page.keyboard.press('Shift+ArrowLeft');
      await page.waitForTimeout(450);
      const wAfter = (await getProjectSnapshot(page)).mapPaneWidth;

      await page.getByTestId(`data-cell-sh-${l26}-1-length`).click();
      await page.keyboard.press('Alt+s');
      await expect.poll(async () => (await getProjectSnapshot(page)).appMode).toBe('survey');
      const backChip = page.getByTestId('back-to-data');
      await expect(backChip).toBeVisible();
      const backText = await backChip.textContent();
      await snap(page, 'b05-survey-with-back-chip.png');

      await backChip.click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      const afterReturn = await getProjectSnapshot(page);

      // Test Survey -> Open in Data from docked DataTable
      await page.getByTestId('mode-survey').click();
      await page.keyboard.press('Control+3');
      await expect(page.getByTestId('data-table-open-in-data')).toBeVisible();
      await page.getByTestId('data-table-open-in-data').click();
      await expect(page.getByTestId('data-workspace')).toBeVisible();
      const afterOpenInData = await getProjectSnapshot(page);
      if (await page.getByTestId('data-chips-clear-all').isVisible().catch(() => false)) {
        await page.getByTestId('data-chips-clear-all').click();
      }
      return {
        notes: `Map split opened; splitter Shift+ArrowLeft ${wBefore}->${wAfter}px; Survey backChip="${backText}"; returned: rowType=${afterReturn.filterRowTypes}, activeRowKey=${afterReturn.activeRowKey}, mapPaneOpen=${afterReturn.mapPaneOpen}; Survey "Open in Data" filtered lineIds=${JSON.stringify(afterOpenInData.filterLineIds)}`,
        screenshot: sSplit,
      };
    });

    // B7: Layout & legibility check at 1024x768
    await runStep(page, results, 'B7-viewport-1024x768-layout', async () => {
      await page.setViewportSize({ width: 1024, height: 768 });
      await page.waitForTimeout(350);

      const metricsOpen = await page.evaluate(() => {
        const ws = document.querySelector('[data-testid="data-workspace"]') as HTMLElement | null;
        const tb = document.querySelector('[data-testid="data-toolbar-row"]') as HTMLElement | null;
        const mapPane = document.querySelector('[data-testid="map-pane"]') as HTMLElement | null;
        const secPanel = document.querySelector('[data-testid="sections-panel"]') as HTMLElement | null;
        return {
          wsWidth: ws ? Math.round(ws.getBoundingClientRect().width) : 0,
          mapWidth: mapPane ? Math.round(mapPane.getBoundingClientRect().width) : 0,
          secWidth: secPanel ? Math.round(secPanel.getBoundingClientRect().width) : 0,
          tbOverflow: tb ? tb.scrollWidth > tb.clientWidth : false,
          tbRows: tb ? new Set([...tb.children].map((c) => Math.round(c.getBoundingClientRect().top))).size : 0,
          compact: document.querySelector('[data-testid="data-toolbar"]')?.getAttribute('data-compact'),
        };
      });
      const s1024Split = await snap(page, 'b06-1024x768-split-open.png');

      await page.getByTestId('data-map-pane-close').click();
      await page.waitForTimeout(250);
      const s1024Full = await snap(page, 'b07-1024x768-full-grid.png');
      return {
        notes: `1024x768 split metrics=${JSON.stringify(metricsOpen)}, fullGridPng=${s1024Full}`,
        screenshot: s1024Split,
      };
    });

    fs.writeFileSync(path.join(OUT_DIR, 'scenario-b-results.json'), JSON.stringify(results, null, 2));
    console.log('=== SCENARIO B COMPLETE ===');
  });
});
