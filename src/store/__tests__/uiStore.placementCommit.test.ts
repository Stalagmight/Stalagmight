/**
 * A placement lasts until its `onComplete` has settled, not until the click.
 * `placementMode` is what every gate reads, and between the click and the end of
 * the import the project holds a line its flow has not accounted for yet.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../utils/ipc', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../utils/ipc')>()),
  invokeIpc: vi.fn(async () => null),
}));

import { isDmpImportUnderWay, isMapReadOnly, isScreenBusy, useUIStore } from '../uiStore';
import { applySpeleoTreeReplacement } from '../../utils/speleoTreeReplacement';
import { TOAST_KEYS } from '../../utils/toastKeys';

const ui = () => useUIStore.getState();
const line = {} as never;
const at = { x: 3, y: 4, z: 0 };

function deferred() {
  let settle!: () => void;
  let fail!: (e: Error) => void;
  const promise = new Promise<void>((resolve, reject) => { settle = resolve; fail = reject; });
  return { promise, settle, fail };
}

/** Start a placement, move to `at`, and drop the line. */
function drop(onComplete?: () => void | Promise<void>, onCancel?: () => void) {
  ui().startPlacementMode(line, 0, onComplete, onCancel);
  ui().updatePlacementCursor(at);
  return ui().confirmPlacement();
}

beforeEach(() => {
  useUIStore.setState({
    activeDialog: null, dialogData: {}, placementMode: null, toasts: [],
    appMode: 'survey', geometryMode: 'measured',
  });
});

describe('confirmPlacement', () => {
  it('keeps the screen busy until the line is in the project', async () => {
    const adding = deferred();
    const done = drop(() => adding.promise);
    expect(ui().placementMode?.committing).toBe(true);
    expect(isScreenBusy(ui())).toBe(true);
    adding.settle();
    await done;
    expect(ui().placementMode).toBeNull();
  });

  it('hands the drop over once, however often it is confirmed', async () => {
    const adding = deferred();
    const onComplete = vi.fn(() => adding.promise);
    const done = drop(onComplete);
    ui().updatePlacementCursor({ x: 90, y: 90, z: 0 });
    ui().updatePlacementSnap({ line_id: 1, station_index: 0 });
    await ui().confirmPlacement();
    adding.settle();
    await done;
    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith({ position: at, snappedToStation: null });
  });

  it('cannot be cancelled once dropped', async () => {
    const adding = deferred();
    const done = drop(() => adding.promise);
    ui().cancelPlacementMode();
    expect(ui().placementMode).not.toBeNull();
    adding.settle();
    await done;
  });

  it('leaves the next segment placing when the callback started one', async () => {
    await drop(async () => {
      await Promise.resolve();
      ui().startPlacementMode(line, 7);
    });
    expect(ui().placementMode).toMatchObject({ alignStationIndex: 7 });
    expect(ui().placementMode?.committing).toBeUndefined();
  });

  it('ends when the callback throws, so nothing stays locked', async () => {
    await expect(drop(() => Promise.reject(new Error('ipc gone')))).rejects.toThrow('ipc gone');
    expect(ui().placementMode).toBeNull();
  });

  it('stays armed when there is no position to drop at', async () => {
    const onComplete = vi.fn();
    ui().startPlacementMode(line, 0, onComplete);
    await ui().confirmPlacement();
    expect(onComplete).not.toHaveBeenCalled();
    expect(ui().placementMode).not.toBeNull();
  });
});

describe('what a placement settles on the way in and out', () => {
  it('shows the measured survey, which is what a drop is stored in', () => {
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    ui().startPlacementMode(line, 0);
    expect(ui().geometryMode).toBe('measured');
    expect(isMapReadOnly(ui())).toBe(false);
  });

  it('ends, and says so, when the survey under it is replaced', async () => {
    ui().startPlacementMode(line, 0);
    await applySpeleoTreeReplacement(undefined, true);
    expect(ui().placementMode).toBeNull();
    expect(ui().toasts.map((t) => t.key)).toContain(TOAST_KEYS.SPELEODB_WORK_DROPPED);
  });

  it('says nothing about a replaced survey with no placement on it', async () => {
    await applySpeleoTreeReplacement(undefined, true);
    expect(ui().toasts.map((t) => t.key)).not.toContain(TOAST_KEYS.SPELEODB_WORK_DROPPED);
  });
});

describe('isDmpImportUnderWay', () => {
  it('covers the wizard, its map placements and the prompt that returns to it', () => {
    expect(isDmpImportUnderWay(ui())).toBe(false);
    ui().openDialog('dmp-import-new', {});
    expect(isDmpImportUnderWay(ui())).toBe(true);
    ui().startPlacementMode(line, 0, undefined, undefined, undefined, 'dmp-import');
    ui().closeDialog();
    expect(isDmpImportUnderWay(ui())).toBe(true);
    ui().cancelPlacementMode();
    expect(isDmpImportUnderWay(ui())).toBe(false);
    ui().openDialog('speleodb-divergence', { returnTo: { dialog: 'dmp-import-new' } });
    expect(isDmpImportUnderWay(ui())).toBe(true);
  });

  it('is not another dialog, nor the placement of a typed-in line', () => {
    ui().openDialog('dmp-selection', { dmpFile: {} });
    expect(isDmpImportUnderWay(ui())).toBe(false);
    ui().closeDialog();
    ui().startPlacementMode(line, 0);
    expect(isDmpImportUnderWay(ui())).toBe(false);
  });
});
