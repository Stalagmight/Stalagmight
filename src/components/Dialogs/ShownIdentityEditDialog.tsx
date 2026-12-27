import { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { trackDialogComplete } from '../../utils/telemetry';
import type { StationRef } from '../../types/project';
import type { StationGridEdit } from '../SingleSystemView/stationGridEdits';
import { DialogWrapper } from './DialogWrapper';
import { ShownIdentityBatchPrompt, ShownIdentityPrompt } from './ShownIdentityPrompt';

const DIALOG_ID = 'shown-identity-edit';

/**
 * The "whose station is this?" prompt as a dialog of its own (RS 5.4), by
 * `dialogData`:
 *
 * - `stationRef`, `kind`, `value`: a Name or Comment edit through a foreign
 *   slot or a loop end, which changes the shown station on every line.
 * - `edits`: a paste, fill or range clear over such cells (review finding
 *   ui-2). One prompt lists every station it changes on other lines.
 *
 * With `onProceed`, going on closes the prompt and runs that: a table's edits
 * (`askShownIdentity`) and Move Comment's pick-up or drop wait for it. Without,
 * the prompt sends the edit itself (the map's Comment tool, ui-3). Cancel drops
 * the edits.
 */
export default function ShownIdentityEditDialog() {
  const { t } = useTranslation();
  const { closeDialog, dialogData } = useUIStore(
    useShallow((s) => ({ closeDialog: s.closeDialog, dialogData: s.dialogData })),
  );
  const { setStationName, updateStationComment } = useProjectStore(
    useShallow((s) => ({
      setStationName: s.setStationName,
      updateStationComment: s.updateStationComment,
    })),
  );
  const stationRef = dialogData.stationRef as StationRef | undefined;
  const kind = dialogData.kind === 'comment' ? 'comment' : 'name';
  const value = dialogData.value as string | null | undefined;
  const edits = Array.isArray(dialogData.edits) ? (dialogData.edits as StationGridEdit[]) : null;
  const onProceed = typeof dialogData.onProceed === 'function'
    ? (dialogData.onProceed as () => Promise<void> | void)
    : null;
  const [busy, setBusy] = useState(false);

  if (!stationRef && !edits) return null;

  const proceed = async () => {
    if (isEditingBlockedNow()) {
      closeDialog();
      return;
    }
    if (onProceed) {
      // The action may open a dialog of its own (Move Comment's swap), so
      // this one goes first.
      trackDialogComplete(DIALOG_ID);
      closeDialog();
      await onProceed();
      return;
    }
    setBusy(true);
    try {
      if (stationRef && kind === 'name') {
        if (typeof value === 'string' && value !== '') await setStationName(stationRef, value);
      } else if (stationRef) {
        await updateStationComment(stationRef, value ?? null);
      }
    } finally {
      setBusy(false);
    }
    if (useUIStore.getState().activeDialog === DIALOG_ID) {
      trackDialogComplete(DIALOG_ID);
      closeDialog();
    }
  };

  const title = edits
    ? 'dialogs.shownIdentity.titleBatch'
    : kind === 'name'
      ? 'dialogs.shownIdentity.titleName'
      : 'dialogs.shownIdentity.titleComment';

  return (
    <DialogWrapper title={t(title)} onClose={closeDialog} size="md" data-testid="shown-identity-edit-dialog">
      {edits ? (
        <ShownIdentityBatchPrompt edits={edits} onProceed={() => void proceed()} onCancel={closeDialog} busy={busy} />
      ) : (
        stationRef && (
          <ShownIdentityPrompt
            stationRef={stationRef}
            edit={kind}
            confirmDiscard={dialogData.confirmDiscard === true}
            newName={kind === 'name' && typeof value === 'string' ? value : undefined}
            onProceed={() => void proceed()}
            onCancel={closeDialog}
            busy={busy}
          />
        )
      )}
    </DialogWrapper>
  );
}
