import { test, expect, Page } from './fixtures/coverage';
import {
  setupMockedPage,
  createProject,
  seedProjectWithLines,
  waitForMapReady,
  waitForActiveTool,
  waitForDrawnShots,
  getStationScreenPositions,
  readCanvasPixel,
  type PixelRgba,
  type LineSeed,
} from './helpers/app';
import { commentColorForKey } from '../src/components/Map/surveyLayer/displayColor';
import { LABEL_KIND } from '../src/components/Map/surveyLayer/customRender/labelShaders';

/**
 * E2E regression: moving a junction station comment must emit ONE comment label
 * at the junction, hide it for every member slot during pickup (with Station
 * Names on or off, pickup from either line, cancellation, placement, and final
 * label + dot colour).
 */

interface LabelSnapEntry {
  kind: number;
  text: string;
  revealZoom: number;
  kindVisible: boolean;
  commentHidden?: boolean;
  color?: readonly [number, number, number, number];
}

const lineSeeds: LineSeed[] = [
  {
    name: 'Main Line',
    direction: 'in',
    shots: [
      { azimuth_in: 90, azimuth_out: 90, length: 6, depth_in: -5, depth_out: -5 },
      { azimuth_in: 90, azimuth_out: 90, length: 6, depth_in: -5, depth_out: -5 },
      { azimuth_in: 90, azimuth_out: 90, length: 6, depth_in: -5, depth_out: -5 },
      { azimuth_in: 90, azimuth_out: 90, length: 6, depth_in: -5, depth_out: -5 },
    ],
  },
  {
    name: 'Side Passage',
    direction: 'in',
    shots: [
      { azimuth_in: 0, azimuth_out: 0, length: 9, depth_in: -5, depth_out: -5 },
    ],
  },
];

function hexRgba(hex: string): PixelRgba {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff, 255];
}

function isColor(px: PixelRgba, hex: string, tolerance = 10): boolean {
  const [r, g, b] = hexRgba(hex);
  return (
    Math.abs(px[0] - r) <= tolerance &&
    Math.abs(px[1] - g) <= tolerance &&
    Math.abs(px[2] - b) <= tolerance
  );
}

async function getLabelSnapshot(page: Page): Promise<LabelSnapEntry[]> {
  return page.evaluate(() => {
    const fn = (window as unknown as { __stalagmight_labels__?: () => LabelSnapEntry[] })
      .__stalagmight_labels__;
    return fn ? fn() : [];
  });
}

async function setActiveTool(page: Page, tool: string): Promise<void> {
  await page.evaluate((t) => {
    const e2e = (window as unknown as {
      __E2E_TEST__?: { uiStore: { getState: () => { setActiveTool: (tool: string) => void } } };
    }).__E2E_TEST__;
    e2e?.uiStore.getState().setActiveTool(t);
  }, tool);
}

async function setStationLabelDisplay(
  page: Page,
  opts: { showStationLabels?: boolean; showStationNames?: boolean; showStationComments?: boolean },
): Promise<void> {
  await page.evaluate((next) => {
    const e2e = (window as unknown as {
      __E2E_TEST__?: {
        uiStore: {
          setState: (patch: Record<string, unknown>) => void;
        };
      };
    }).__E2E_TEST__;
    e2e?.uiStore.setState(next);
  }, opts);
}

async function setMoveCommentSource(
  page: Page,
  source: {
    type: 'station';
    stationRef: { line_id: number; station_index: number };
    comment: string;
    screenPos: { x: number; y: number };
  } | null,
): Promise<void> {
  await page.evaluate((src) => {
    const e2e = (window as unknown as {
      __E2E_TEST__?: {
        uiStore: {
          getState: () => {
            setMoveCommentSource: (s: unknown) => void;
            clearMoveCommentSource: () => void;
          };
        };
      };
    }).__E2E_TEST__;
    if (src) e2e?.uiStore.getState().setMoveCommentSource(src);
    else e2e?.uiStore.getState().clearMoveCommentSource();
  }, source);
}

