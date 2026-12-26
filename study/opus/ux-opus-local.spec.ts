/**
 * UX review script for the Data workspace (PR #734 at 688c7033c). Local only, synthetic data.
 * A: empty project built by hand. B: 10 sections, 50 lines, 1,000 shots.
 * Actions go through the UI. Stores: seeding B and reading state. Two harness aids, both runtime-only:
 *  - layoutShim: the IPC mock draws every line on one row of points, so stations are laid out by
 *    dead reckoning in the reply (display coordinates only).
 *  - preview_delete_shot: the mock always claims a junction and a closure; answered as "none".
 * Outcomes are recorded (rec), not asserted, so one surprise never hides later tasks.
 */
import { test, type Page } from '@playwright/test';
import * as fs from 'node:fs';
import * as app from './helpers/app';

/* eslint-disable @typescript-eslint/no-explicit-any */
const OUT = process.env.UX_OUT ?? '/tmp/ux734/opus';
test.use({ viewport: { width: 1440, height: 900 }, video: { mode: 'on', size: { width: 1440, height: 900 } }, permissions: ['clipboard-read', 'clipboard-write'] });

const layoutShim = () => {
  const T = (window as any).__TAURI_INTERNALS__; if (T.__uxShim2) return; T.__uxShim2 = true;
  const invoke = T.invoke.bind(T);
  T.invoke = async (cmd, ...rest) => {
    const r = await invoke(cmd, ...rest);
    if (cmd !== 'get_project_state_binary' || !r?.length) return r;
    const env = window.MessagePack.decode(new Uint8Array(r));
    const sf = env.shots_floats, su = env.stations_uints, st = env.stations_floats;
    const S = new DataView(sf.buffer, sf.byteOffset, sf.byteLength), U = new DataView(su.buffer, su.byteOffset, su.byteLength);
    const outBuf = new Uint8Array(st.byteLength), F = new DataView(outBuf.buffer);
    const key = (l, i) => l + ':' + i, idxOf = new Map(), pos = new Map();
    for (let k = 0; k < env.station_count; k++) idxOf.set(key(U.getUint32(k * 8, true), U.getUint32(k * 8 + 4, true)), k);
    const merged = new Map(env.station_merged_with);
    env.project_header.lines.forEach((ln, order) => {
      const f = (i, o) => S.getFloat32((ln.shot_offset + i) * 48 + o, true);
      const rel = [[0, 0, ln.shot_count ? f(0, 12) : 0]];
      for (let i = 0; i < ln.shot_count; i++) { const p = rel[i], a = (f(i, 0) * Math.PI) / 180, dz = f(i, 16) - f(i, 12), h = Math.sqrt(Math.max(0, f(i, 8) ** 2 - dz ** 2)); rel.push([p[0] + h * Math.sin(a), p[1] + h * Math.cos(a), f(i, 16)]); }
      let off = [(order % 10) * 70, -Math.floor(order / 10) * 90 - 20 * (order > 0)];
      for (let i = 0; i < rel.length; i++) { const m = (merged.get(idxOf.get(key(ln.id, i))) ?? []).map((x) => pos.get(key(x.line_id, x.station_index))).find(Boolean); if (m) { off = [m[0] - rel[i][0], m[1] - rel[i][1]]; break; } }
      rel.forEach((q, i) => pos.set(key(ln.id, i), [q[0] + off[0], q[1] + off[1], q[2]]));
    });
    for (const [k, i] of idxOf) { const q = pos.get(k) ?? [0, 0, 0]; q.forEach((v, j) => F.setFloat64(i * 24 + j * 8, v, true)); }
    env.stations_floats = outBuf;
    return Array.from(window.MessagePack.encode(env));
  };
};

