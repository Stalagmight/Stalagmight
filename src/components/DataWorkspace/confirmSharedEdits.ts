import { useUIStore } from '../../store/uiStore';
import { editNeedsOwnerPrompt } from '../Dialogs/ShownIdentityPrompt';
import type { StationGridEdit } from '../SingleSystemView/stationGridEdits';
import type { DataEditPlan, DataModelCtx } from './types';
import { stationGlobalIndex } from './model/rows';

// Keep mixed shot/station pastes and replacements atomic. The owner dialog
// only authorizes the plan. The caller still sends the original batch once.
export function confirmSharedEdits(plan: DataEditPlan, ctx: DataModelCtx): Promise<boolean> | null {
  const edits: StationGridEdit[] = [];
  for (const command of plan.commands) {
    if (command.type !== 'set_station_name' && command.type !== 'set_station_comment') continue;
    const ref = command.station_ref;
    const g = stationGlobalIndex(ctx.data).get(ref.line_id)?.get(ref.station_index);
    if (g === undefined || !editNeedsOwnerPrompt(ctx.data.stationShown?.get(g))) continue;
    edits.push({
      stationRef: ref,
      ask: true,
      ...(command.type === 'set_station_name'
        ? { kind: 'name', value: command.name }
        : { kind: 'comment', value: command.comment }),
    });
  }
  const first = edits[0];
  if (!first) return null;
  return new Promise((resolve) => {
    const dialog = 'shown-identity-edit';
    const unsubscribe = useUIStore.subscribe((state) => {
      if (state.activeDialog === dialog) return;
      unsubscribe();
      // The dialog closes immediately before calling onProceed. Escape,
      // dismissal or another dialog instead cancel the whole plan.
      queueMicrotask(() => resolve(false));
    });
    useUIStore.getState().openDialog(dialog, {
      ...(plan.commands.length === 1 ? { ...first, confirmDiscard: true } : { edits }),
      onProceed: () => resolve(true),
    });
  });
}
