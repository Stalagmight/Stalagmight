/**
 * Temporary Scenario B addendum UX review script for PR #734 (Data workspace).
 * Covers on the populated 10-section / 50-line / 1,000-shot survey:
 *   B-Add1: Add line + TSV paste + map place + return to Data
 *   B-Add2: Append a shot to an existing line (Data -> Survey handoff -> Back to Data)
 *   B-Add3: Detach a shared station (Data -> Survey Details -> Detach -> Back to Data)
 *   B-Add4: Delete a line and delete a section (reachable rows in Sections panel + undo check)
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { test, expect, type Page } from './fixtures/coverage';
import { setupMockedPage, createProject, waitForMapReady, waitForNoDialogs } from './helpers/app';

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
            shots: Array<{ id: number; length: number; comment?: string | null }>;
          }>;
          station_merges?: Array<{ station_a: StationRef; station_b: StationRef }>;
        } | null;
        stations: Array<{ station_ref: StationRef; name?: string | null; comment?: string | null }>;
        createLine: (payload: unknown, caveSectionId?: number | null) => Promise<{ success: boolean; line_id?: number }>;
        createCaveSection: (name: string, color: string, lineIds?: number[]) => Promise<{ success: boolean; cave_section_id?: number }>;
        mergeStations: (a: StationRef, b: StationRef) => Promise<unknown>;
      };
    };
    uiStore: {
      getState: () => {
        appMode: string;
        activeDialog: string | null;
        placementMode: unknown;
      };
    };
    dataWorkspaceStore: {
      getState: () => {
        activeRowKey: string | null;
        mapPaneOpen: boolean;
      };
    };
  };
};

async function snap(page: Page, filename: string): Promise<string> {
  await page.screenshot({ path: path.join(SHOT_DIR, filename), fullPage: false });
  return `screenshots/${filename}`;
}

async function snapshot(page: Page) {
  return page.evaluate(() => {
    const st = (window as unknown as E2EWindow).__E2E_TEST__.projectStore.getState();
    const ui = (window as unknown as E2EWindow).__E2E_TEST__.uiStore.getState();
    const dw = (window as unknown as E2EWindow).__E2E_TEST__.dataWorkspaceStore.getState();
    const p = st.project;
    return {
      appMode: ui.appMode,
      activeDialog: ui.activeDialog,
      placementMode: ui.placementMode !== null,
      sectionsCount: p?.cave_sections?.length ?? 0,
      linesCount: p?.lines.length ?? 0,
      totalShots: (p?.lines ?? []).reduce((s, l) => s + l.shots.length, 0),
      stationsCount: st.stations.length,
      mergesCount: p?.station_merges?.length ?? 0,
      activeRowKey: dw.activeRowKey,
      mapPaneOpen: dw.mapPaneOpen,
      line1Shots: p?.lines.find((l) => l.id === 1)?.shots.length ?? null,
      line51: p?.lines.find((l) => l.name === 'Line 51 Added')
        ? {
            id: p.lines.find((l) => l.name === 'Line 51 Added')!.id,
            sectionId: p.lines.find((l) => l.name === 'Line 51 Added')!.cave_section_id ?? null,
            shots: p.lines.find((l) => l.name === 'Line 51 Added')!.shots.length,
          }
        : null,
    };
  });
}

test.describe('Scenario B Addendum UX Review PR #734', () => {
  test.setTimeout(180_000);

  test.beforeEach(async ({ context, page }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
    await page.addInitScript(() => {
      (window as unknown as E2EWindow).__E2E_MOCK_UNDO_EDITS__ = true;
    });
  });

  test('Scenario B Addendum: Add line, append shot, detach shared station, delete line & section', async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'UX Review Large Addendum');
    await waitForMapReady(page);
    await waitForNoDialogs(page);

    // Seed identical 10 sections, 50 lines, 1,000 shots (20/line), 5 merges
    const seeded = await page.evaluate(async () => {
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
          const az = (lineNum * 17 + j * 9) % 360;
          const d1 = 5 + secIdx * 2 + j * 0.4;
          return {
            azimuth_in: az,
            azimuth_out: az,
            length: Number((4 + ((lineNum + j) % 14) + 0.5).toFixed(1)),
            depth_in: Number(d1.toFixed(1)),
            depth_out: Number((d1 + 0.4).toFixed(1)),
            left: 1.5,
            right: 2.0,
            up: 1.0,
            down: 0.5,
            comment: j === 0 ? `start L${lineNum}` : null,
            kind: 'Normal',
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

    const startSnap = await snapshot(page);
    console.log(`[ADDENDUM SEED] ${JSON.stringify(startSnap)}`);

    // Enter Data mode
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await page.waitForTimeout(250);

    // ── B-Add1: Add line + paste + place + return ───────────────────────────
    await page.getByTestId('data-add-line').click();
    const dlg = page.getByTestId('import-line-dialog');
    await expect(dlg).toBeVisible();
    const defaultLineName = await page.getByTestId('line-name-input').inputValue();
    await page.getByTestId('line-name-input').fill('Line 51 Added');

    // Select Section 01
    await page.getByTestId('import-line-section-select').click();
    await page.locator('[data-testid^="import-line-section-select-option-"]').filter({ hasText: 'Section 01' }).first().click();

    // Paste 3 shots via clipboard
    const colKeys = await dlg.locator('[data-testid^="new-line-header-"]').evaluateAll((els) =>
      els.map((e) => e.getAttribute('data-testid')?.replace('new-line-header-', '') ?? ''),
    );
    const activeCols = colKeys.slice(colKeys.indexOf('length'));
    const tsvRows = [
      { length: '11.5', _azimuth_avg: '45', depth_in: '10', depth_out: '10.5', comment: 'added 51-1' },
      { length: '9.0', _azimuth_avg: '50', depth_in: '10.5', depth_out: '11.0', comment: 'added 51-2' },
      { length: '13.2', _azimuth_avg: '55', depth_in: '11.0', depth_out: '11.2', comment: 'added 51-3' },
    ];
    const tsv = tsvRows.map((r) => activeCols.map((k) => (r as Record<string, string>)[k] ?? '').join('\t')).join('\n');
    await page.evaluate((text) => navigator.clipboard.writeText(text), tsv);
    await page.getByTestId('new-line-cell-0-length').click();
    await page.keyboard.press('Control+v');
    await page.waitForTimeout(250);
    await snap(page, 'b08-add-line-dialog-large.png');

    await expect(page.getByTestId('import-line-create')).toBeEnabled();
    await page.getByTestId('import-line-create').click();
    await page.waitForTimeout(400);
    const duringPlace = await snapshot(page);
    const placementVisible = await page.getByTestId('placement-mode-indicator').isVisible().catch(() => false);
    const box = await page.getByTestId('map-canvas').boundingBox();
    if (box) {
      await page.mouse.click(box.x + box.width * 0.6, box.y + box.height * 0.4);
      await page.waitForTimeout(450);
    }
    const afterPlace = await snapshot(page);
    const backChipAfterPlace = await page.getByTestId('back-to-data').isVisible().catch(() => false);
    await snap(page, 'b09-after-add-line-place-large.png');

    // Return manually to Data mode
    await page.getByTestId('mode-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await page.waitForTimeout(250);
    const statusAfterAdd = await page.getByTestId('data-status-counts').textContent();
    console.log(
      `[B-ADD1 ADD LINE] defaultName="${defaultLineName}", duringPlace={mode:${duringPlace.appMode},placement:${duringPlace.placementMode},banner:${placementVisible}}, afterPlace={mode:${afterPlace.appMode},backChip:${backChipAfterPlace},lines:${afterPlace.linesCount},shots:${afterPlace.totalShots},line51:${JSON.stringify(afterPlace.line51)}}, dataStatus="${statusAfterAdd}"`,
    );

    // ── B-Add2: Append to existing line (Line 01) from Data -> Survey -> Back to Data ──
    const l1 = seeded.lineIds[0]!;
    await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
      el.scrollTop = 0;
      el.scrollLeft = 0;
    });
    await page.waitForTimeout(200);
    const draftCountInData = await page.locator('[data-testid="data-workspace"] .sg-row-draft').count();
    await page.getByTestId(`data-cell-sh-${l1}-1-length`).click();
    await page.keyboard.press('Alt+s');
    await expect.poll(async () => (await snapshot(page)).appMode).toBe('survey');
    const backChipBeforeAppend = await page.getByTestId('back-to-data').textContent();

    await page.keyboard.press('Control+3');
    await expect(page.getByTestId('data-table')).toBeVisible({ timeout: 5000 });
    // Scroll Survey's docked DataTable to the bottom (row 20 = trailing draft row on 20-shot Line 01)
    await page.locator('[data-testid="data-table"] [role="grid"]').evaluate((el) => {
      el.scrollTop = el.scrollHeight;
    });
    await page.waitForTimeout(250);
    const draftIdx = 20;
    await expect(page.getByTestId(`grid-row-${draftIdx}`)).toHaveClass(/sg-row-draft/);
    const fillSurveyCell = async (col: string, val: string) => {
      await page.getByTestId(`grid-cell-${draftIdx}-${col}`).dblclick();
      const ed = page.getByTestId('grid-cell-editor');
      await ed.fill(val);
      await ed.press('Enter');
    };
    await fillSurveyCell('length', '7.7');
    await fillSurveyCell('_azimuth_avg', '123');
    await fillSurveyCell('depth_in', '13.0');
    await fillSurveyCell('depth_out', '13.4');
    await page.waitForTimeout(300);
    await snap(page, 'b10-append-shot-large-survey.png');

    await page.getByTestId('back-to-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await page.waitForTimeout(250);
    const afterAppend = await snapshot(page);
    console.log(
      `[B-ADD2 APPEND SHOT] draftCountInData=${draftCountInData}, backChip="${backChipBeforeAppend}", line1Shots=${afterAppend.line1Shots}, totalShots=${afterAppend.totalShots}, returnedActiveRow=${afterAppend.activeRowKey}`,
    );

    // ── B-Add3: Detach a shared station (Line 01:10 <-> Line 26:0) on the large survey ──
    const l26 = seeded.lineIds[25]!;
    await page.locator('[data-testid="data-workspace"] [role="grid"]').evaluate((el) => {
      el.scrollTop = 33 * 18;
      el.scrollLeft = 0;
    });
    await page.waitForTimeout(250);
    const chip1to26 = page.getByTestId(`data-chip-merge-st-${l1}-10-${l26}-0`);
    await expect(chip1to26).toBeVisible();
    await page.getByTestId(`data-cell-st-${l1}-10-comment`).click();
    await page.keyboard.press('Alt+s');
    await expect.poll(async () => (await snapshot(page)).appMode).toBe('survey');
    if (!(await page.getByTestId('detail-panel').isVisible().catch(() => false))) {
      await page.getByTestId('panel-open-detail').click();
    }
    await page.waitForTimeout(300);
    const unmergeBtn = page.getByTestId(`detail-unmerge-${l26}-0`);
    await expect(unmergeBtn).toBeVisible();
    await unmergeBtn.click();
    await page.waitForTimeout(350);
    let detachDialogShown = false;
    if (await page.getByTestId('unmerge-stations-dialog').isVisible().catch(() => false)) {
      detachDialogShown = true;
      await snap(page, 'b11-detach-shared-station-large.png');
      await page.getByTestId('unmerge-stations-confirm').click();
      await page.waitForTimeout(300);
    } else {
      await snap(page, 'b11-detach-shared-station-large.png');
    }
    const afterDetach = await snapshot(page);
    await page.getByTestId('back-to-data').click();
    await expect(page.getByTestId('data-workspace')).toBeVisible();
    await page.waitForTimeout(250);
    const chipCountAfterDetach = await page.getByTestId(`data-chip-merge-st-${l1}-10-${l26}-0`).count();
    console.log(
      `[B-ADD3 DETACH SHARED] detachDialogShown=${detachDialogShown}, merges=${startSnap.mergesCount}->${afterDetach.mergesCount}, chipAfterDetach=${chipCountAfterDetach}, returnedActiveRow=${afterDetach.activeRowKey}`,
    );

    // ── B-Add4: Delete a line (Line 02) and delete a section (Section 01) using reachable rows ──
    const l2 = seeded.lineIds[1]!;
    const sec1 = seeded.sectionIds[0]!;
    // Ensure Sections tree is scrolled to top so Section 01 and Line 02 are visible and reachable
    await page.evaluate(() => {
      const tree = document.querySelector('[data-testid="sections-tree"]');
      let el: HTMLElement | null = tree as HTMLElement | null;
      while (el) {
        if (el.scrollHeight > el.clientHeight) el.scrollTop = 0;
        el = el.parentElement;
      }
    });
    await page.waitForTimeout(200);

    // Delete Line 02 (20 shots)
    await expect(page.getByTestId(`line-row-${l2}`)).toBeVisible();
    await page.getByTestId(`line-row-${l2}`).click({ button: 'right' });
    await page.getByRole('button', { name: /Delete Line/i }).click();
    await page.waitForTimeout(200);
    const lineDlg = page.locator('[role="dialog"]:visible, [role="alertdialog"]:visible').first();
    const lineDelConfirmVisible = await lineDlg.isVisible();
    await lineDlg.getByRole('button', { name: /^Delete$/i }).click();
    await page.waitForTimeout(300);
    const afterDelLine = await snapshot(page);

    // Delete Section 01 -> verify ungrouping -> Ctrl+Z undo restores Section 01 -> delete again
    await expect(page.getByTestId(`section-header-${sec1}`)).toBeVisible();
    await page.getByTestId(`section-header-${sec1}`).click({ button: 'right' });
    await page.getByRole('button', { name: 'Delete Section' }).click();
    await page.waitForTimeout(250);
    const afterDelSec1 = await snapshot(page);
    await page.keyboard.press('Control+z');
    await page.waitForTimeout(250);
    const afterUndoSec1 = await snapshot(page);
    await page.getByTestId(`section-header-${sec1}`).click({ button: 'right' });
    await page.getByRole('button', { name: 'Delete Section' }).click();
    await page.waitForTimeout(250);
    const finalSnap = await snapshot(page);
    const finalStatus = await page.getByTestId('data-status-counts').textContent();
    await snap(page, 'b12-after-delete-line-section-large.png');
    console.log(
      `[B-ADD4 DELETE LINE & SECTION] lineDelConfirm=${lineDelConfirmVisible}, afterDelLine={lines:${afterDelLine.linesCount},shots:${afterDelLine.totalShots}}, afterDelSec1={sections:${afterDelSec1.sectionsCount}}, afterCtrlZ={sections:${afterUndoSec1.sectionsCount}}, final={sections:${finalSnap.sectionsCount},lines:${finalSnap.linesCount},shots:${finalSnap.totalShots},merges:${finalSnap.mergesCount}}, dataStatus="${finalStatus}"`,
    );
  });
});