function kit(page: Page, name: string) {
  const t0 = Date.now(); const rows: { t: number; step: string; result: unknown }[] = [];
  const save = () => fs.writeFileSync(`${OUT}/outcomes-${name}.json`, JSON.stringify(rows, null, 1));
  const id = (t: string) => page.getByTestId(t);
  const k = {
    id,
    rec: (step: string, result: unknown) => { rows.push({ t: Math.round((Date.now() - t0) / 100) / 10, step, result }); save(); },
    step: async (step: string, fn: () => Promise<unknown>) => {
      try { const r = await fn(); if (r !== undefined) k.rec(step, r); } catch (e) { k.rec(step, `SCRIPT ERROR ${(e as Error).message.slice(0, 220)}`); }
    },
    shot: async (f: string) => { await page.waitForTimeout(150); await page.screenshot({ path: `${OUT}/screens/${f}.png` }); },
    wait: (ms = 400) => page.waitForTimeout(ms),
    key: (x: string) => page.keyboard.press(x),
    paste: async (text: string) => { await page.evaluate((t) => navigator.clipboard.writeText(t), text); await page.keyboard.press('Control+v'); await page.waitForTimeout(500); },
    active: () => page.evaluate(() => document.activeElement?.getAttribute('aria-activedescendant') ?? document.activeElement?.getAttribute('data-testid') ?? document.activeElement?.tagName),
    row: () => page.evaluate(() => (window as any).__E2E_TEST__.dataWorkspaceStore.getState().activeRowKey),
    mode: () => page.evaluate(() => (window as any).__E2E_TEST__.uiStore.getState().appMode),
    line: (n: string) => page.evaluate((nm) => { const l = (window as any).__E2E_TEST__.projectStore.getState().project.lines.find((x: any) => x.name === nm); return l ? l.shots.map((s: any) => [Math.round(s.length * 1000) / 1000, s.azimuth_in, s.depth_in, s.depth_out].join('/')) : null; }, n),
    sections: () => page.evaluate(() => { const p = (window as any).__E2E_TEST__.projectStore.getState().project; return (p.cave_sections ?? []).map((s: any) => `${s.name}:${p.lines.filter((l: any) => l.cave_section_id === s.id).length}`).join(', ') || 'none'; }),
    counts: () => page.evaluate(() => { const s = (window as any).__E2E_TEST__.projectStore.getState(); return { sections: s.project.cave_sections.length, lines: s.project.lines.length, shots: s.project.lines.reduce((n: number, l: any) => n + l.shots.length, 0), stations: s.stations.length, shotsPerLine: [...new Set(s.project.lines.map((l: any) => l.shots.length))], sharedStationRows: s.stations.filter((x: any) => x.merged_with?.length).length, zeroLengthShots: s.project.lines.flatMap((l: any) => l.shots).filter((x: any) => x.length === 0).length }; }),
    toasts: () => page.evaluate(() => [...new Set([...document.querySelectorAll('[data-testid^="toast"],[role=status],[role=alert]')].filter((e) => e.getBoundingClientRect().width > 40).map((e) => (e as HTMLElement).innerText.replace(/\s+/g, ' ')).filter(Boolean))]),
    // The Sections list draws only the rows near its viewport: scroll it until the row is on screen.
    toLine: async (t: string) => {
      const list = id('sections-list'); const b = (await list.boundingBox())!;
      // Hovering a grid row scrolls this list to its line, so move the pointer off the grid first.
      await page.mouse.move(b.x + 100, b.y - 20); await page.waitForTimeout(500);
      for (let top = 0; top < 5000; top += 250) {
        await list.evaluate((e, y) => { e.scrollTop = y; }, top); await page.waitForTimeout(120);
        if (!(await id(t).count())) continue;
        const r = (await id(t).boundingBox())!; if (r.y >= b.y && r.y + r.height <= b.y + b.height) return;
      }
      throw new Error(`${t} not found in the Sections list`);
    },
    // Opens a context menu. A second try is recorded: it means the first right-click showed no menu.
    rclick: async (t: string) => {
      const sel = '[data-testid$="context-menu"],[data-testid="data-header-menu"]';
      for (let n = 1; n <= 3; n++) {
        await id(t).scrollIntoViewIfNeeded(); await page.waitForTimeout(350);
        const box = (await id(t).boundingBox())!;
        await id(t).click({ button: 'right' }); await page.waitForTimeout(300);
        if (await page.locator(sel).count()) return;
        const after = await id(t).boundingBox();
        k.rec(`right-click ${t} try ${n}: no menu`, { topBefore: Math.round(box.y), topAfter: after && Math.round(after.y), height: Math.round(box.height) });
      }
    },
    menu: (t: string) => id(t).innerText().then((s) => s.replace(/\n+/g, ' | ')),
    text: (t: string) => id(t).innerText().then((s) => s.replace(/\s+/g, ' ').trim()),
    find: async (q: string) => { await id('data-find-input').fill(q); await page.waitForTimeout(300); const n = await id('data-find-count').innerText(); await id('data-find-input').press('Enter'); await page.waitForTimeout(300); await id('data-find-clear').click(); await page.waitForTimeout(150); return n; },
    station: async (l: number, i: number) => { const s = (await app.getStationScreenPositions(page)).find((x) => x.lineId === l && x.stationIndex === i)!; const b = (await id('map-canvas').boundingBox())!; return { x: b.x + s.x, y: b.y + s.y, paneX: Math.round(s.x), paneY: Math.round(s.y), pane: [Math.round(b.width), Math.round(b.height)], inView: s.x > 0 && s.x < b.width && s.y > 0 && s.y < b.height }; },
    noJunctionPreview: () => page.evaluate(() => { const w = window as any; (w.__MOCK_IPC_OVERRIDES__ ??= {}).preview_delete_shot = { removed_station: { line_id: 0, station_index: 0 }, removed_merges: [], removed_closures: [], closure_to_merge: [], shift_blocked: false, shift_blocked_reasons: [], split_closure_to_merge: [], split_max_move_m: 0 }; }),
    header: () => page.evaluate(() => { const h = document.querySelector('[data-testid="data-grid-header-length"]')!.getBoundingClientRect(); const a = document.querySelector('[data-active-cell="true"]')?.getBoundingClientRect(); const g = document.querySelector('[data-testid="data-workspace"] [role=grid]')!; return { headerBottom: Math.round(h.bottom), activeRow: a ? [Math.round(a.top), Math.round(a.bottom)] : null, gridScrollLeft: g.scrollLeft }; }),
  };
  page.on('pageerror', (e) => k.rec('PAGE ERROR', `${e.message} :: ${(e.stack ?? '').split('\n').slice(1, 5).map((s) => s.trim().replace(/http:\/\/[^/]+/, '')).join(' < ')}`));
  return k;
}

