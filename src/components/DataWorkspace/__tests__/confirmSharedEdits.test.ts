import { describe, expect, it } from 'vitest';
import { useUIStore } from '../../../store/uiStore';
import { confirmSharedEdits } from '../confirmSharedEdits';
import { buildEditCommands } from '../model/edits';
import { buildDataRows } from '../model/rows';
import { makeCtx } from './dataFixtures';

function sharedPlan() {
  const ctx = makeCtx();
  const rows = buildDataRows(ctx.data, { showLineHeaders: true });
  const row = rows.find((r) => r.key === 'st:2:0');
  if (row?.kind !== 'station') throw new Error('Missing branch');
  ctx.data.stationShown.set(row.g, { id: 2, home_line: 1, foreign: true, loop_end: false });
  const plan = buildEditCommands([
    { row, colKey: 'name', value: 'N7' },
    { row, colKey: 'comment', value: 'Side marker' },
  ], ctx);
  return { ctx, plan };
}

describe('shared station edits', () => {
  it('lets a foreign row edit both fields and confirms the complete batch once', async () => {
    const { ctx, plan } = sharedPlan();
    expect(plan.skipped).toEqual([]);
    expect(plan.commands).toHaveLength(2);
    const answer = confirmSharedEdits(plan, ctx);
    const ui = useUIStore.getState();
    expect(ui.activeDialog).toBe('shown-identity-edit');
    expect(ui.dialogData.edits).toHaveLength(2);
    ui.closeDialog();
    (ui.dialogData.onProceed as () => void)();
    await expect(answer).resolves.toBe(true);
  });

  it('cancels a single change on dismissal and leaves native edits unprompted', async () => {
    const { ctx, plan } = sharedPlan();
    plan.commands.pop();
    const answer = confirmSharedEdits(plan, ctx);
    expect(useUIStore.getState().dialogData.stationRef).toEqual({ line_id: 2, station_index: 0 });
    useUIStore.getState().closeDialog();
    await expect(answer).resolves.toBe(false);
    ctx.data.stationShown.clear();
    expect(confirmSharedEdits(plan, ctx)).toBeNull();
  });
});