async function clickCanvasAt(page: Page, x: number, y: number): Promise<void> {
  const box = await page.locator('canvas.maplibregl-canvas').boundingBox();
  if (!box) throw new Error('Map canvas boundingBox unavailable');
  await page.mouse.click(box.x + x, box.y + y);
}

async function zoomToLabels(page: Page): Promise<void> {
  await page.evaluate(() => {
    const map = (window as unknown as {
      __stalagmight_map__?: { setZoom: (z: number) => void; triggerRepaint: () => void };
    }).__stalagmight_map__;
    map?.setZoom(18);
    map?.triggerRepaint();
  });
  await expect
    .poll(async () => {
      const labels = await getLabelSnapshot(page);
      return labels.filter((l) => l.kind === LABEL_KIND.STATION_COMMENT).length;
    }, { timeout: 10000 })
    .toBeGreaterThan(0);
}

test.describe('Junction station comment deduplication and Move Comment', () => {
  let mainId = 0;
  let sideId = 0;

  test.beforeEach(async ({ page }) => {
    await setupMockedPage(page);
    await createProject(page, 'Junction U3 Project');
    await seedProjectWithLines(page, lineSeeds);
    await waitForMapReady(page);
    await waitForDrawnShots(page, 5);

    const ids = await page.evaluate(async () => {
      const e2e = (window as unknown as {
        __E2E_TEST__?: {
          projectStore: {
            getState: () => {
              project: { lines: Array<{ id: number; name: string | null }> } | null;
              mergeStations: (
                a: { line_id: number; station_index: number },
                b: { line_id: number; station_index: number },
              ) => Promise<unknown>;
              updateStationComment: (
                ref: { line_id: number; station_index: number },
                comment: string | null,
              ) => Promise<unknown>;
            };
          };
        };
      }).__E2E_TEST__!;
      const lines = e2e.projectStore.getState().project?.lines ?? [];
      const main = lines.find((l) => l.name === 'Main Line')!.id;
      const side = lines.find((l) => l.name === 'Side Passage')!.id;
      // Merge Main Line station 2 with Side Passage station 0 -> junction!
      await e2e.projectStore
        .getState()
        .mergeStations({ line_id: main, station_index: 2 }, { line_id: side, station_index: 0 });
      await e2e.projectStore
        .getState()
        .updateStationComment({ line_id: main, station_index: 2 }, 'Tie-off note');
      return { main, side };
    });
    mainId = ids.main;
    sideId = ids.side;

    await setStationLabelDisplay(page, { showStationComments: true });
    await zoomToLabels(page);
  });

  test('emits one comment at a junction, hides on pickup from either line, supports names on/off, cancel, placement, and consistent tint colour', async ({
    page,
  }) => {
    // 1. Station IDs on (and then Station Names on, then labels off): ALWAYS exactly ONE comment.
    const countComments = async () =>
      (await getLabelSnapshot(page)).filter(
        (l) => l.kind === LABEL_KIND.STATION_COMMENT && l.text === 'Tie-off note',
      );

    for (const mode of [
      { showStationLabels: true, showStationNames: false },
      { showStationLabels: false, showStationNames: true },
      { showStationLabels: false, showStationNames: false },
    ]) {
      await setStationLabelDisplay(page, { ...mode, showStationComments: true });
      await expect.poll(async () => (await countComments()).length).toBe(1);
    }

    // 2. Activate Move Comment: dot colour AND comment label colour both match canonical Main:2 tint.
    await setActiveTool(page, 'move_comment');
    await waitForActiveTool(page, 'move_comment');
    const canonicalHex = commentColorForKey(`${mainId}:st2`);
    const sideSlotHex = commentColorForKey(`${sideId}:st0`);
    expect(canonicalHex).not.toBe(sideSlotHex);
    const canonicalRgba = hexRgba(canonicalHex);

    await expect
      .poll(async () => {
        const comments = await countComments();
        return comments.length === 1 && comments[0]!.color?.join(',') === canonicalRgba.join(',');
      })
      .toBe(true);

    // Check BOTH slots' painted discs match the canonical tint colour (`1:st2`,
    // NOT Side Passage's `2:st0`), matching the single emitted comment label.
    await expect
      .poll(async () => {
        const stations = await getStationScreenPositions(page);
        const mainJ = stations.find((s) => s.lineId === mainId && s.stationIndex === 2);
        const sideJ = stations.find((s) => s.lineId === sideId && s.stationIndex === 0);
        if (!mainJ || !sideJ) return false;
        const pxMain = await readCanvasPixel(page, mainJ.x, mainJ.y);
        const pxSide = await readCanvasPixel(page, sideJ.x, sideJ.y);
        return isColor(pxMain, canonicalHex) && isColor(pxSide, canonicalHex);
      })
      .toBe(true);

    // 3. Pickup from Main Line (representative): 0 visible at junction (1 emitted, commentHidden=true), 1 cursor tag.
    const stations = await getStationScreenPositions(page);
    const jPos = stations.find((s) => s.lineId === mainId && s.stationIndex === 2)!;
    await clickCanvasAt(page, jPos.x, jPos.y);
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeVisible();
    await expect(page.getByTestId('move-comment-cursor-tag')).toContainText('Tie-off note');
    await expect
      .poll(async () => {
        const comments = await countComments();
        return comments.length === 1 && comments[0]!.commentHidden === true;
      })
      .toBe(true);

    // 4. Clicking the same junction again cancels pickup cleanly (no SwapCommentsDialog),
    // and the selected interact-overlay dot preserves the canonical tint colour.
    await clickCanvasAt(page, jPos.x, jPos.y);
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeHidden();
    await expect(page.getByTestId('swap-comments-dialog')).toHaveCount(0);
    await expect
      .poll(async () => {
        const comments = await countComments();
        return comments.length === 1 && comments[0]!.commentHidden === false;
      })
      .toBe(true);
    await expect
      .poll(async () => {
        const px = await readCanvasPixel(page, jPos.x, jPos.y);
        return isColor(px, canonicalHex);
      })
      .toBe(true);

    // 5. Pickup from the NON-representative slot (Side Passage station 0) with Station Names ON:
    // STILL hides the single junction comment!
    await setStationLabelDisplay(page, {
      showStationLabels: false,
      showStationNames: true,
      showStationComments: true,
    });
    await setMoveCommentSource(page, {
      type: 'station',
      stationRef: { line_id: sideId, station_index: 0 },
      comment: 'Tie-off note',
      screenPos: { x: jPos.x, y: jPos.y },
    });
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeVisible();
    await expect
      .poll(async () => {
        const comments = await countComments();
        return comments.length === 1 && comments[0]!.commentHidden === true;
      })
      .toBe(true);

    // 6. Cancel via Escape -> comment reappears at junction with canonical colour.
    await page.keyboard.press('Escape');
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeHidden();
    await expect
      .poll(async () => {
        const comments = await countComments();
        return (
          comments.length === 1 &&
          comments[0]!.commentHidden === false &&
          comments[0]!.color?.join(',') === canonicalRgba.join(',')
        );
      })
      .toBe(true);

    // 7. Pick up again and place onto Main Line station 4 -> moves to Main:4 with Main:4's tint colour!
    await clickCanvasAt(page, jPos.x, jPos.y);
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeVisible();
    const targetPos = (await getStationScreenPositions(page)).find(
      (s) => s.lineId === mainId && s.stationIndex === 4,
    )!;
    await clickCanvasAt(page, targetPos.x, targetPos.y);
    await expect(page.getByTestId('move-comment-cursor-tag')).toBeHidden();

    const targetRgba = hexRgba(commentColorForKey(`${mainId}:st4`));
    await expect
      .poll(async () => {
        const comments = await countComments();
        return (
          comments.length === 1 &&
          comments[0]!.commentHidden === false &&
          comments[0]!.color?.join(',') === targetRgba.join(',')
        );
      })
      .toBe(true);

    // 8. Exit Move Comment tool -> final label colour returns to flat theme label colour (no longer tinted).
    await setActiveTool(page, 'select');
    await waitForActiveTool(page, 'select');
    await expect
      .poll(async () => {
        const comments = await countComments();
        return (
          comments.length === 1 &&
          comments[0]!.commentHidden === false &&
          comments[0]!.color?.join(',') !== targetRgba.join(',')
        );
      })
      .toBe(true);
  });
});