async function boot(page: Page, name: string) {
  page.setDefaultTimeout(6000);
  await page.addInitScript(() => { (window as any).__E2E_MOCK_UNDO_EDITS__ = true; });
  await app.setupMockedPage(page);
  await app.createProject(page, name);
  await page.evaluate(layoutShim as any);
}

test('scenario A: empty project', async ({ page }) => {
  test.setTimeout(240_000);
  const k = kit(page, 'A'); const { id, rec, step, shot, wait, key } = k;
  await boot(page, 'UX empty cave'); await k.noJunctionPreview();
  await step('A01 find Data from a new project', async () => { await id('mode-data').click(); await wait(); await shot('A01-empty-data'); return k.text('data-empty'); });
  await step('A02 create the first section (panel icon button)', async () => { await id('sections-new-section-button').click(); await id('sections-new-section-input').fill('Entrance'); await key('Enter'); await wait(); return k.sections(); });
  await step('A03 Add line dialog opens; section preselected?', async () => { await id('data-add-line').click(); await wait(); const s = await k.text('import-line-section-select'); await id('line-name-input').fill('Main'); await app.selectDropdownOption(page, 'import-line-section-select', '0'); return { sectionDefault: s }; });
  await step('A04 type two shots with Tab; where does Enter go', async () => {
    await id('new-line-cell-0-length').click();
    for (const v of ['10', '90', '0']) { await page.keyboard.type(v); await key('Tab'); }
    await page.keyboard.type('3'); await key('Enter'); const after = await k.active();
    await id('new-line-cell-1-length').click();
    for (const v of ['12', '100', '3']) { await page.keyboard.type(v); await key('Tab'); }
    await page.keyboard.type('5'); await key('Enter');
    return { activeCellAfterEnterOnLastValue: after };
  });
  await step('A05 paste 3 shots, one with length 0', async () => { await id('new-line-cell-2-length').click(); await k.paste('8\t110\t5\t6\n0\t0\t6\t6\n9.5\t120\t6\t4'); await shot('A05-paste-zero-length'); return { toast: await k.toasts(), blocker: await k.text('import-line-blocker'), createEnabled: await id('import-line-create').isEnabled() }; });
  await step('A06 type 0 by hand, then 0.001', async () => { await id('new-line-cell-3-length').click(); await page.keyboard.type('0'); await key('Enter'); await wait(200); const open = await id('new-line-cell-editor').count(); await shot('A06-typed-zero-rejected'); const t = await k.toasts(); await id('new-line-cell-editor').fill('0.001'); await key('Enter'); await wait(200); return { editorStaysOpen: open === 1, messages: t, shownAfter0001: await k.text('new-line-cell-3-length') }; });
  await step('A07 Create jumps to Survey for placement; Esc', async () => { await id('import-line-create').click(); await wait(600); await shot('A07-placement-in-survey'); const m = await k.mode(); const hint = await k.text('placement-mode-indicator'); await key('Escape'); await wait(); const back = await id('import-line-dialog').count(); await id('import-line-create').click(); await wait(); return { mode: m, hint, escReturnsToSameDialog: back === 1 }; });
  await step('A08 click the map to place; where am I', async () => { await page.mouse.click(690, 450); await wait(900); await shot('A08-after-placement'); return { mode: await k.mode(), backToDataChip: await id('back-to-data').count(), line: await k.line('Main') }; });
  await step('A09 return to Data by the mode switch', async () => { await id('mode-data').click(); await wait(600); await shot('A09-data-first-view'); return { ...(await k.header()), note: 'gridScrollLeft > 0 means the Length column is cut off' }; });
  await step('A10 edit a length, Enter, Down, Tab', async () => { await id('data-cell-sh-1-1-length').click(); await page.keyboard.type('11.5'); await key('Enter'); await wait(); const a = await k.active(); await key('ArrowDown'); await key('Tab'); return { afterEnter: a, afterDownTab: await k.active(), line: await k.line('Main') }; });
  await step('A11 show the Name column and name a station', async () => { await id('data-columns-button').click(); await wait(200); await shot('A11-columns-name-hidden'); await id('data-columns-col-name').click(); await key('Escape'); await wait(200); await id('data-cell-st-1-0-name').click(); await page.keyboard.type('Ent'); await key('Enter'); await wait(); return k.text('data-row-name-st-1-0'); });
  await step('A12 station and shot notes', async () => { await id('data-cell-st-1-0-comment').click(); await page.keyboard.type('Tie-off on oak root'); await key('Enter'); await wait(300); await id('data-cell-sh-1-2-comment').click(); await page.keyboard.type('Low ceiling'); await key('Enter'); await wait(300); return [await k.text('data-cell-st-1-0-comment'), await k.text('data-cell-sh-1-2-comment')]; });
  await step('A13 undo one edit', async () => { await key('Control+z'); await wait(500); const t = await k.text('data-cell-sh-1-2-comment'); await id('data-cell-sh-1-2-comment').click(); await page.keyboard.type('Low ceiling'); await key('Enter'); await wait(300); return { commentAfterUndo: t }; });
  await step('A14 look for insert/add shot in the row menu', async () => { await k.rclick('data-row-sh-1-2'); await wait(200); const m = await k.menu('data-grid-context-menu'); await shot('A14-row-menu-no-insert'); await key('Escape'); return m; });
  await step('A15 line header menu', async () => { await k.rclick('data-line-header-1'); await wait(200); const m = await k.menu('data-grid-context-menu'); await key('Escape'); return m; });
  await step('A16 Clear row on a shot', async () => { await k.rclick('data-row-sh-1-3'); await page.getByText('Clear row').click(); await wait(300); const shown = await k.text('data-cell-sh-1-3-length'); await shot('A16-clear-row-phantom-blank'); const saved = await k.line('Main'); await key('Escape'); await key('Control+z'); await wait(400); const afterUndo = await k.text('data-cell-sh-1-3-length'); await id('mode-survey').click(); await wait(300); await id('mode-data').click(); await wait(500); return { shownLength: shown, projectStillHas: saved?.[2], shownAfterEscAndUndo: afterUndo, shownAfterModeRoundTrip: await k.text('data-cell-sh-1-3-length'), toasts: await k.toasts() }; });
  await step('A17 Alt+S handoff; is a table open to add a shot', async () => { await id('data-cell-sh-1-5-length').click(); await key('Alt+s'); await wait(700); await shot('A17-open-in-survey'); return { mode: await k.mode(), chip: await k.text('back-to-data'), dataTableOpen: await id('data-table').count() }; });
  await step('A18 append a shot in the Survey table', async () => { await id('panel-tab-data').click(); await wait(600); await id('grid-cell-5-length').click(); for (const v of ['7.5', '130', '4']) { await page.keyboard.type(v); await key('Tab'); } await page.keyboard.type('5'); await key('Enter'); await wait(500); return k.line('Main'); });
  await step('A19 insert a shot between two in the Survey table', async () => { await id('grid-gutter-1').scrollIntoViewIfNeeded(); await wait(300); await k.rclick('grid-gutter-1'); await wait(200); await page.getByText('Insert shot after').click(); await wait(300); const f = await k.active(); await id('grid-cell-2-length').click(); for (const v of ['4', '95', '5']) { await page.keyboard.type(v); await key('Tab'); } await page.keyboard.type('5'); await shot('A19-insert-in-survey-table'); await key('Enter'); await wait(500); return { focusAfterInsert: f, line: await k.line('Main') }; });
  await step('A20 Back to Data', async () => { await id('back-to-data').click(); await wait(500); return { mode: await k.mode(), activeRow: await k.row() }; });
  await step('A21 delete an ordinary shot: dialog and Cancel', async () => { await id('data-row-sh-1-3').click(); await key('Delete'); await wait(); const d = await k.text('delete-shot-choice-dialog'); const f = await page.evaluate(() => (document.activeElement as HTMLElement).innerText); await shot('A21-delete-shot'); await page.getByRole('button', { name: 'Cancel' }).click(); await wait(200); return { dialog: d, defaultFocus: f, shotsAfterCancel: (await k.line('Main'))?.length }; });
  await step('A22 confirm the ordinary delete', async () => { await id('data-row-sh-1-3').click(); await key('Delete'); await wait(300); await page.getByRole('button', { name: 'Shift Geometry' }).click(); await wait(500); return { line: await k.line('Main'), toast: await k.toasts(), undo: 'not judged: the mock records no undo step for delete_shot' }; });
  await step('A23 delete the 0.001 m shot (nearest thing to zero that can be typed)', async () => { const c = await page.evaluate(() => [...document.querySelectorAll('[data-testid^="data-cell-sh-1-"][data-testid$="-length"]')].find((e) => (e as HTMLElement).innerText === '0.001')?.getAttribute('data-testid')); await id(c!.replace('data-cell', 'data-row').replace('-length', '')).click(); await key('Delete'); await wait(300); const d = await k.text('delete-shot-choice-dialog'); await page.getByRole('button', { name: 'Shift Geometry' }).click(); await wait(500); return { dialog: d, line: await k.line('Main') }; });
  await step('A24 Delete on a station row and on a range', async () => { await id('data-row-st-1-2').click(); await key('Delete'); await wait(300); const t = await k.toasts(); await id('data-row-sh-1-1').click(); await id('data-row-sh-1-3').click({ modifiers: ['Shift'] }); await key('Delete'); await wait(300); return { station: t, range: await k.toasts(), shots: (await k.line('Main'))?.length }; });
  await step('A25 add a second line, no section', async () => { await id('data-add-line').click(); await wait(300); await id('line-name-input').fill('Side'); await id('new-line-cell-0-length').click(); await k.paste('6\t0\t3\t4\n7\t10\t4\t5\n5\t20\t5\t5'); await id('import-line-create').click(); await wait(600); await page.mouse.click(700, 300); await wait(900); await id('mode-data').click(); await wait(500); return { side: await k.line('Side'), sections: await k.sections() }; });
  await step('A26 create a section from the line header tag', async () => { await id('data-line-section-2').click(); await wait(200); await shot('A26-section-picker'); await page.keyboard.type('Downstream'); await key('Enter'); await wait(500); return k.sections(); });
  await step('A27 move Main across, undo', async () => { await id('data-line-section-1').click(); await page.keyboard.type('down'); await key('Enter'); await wait(500); const m = await k.sections(); await key('Control+z'); await wait(500); return { moved: m, undone: await k.sections() }; });
  await step('A28 Show on map from a row, pane closed', async () => { await id('data-cell-st-1-2-comment').click(); await key('Alt+m'); await wait(1600); await shot('A28-show-on-map-target-offscreen'); const a = await k.station(1, 2); await id('data-row-map-st-1-2').click(); await wait(1600); const b = await k.station(1, 2); return { first: a, secondClick: b }; });
  await step('A29 merge from the map pane without leaving Data', async () => { await id('fit-to-view-button').click(); await wait(1500); const a = await k.station(1, 2); await page.mouse.click(a.x, a.y, { button: 'right' }); await wait(300); await page.getByText('Merge With...').click(); await wait(300); const b = await k.station(2, 0); await page.mouse.click(b.x, b.y); await wait(800); await shot('A29-merge-dialog'); const d = await k.text('merge-dialog'); await id('merge-confirm').click(); await wait(900); await id('tool-select').click(); await shot('A29b-merged'); return { mode: await k.mode(), dialog: d }; });
  await step('A30 edit the shared station from the other line', async () => { await id('data-cell-st-2-0-comment').click(); await page.keyboard.type('Junction tee'); await key('Enter'); await wait(500); const d = await k.text('shown-identity-edit-dialog'); await shot('A30-shared-edit-confirm'); await key('Enter'); await wait(500); return { dialog: d, main: await k.text('data-cell-st-1-2-comment'), side: await k.text('data-cell-st-2-0-comment') }; });
  await step('A31 edit it from the owning line', async () => { await id('data-cell-st-1-2-comment').dblclick(); await id('data-grid-cell-editor').fill('Junction, big tee'); await key('Enter'); await wait(500); const dlg = await id('shown-identity-edit-dialog').count(); return { dialogShown: dlg, main: await k.text('data-cell-st-1-2-comment'), side: await k.text('data-cell-st-2-0-comment') }; });
  await step('A32 is there an unmerge in the grid', async () => { await k.rclick('data-row-st-2-0'); await wait(200); const m = await k.menu('data-grid-context-menu'); await key('Escape'); return m.includes('Detach') || m.includes('Merge'); });
  await step('A33 detach from the map: cancel, then confirm', async () => { const go = async () => { const s = await k.station(2, 0); await page.mouse.click(s.x, s.y, { button: 'right' }); await wait(300); await page.getByText('Detach Line from Station...').click(); await wait(500); }; await go(); const d = await k.text('unmerge-stations-dialog'); await shot('A33-detach'); await id('unmerge-stations-cancel').click(); await wait(300); const kept = await page.locator('[data-testid^="data-chip-"]').count(); await go(); await id('unmerge-stations-confirm').click(); await wait(700); const r = { dialog: d, chipsAfterCancel: kept, chipsAfterDetach: await page.locator('[data-testid^="data-chip-"]').count(), main: await k.text('data-cell-st-1-2-comment'), side: await k.text('data-cell-st-2-0-comment') }; await id('data-map-pane-close').click(); return r; });
  await step('A34 add a shot in Data through Sections > Edit Line', async () => { await k.rclick('line-row-2'); await page.getByText('Edit Line').click(); await wait(500); await id('shot-editor-cell-3-length').click(); for (const v of ['8', '30', '5']) { await page.keyboard.type(v); await key('Tab'); } await page.keyboard.type('6'); await key('Enter'); await shot('A34-edit-line-adds-shot'); await id('edit-line-save').click(); await wait(800); return { mode: await k.mode(), side: await k.line('Side') }; });
  await step('A35 delete line: cancel, confirm', async () => { const go = async () => { await k.rclick('line-row-2'); await page.getByText('Delete Line').click(); await wait(400); }; await go(); const d = (await page.locator('[role=dialog],[role=alertdialog]').first().innerText()).replace(/\s+/g, ' '); await shot('A35-delete-line'); await page.getByRole('button', { name: 'Cancel' }).click(); await wait(200); const kept = !!(await k.line('Side')); await go(); await page.getByRole('button', { name: /^Delete/ }).last().click(); await wait(600); return { dialog: d, keptOnCancel: kept, goneOnConfirm: !(await k.line('Side')), undo: 'not judged: the mock records no undo step for delete_line' }; });
  await step('A36 delete a section, undo', async () => { await k.toLine('section-header-0'); await k.rclick('section-header-0'); await wait(150); const m = await k.menu('context-menu'); await page.getByText('Delete Section').click(); await wait(500); const a = await k.sections(); await key('Control+z'); await wait(500); return { menu: m, after: a, undone: await k.sections() }; });
  await shot('A36-end'); rec('A end', await k.counts());
});

test('scenario B: populated project', async ({ page }) => {
  test.setTimeout(300_000);
  const k = kit(page, 'B'); const { id, rec, step, shot, wait, key } = k;
  await boot(page, 'UX populated cave'); await k.noJunctionPreview();
  const seeds: app.LineSeed[] = [];
  for (let l = 0; l < 50; l++) {
    const shots: app.LineSeed['shots'] = []; let d = 2 + (l % 5);
    for (let i = 0; i < 20; i++) {
      const zero = (l === 7 && i === 5) || (l === 31 && i === 9); const nd = zero ? d : Math.max(0, d + (((i * 7 + l * 3) % 5) - 2) * 0.5);
      const az = (l * 37 + i * 9) % 360;
      shots.push({ azimuth_in: az, azimuth_out: az, length: l === 22 && i === 10 ? 320 : zero ? 0 : 6 + ((i * 13 + l * 5) % 9), depth_in: d, depth_out: nd, left: 1 + (i % 3), right: 1 + (l % 3), up: 0.5, down: 0.5, comment: i % 10 === 4 ? `Flowstone ${l + 1}-${i + 1}` : null });
      d = nd;
    }
    seeds.push({ name: `Passage ${String(l + 1).padStart(2, '0')}`, shots });
  }
  await app.seedProjectWithLines(page, seeds);
  await page.evaluate(async () => {
    const st = () => (window as any).__E2E_TEST__.projectStore.getState(); const ids = st().project.lines.map((l: any) => l.id);
    const names = ['Entrance', 'Upper gallery', 'Lower gallery', 'North sump', 'South sump', 'Blue room', 'Restriction', 'Far passage', 'Side loops', 'Leads'];
    const cols = ['#4ecdc4', '#ff6b6b', '#ffd166', '#06d6a0', '#118ab2', '#ef476f', '#8338ec', '#fb5607', '#3a86ff', '#8ac926'];
    for (let s = 0; s < 10; s++) await st().createCaveSection(names[s], cols[s], ids.slice(s * 5, s * 5 + 5));
    for (let n = 1; n < 50; n++) if (n % 5) await st().mergeStations({ line_id: ids[n - 1], station_index: n % 2 ? 20 : 10 }, { line_id: ids[n], station_index: 0 });
  });
  rec('B00 seeded counts', await k.counts());
  await step('B01 enter Data', async () => { const t = Date.now(); await id('mode-data').click(); await page.locator('[data-testid^="data-row-st-"]').first().waitFor(); const ms = Date.now() - t; await wait(600); await shot('B01-data-first-view'); return { firstRowsMs: ms, status: await k.text('data-status-counts'), ...(await k.header()) }; });
  await step('B02 find comment, line name, section name, junction', async () => { await key('Control+f'); const f = await k.active(); const r: Record<string, string> = {}; for (const q of ['Flowstone 23', 'Passage 23', 'Upper gallery', 'Passage 02:0', '23:11']) r[q] = `${await k.find(q)} -> ${await k.row()}`; return { ctrlFFocus: f, r }; });
  await step('B03 filter Length > 50', async () => { await id('data-filter-button').click(); await id('data-filter-add-op').click(); await page.getByRole('option', { name: '>', exact: true }).click(); await id('data-filter-add-value').fill('50'); await key('Enter'); await key('Escape'); await wait(); await shot('B03-filter-distant-shot'); return k.text('data-status-filtered'); });
  await step('B04 correct it under the filter, undo', async () => { await id('data-cell-sh-23-11-length').dblclick(); await id('data-grid-cell-editor').fill('12'); await key('Enter'); await wait(600); await shot('B04-corrected-row-vanishes'); const e = await k.text('data-empty'); const v = (await k.line('Passage 23'))?.[10]; await key('Control+z'); await wait(500); const u = (await k.line('Passage 23'))?.[10]; await id('data-chips-clear-all').click(); await wait(300); return { screen: e, value: v, undone: u, activeAfterClear: await k.row() }; });
  await step('B05 sort by length, descending, with a station row active', async () => { await k.find('23:11'); await id('data-row-st-23-11').click(); await k.rclick('data-grid-header-length'); await page.getByText('Sort descending').click(); await wait(600); await shot('B05-sort-lands-on-blank-rows'); const st = await page.locator('[data-testid="data-workspace"] [role=grid]').evaluate((e) => Math.round(e.scrollTop)); const len = await page.locator('[data-testid^="data-cell-sh-"][data-testid$="-length"]').count(); return { scrollTopPx: st, shotRowsRendered: len }; });
  await step('B06 Ctrl+Home while sorted: is the longest shot visible', async () => { await key('Control+Home'); await wait(400); await shot('B06-top-row-under-header'); return { row: await k.row(), ...(await k.header()) }; });
  await step('B07 back to survey order; arrow up past the top edge', async () => { await id('data-sort-reset').click(); await wait(300); const g = page.locator('[data-testid="data-workspace"] [role=grid]'); await g.evaluate((e) => { e.scrollTop = 5000; }); await wait(200); await g.click({ position: { x: 400, y: 300 } }); for (let i = 0; i < 12; i++) await key('ArrowUp'); await wait(300); await shot('B07-arrow-up-hidden-row'); return k.header(); });
  await step('B08 Show on map from a closed pane, three rows', async () => { const out: unknown[] = []; for (const [l, i] of [[23, 11], [10, 5], [40, 3]] as const) { await k.find(`${l}:${i}`); await id(`data-row-st-${l}-${i}`).click(); await key('Alt+m'); await wait(1800); if (l === 23) await shot('B08-show-on-map-target-offscreen'); const a = await k.station(l, i); await id(`data-row-map-st-${l}-${i}`).click(); await wait(1500); const b = await k.station(l, i); if (l === 23) await shot('B08b-second-click-centres'); out.push({ row: `${l}:${i}`, first: [a.paneX, a.paneY, a.inView], second: [b.paneX, b.paneY, b.inView], pane: a.pane }); await id('data-map-pane-close').click(); await wait(300); } return out; });
  await step('B09 Survey and back', async () => { await k.find('40:7'); await id('data-row-st-40-7').click(); await key('Alt+s'); await wait(800); await shot('B09-survey-handoff'); const c = await k.text('back-to-data'); await id('back-to-data').click(); await wait(500); return { chip: c, row: await k.row(), ...(await k.header()) }; });
  await step('B10 link chip jumps to the partner', async () => { await k.find('Passage 02:0'); await id('data-chip-merge-st-1-20-2-0').click(); await wait(400); await shot('B10-link-chip'); return k.row(); });
  await step('B11 zero-length: filter = 0, cancel, delete', async () => { await id('data-filter-button').click(); await id('data-filter-add-value').fill('0'); await key('Enter'); await key('Escape'); await wait(300); const s = await k.text('data-status-filtered'); await id('data-row-sh-8-6').click(); await key('Delete'); await wait(400); await shot('B11-zero-length-delete'); const d = await k.text('delete-shot-choice-dialog'); await page.getByRole('button', { name: 'Cancel' }).click(); await wait(200); const n = (await k.line('Passage 08'))?.length; await id('data-row-sh-8-6').click(); await key('Delete'); await wait(300); await page.getByRole('button', { name: 'Shift Geometry' }).click(); await wait(500); const m = (await k.line('Passage 08'))?.length; await id('data-chips-clear-all').click(); await wait(200); return { filtered: s, dialog: d, afterCancel: n, afterDelete: m }; });
  await step('B12 replace all in comments', async () => { await id('data-find-input').fill('Flowstone'); await id('data-find-replace-toggle').click(); await id('data-replace-input').fill('Calcite'); await id('data-replace-all').click(); await wait(300); await shot('B12-replace-all-confirm'); await id('data-toolbar').getByRole('button', { name: 'Replace all' }).last().click(); await wait(900); const r = { toast: await k.toasts(), batches: await page.evaluate(() => ((window as any).__MOCK_EXECUTE_BATCH_CALLS__ ?? []).map((c: any) => c.length)) }; await id('data-find-clear').click(); await id('data-find-replace-toggle').click(); return r; });
  await step('B13 bulk paste with two bad values', async () => { await id('data-lines-button').click(); await wait(200); await shot('B13-lines-picker-no-sections'); await id('data-lines-search').fill('Passage 12'); await id('data-lines-only-12').click(); await key('Escape'); await id('data-rowtype-shots').click(); await wait(300); const before = (await k.line('Passage 12'))?.slice(0, 5); await id('data-cell-sh-12-1-length').click(); await k.paste('5\t10\t1\t2\n6\t20\t2\t3\n0\t30\t3\t3\n7\t40\t3\tabc\n8\t50\t4\t5'); await shot('B13b-paste-keeps-old-values'); const r = { before, after: (await k.line('Passage 12'))?.slice(0, 5), toast: await k.toasts() }; await id('data-cell-sh-12-6-left').click(); await id('data-cell-sh-12-10-left').click({ modifiers: ['Shift'] }); await key('Control+d'); await wait(400); await id('data-chips-clear-all').click(); await wait(200); return r; });
  await step('B14 paste 4 lengths from the second-last shot of a line', async () => { const tail = (await k.line('Passage 12'))?.slice(18), head = (await k.line('Passage 13'))?.slice(0, 2); await page.waitForTimeout(6000); await k.find('12:19'); await id('data-row-sh-12-19').scrollIntoViewIfNeeded(); await id('data-cell-sh-12-19-length').click(); await k.paste('1.1\n2.2\n3.3\n4.4'); await shot('B14-paste-overwrites-next-line'); return { before12: tail, before13: head, after12: (await k.line('Passage 12'))?.slice(18), after13: (await k.line('Passage 13'))?.slice(0, 2), toast: await k.toasts() }; });
  await step('B15 insert a shot through Edit Line', async () => { await k.toLine('line-row-12'); await k.rclick('line-row-12'); await page.getByText('Edit Line').click(); await wait(600); await id('edit-line-dialog').locator('[data-testid*="gutter-2"]').first().click({ button: 'right' }); await wait(250); await page.getByText('Insert shot after').click(); await wait(200); await id('shot-editor-cell-3-length').click(); for (const v of ['3.5', '33', '3']) { await page.keyboard.type(v); await key('Tab'); } await page.keyboard.type('3'); await key('Enter'); await wait(200); await shot('B15-edit-line-insert'); await id('edit-line-save').click(); await wait(900); const l = await k.line('Passage 12'); return { shots: l?.length, around: l?.slice(2, 5) }; });
  await step('B16 add a line; is it shown on return', async () => { await id('data-add-line').click(); await wait(300); await id('line-name-input').fill('New lead'); await app.selectDropdownOption(page, 'import-line-section-select', '9'); await id('new-line-cell-0-length').click(); await k.paste('10\t0\t3\t4\n11\t10\t4\t5'); await id('import-line-create').click(); await wait(600); await page.mouse.click(700, 300); await wait(900); const m = await k.mode(); await id('mode-data').click(); await wait(600); await shot('B16-return-after-add-line'); return { modeAfterPlacing: m, activeRow: await k.row(), newLineOnScreen: await id('data-line-header-51').isVisible() }; });
  await step('B17 merge the new line with a station far away', async () => { await k.find('51:0'); await id('data-row-map-st-51-0').click(); await wait(1500); await id('data-row-map-st-51-0').click(); await wait(1500); let s = await k.station(51, 0); await page.mouse.click(s.x, s.y, { button: 'right' }); await wait(300); await page.getByText('Merge With...').click(); await wait(200); await k.find('12:21'); await wait(1200); s = await k.station(12, 21); const v = s.inView; await page.mouse.click(s.x, s.y); await wait(800); await shot('B17-merge-with-grid-search'); await id('merge-confirm').click(); await wait(900); await id('tool-select').click(); return { gridSearchKeptMergeToolAndPanned: v, chips: await page.locator('[data-testid^="data-chip-merge-st-12-21"]').allInnerTexts() }; });
  await key('Escape'); await step('B18 edit the shared station from the new line', async () => { await k.find('51:0'); await id('data-cell-st-51-0-comment').click(); await page.keyboard.type('Tee at lead'); await key('Enter'); await wait(500); const d = await k.text('shown-identity-edit-dialog'); await shot('B18-shared-edit'); await key('Enter'); await wait(500); return { dialog: d, matches: await k.find('Tee at lead') }; });
  await step('B19 detach it again', async () => { await k.find('51:0'); await id('data-row-map-st-51-0').click(); await wait(1500); const s = await k.station(51, 0); await page.mouse.click(s.x, s.y, { button: 'right' }); await wait(300); await page.getByText('Detach Line from Station...').click(); await wait(500); await id('unmerge-stations-confirm').click(); await wait(700); const n = await page.locator('[data-testid^="data-chip-merge-st-12-21"]').count(); await id('data-map-pane-close').click(); return { chipsLeft: n }; });
  await step('B20 move three lines to another section, undo', async () => { await k.toLine('line-row-1'); const l = id('line-row-1'); await l.click(); await id('line-row-3').click({ modifiers: ['Shift'] }); await wait(200); const range = await page.evaluate(() => (window as any).__E2E_TEST__.uiStore.getState().multiSelection.length); await id('line-row-2').click({ modifiers: ['Shift'] }); await k.rclick('line-row-3'); await page.getByText('Move 3 Lines to Section').hover(); await wait(400); await shot('B20-bulk-move-section'); await id('context-menu-submenu').getByText('Leads', { exact: true }).click(); await wait(500); const m = await k.sections(); await key('Control+z'); await wait(500); return { linesSelectedByShiftClick1to3: range, moved: m, undone: await k.sections() }; });
  await step('B21 rename and delete a section, undo', async () => { await k.toLine('section-header-0'); await k.rclick('section-header-0'); await page.getByText('Rename').click(); await wait(300); await id('section-rename-input-0').fill('Entrance zone'); await key('Enter'); await wait(300); const r = await k.sections(); await k.rclick('section-header-0'); await page.getByText('Delete Section').click(); await wait(500); const d = await k.sections(); await key('Control+z'); await wait(500); return { renamed: r, deleted: d, undone: await k.sections() }; });
  await step('B22 delete a line: cancel, confirm', async () => { const go = async () => { await k.toLine('line-row-5'); await k.rclick('line-row-5'); await page.getByText('Delete Line').click(); await wait(400); }; await go(); const d = (await page.locator('[role=dialog],[role=alertdialog]').first().innerText()).replace(/\s+/g, ' '); await page.getByRole('button', { name: 'Cancel' }).click(); await wait(200); const a = (await k.counts()).lines; await go(); await page.getByRole('button', { name: /^Delete/ }).last().click(); await wait(600); return { dialog: d, afterCancel: a, afterDelete: (await k.counts()).lines }; });
  await step('B23 collapse all lines', async () => { await id('data-view-button').click(); await id('data-view-collapse-all').click(); await key('Escape'); await wait(400); await shot('B23-collapsed-outline'); await id('data-view-button').click(); await id('data-view-expand-all').click(); await key('Escape'); return undefined; });
  await step('B23b sidebar position after an edit elsewhere', async () => {
    await k.find('40:3'); await id('data-row-map-st-40-3').click(); await wait(1500); await id('data-map-pane-close').click(); await wait(300);
    const top = () => id('sections-list').evaluate((e) => Math.round(e.scrollTop));
    await page.mouse.move(100, 108); await wait(400); await id('sections-list').evaluate((e) => { e.scrollTop = 600; }); await wait(300); const before = await top();
    await key('Escape'); await id('data-cell-sh-40-3-length').click(); await page.keyboard.type('9'); await key('Enter'); await wait(400); await page.mouse.move(100, 108); await wait(500);
    return { scrollTopBefore: before, scrollTopAfterEdit: await top() };
  });
  await step('B24 1024x768, table and split view', async () => { await page.setViewportSize({ width: 1024, height: 768 }); await wait(600); await k.find('23:11'); await shot('B24-1024x768-table'); await id('data-map-toggle').click(); await wait(1500); await shot('B24b-1024x768-split'); return page.evaluate(() => ({ grid: Math.round(document.querySelector('[data-testid=data-workspace]')!.getBoundingClientRect().width), map: Math.round(document.querySelector('[data-testid=map-canvas]')!.getBoundingClientRect().width), addLineInside: document.querySelector('[data-testid=data-add-line]')!.getBoundingClientRect().right <= innerWidth })); });
  rec('B end', await k.counts());
});
