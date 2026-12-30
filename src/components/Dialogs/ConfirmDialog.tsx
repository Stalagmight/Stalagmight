import { useEffect, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { findLineById } from '../../utils/findStation';
import { invokeIpc, getErrorMessage } from '../../utils/ipc';
import { trackDialogComplete } from '../../utils/telemetry';
import { Button } from '../common/Button';
import { DialogWrapper } from './DialogWrapper';
import type { LineRelationships } from '../../types/commands';
import { lineDisplayName } from '../../utils/stationIdentity';
import { formatFixed } from '../../i18n/format';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useProse } from '../../hooks/useProse';
import { Prose } from '../common/Prose';
import { proseValue } from '../../utils/prose';

/** `"Upstream Side" and its 2 shots (13.0 m)`: the line a delete removes, by
 *  name, with what goes with it (demo finding I-9: the dialog said "this
 *  line"). Only the name when the line has no shots. `name` is the quoted
 *  name as the sentence shows it: a prose token of the line pill (RS-PROSE),
 *  or by default the plain quoted name. */
export function describeLineForDelete(
  line: { name: string | null; shots: ReadonlyArray<{ length: number }> },
  lengthDecimals: number,
  name = `"${lineDisplayName(line.name)}"`,
): string {
  const count = line.shots.length;
  if (count === 0) return name;
  const length = line.shots.reduce((sum, shot) => sum + shot.length, 0);
  const shots = count === 1 ? '1 shot' : `${count} shots`;
  return `${name} and its ${shots} (${formatFixed(length, undefined, lengthDecimals)} m)`;
}

export default function ConfirmDialog() {
  const { closeDialog, dialogData, clearSelection } = useUIStore(
    useShallow((s) => ({
      closeDialog: s.closeDialog,
      dialogData: s.dialogData,
      clearSelection: s.clearSelection,
    })),
  );
  const { deleteLine, deleteLastShotAndLine } = useProjectStore(
    useShallow((s) => ({
      deleteLine: s.deleteLine,
      deleteLastShotAndLine: s.deleteLastShotAndLine,
    })),
  );
  const precision = useDecimalPrecision();
  // The line the default message names, as a line pill (RS-PROSE).
  const prose = useProse();

  const type = dialogData.type as 'station' | 'line' | 'last-shot' | undefined;
  // A caller may pass null for "no message of mine": the default then.
  const message = dialogData.message as string | null | undefined;
  const lineId = dialogData.lineId as number | undefined;
  const line = useProjectStore((s) => findLineById(s.project?.lines, lineId));
  const shotId = dialogData.shotId as number | undefined;

  const [relationships, setRelationships] = useState<LineRelationships | null>(null);
  const [deleteError, setDeleteError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const removesLine = type === 'last-shot' || type === 'line';

  // Fetch relationships when dialog opens for any deletion that removes a line
  useEffect(() => {
    if (removesLine && lineId !== undefined) {
      invokeIpc<LineRelationships>('get_line_relationships', { lineId }, { purpose: 'fetch line relationships for deletion' })
        .then(setRelationships)
        .catch(() => setRelationships(null));
    } else {
      setRelationships(null);
    }
  }, [removesLine, lineId]);

  // Run the delete for the current dialog type. Returns true if it completed and
  // the dialog should close; false if the backend REFUSED (a read-only or
  // SpeleoDB-locked project) -- in which case the error is surfaced via
  // setDeleteError and the dialog stays open, so a refusal is never silently
  // closed as a success. Thrown transport errors are handled
  // by the caller.
  const runDelete = async (): Promise<boolean> => {
    if (type === 'last-shot' && lineId !== undefined && shotId !== undefined) {
      // Last remaining shot: delete shot + entire line
      const result = await deleteLastShotAndLine(lineId, shotId);
      if (!result.success) {
        setDeleteError(result.error ?? 'Failed to delete shot');
        return false;
      }
      clearSelection();
      return true;
    }
    if (type === 'line' && lineId !== undefined) {
      const result = await deleteLine(lineId);
      if (!result.success) {
        setDeleteError(result.error ?? 'Failed to delete line');
        return false;
      }
      clearSelection();
      return true;
    }
    // type === 'station': deleting a station is not directly supported; the user
    // deletes the connected shots instead (see the note rendered for this type).
    return true;
  };

  const handleConfirm = async () => {
    if (isSubmitting) return; // guard against a double-click firing a second delete
    setIsSubmitting(true);
    setDeleteError(null);
    let shouldClose = false;
    try {
      shouldClose = await runDelete();
    } catch (e) {
      // A genuine IPC/transport failure rejects (distinct from a returned
      // {success:false}); surface it too rather than leaving the click dead.
      setDeleteError(getErrorMessage(e, 'Delete failed'));
    }
    if (!shouldClose) {
      setIsSubmitting(false);
      return;
    }
    // The delete IPC is async; if the user dismissed this dialog while it was in
    // flight, activeDialog has already moved on. closeDialog() is global UI state,
    // so calling it now would close whatever dialog is open instead -- only
    // finalize if this confirm dialog is still the active one.
    if (useUIStore.getState().activeDialog === 'confirm-delete') {
      trackDialogComplete('confirm-delete');
      closeDialog();
    }
  };

  const getTitle = () => {
    switch (type) {
      case 'station':
        return 'Delete Station';
      case 'last-shot':
        return 'Delete Shot & Line';
      case 'line':
        return 'Delete Line';
      default:
        return 'Confirm';
    }
  };

  const shot = lineId !== undefined && shotId !== undefined ? prose.shot(lineId, shotId) : null;
  const getDefaultMessage = () => {
    switch (type) {
      case 'station':
        return 'Deleting a station will delete all connected shots. Are you sure?';
      case 'last-shot':
        return line
          ? `${shot ? `Shot ${shot}` : 'This shot'} is the only shot of its line. Deleting it will remove the entire line ${prose.line(line.id, true)}.`
          : 'Deleting the last shot will remove the entire line. Continue?';
      case 'line':
        return line
          ? `Delete the line ${describeLineForDelete(line, precision.length, prose.line(line.id, true))}?`
          : 'Are you sure you want to delete this line and all its shots?';
      default:
        return 'Are you sure?';
    }
  };

  const hasRelationships =
    relationships !== null &&
    (relationships.merges.length > 0 ||
      relationships.closures.length > 0 ||
      relationships.has_line_offset ||
      relationships.station_offset_count > 0 ||
      relationships.zero_datum_count > 0);

  return (
    <DialogWrapper title={getTitle()} onClose={closeDialog} size="md" data-testid="confirm-dialog">
      <div className="space-y-4">
        <p className="text-text-secondary" data-testid="confirm-dialog-message">
          {/* A caller's message is raw text: no marker in it may become a pill (RS-PROSE fix 1). */}
          <Prose text={typeof message === 'string' ? proseValue(message) : getDefaultMessage()} />
        </p>

        {type === 'station' && (
          <div className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm">
            Note: To delete a station, delete the shots connected to it instead.
          </div>
        )}

        {removesLine && hasRelationships && (
          <div className="p-3 bg-warning-10 border border-warning-20 rounded text-sm space-y-1">
            <p className="font-medium text-warning-text">The following relationships will also be removed:</p>
            {/* What deleting the line takes with it on the station graph
                (`get_line_relationships`, plan 9.3 / W7): its connections to
                other lines (the stations it shares stay for them), closures
                and datums on stations only it passes, the map placement it
                alone holds for a piece no datum places, and hand moves an
                older version recorded. */}
            <ul className="list-disc list-inside text-text-secondary">
              {relationships!.merges.length > 0 && (
                <li>
                  {relationships!.merges.length} connection{relationships!.merges.length !== 1 ? 's' : ''} to other lines
                  (the shared station{relationships!.merges.length !== 1 ? 's stay' : ' stays'} on them)
                </li>
              )}
              {relationships!.closures.length > 0 && (
                <li>{relationships!.closures.length} loop closure{relationships!.closures.length !== 1 ? 's' : ''}</li>
              )}
              {relationships!.has_line_offset && (
                <li>Its map placement (no zero datum places it; what stays connected keeps its position)</li>
              )}
              {relationships!.station_offset_count > 0 && (
                <li>
                  {relationships!.station_offset_count} hand-moved station position
                  {relationships!.station_offset_count !== 1 ? 's' : ''}
                </li>
              )}
              {relationships!.zero_datum_count > 0 && (
                <li>{relationships!.zero_datum_count} zero datum{relationships!.zero_datum_count !== 1 ? 's' : ''}</li>
              )}
            </ul>
          </div>
        )}

        {deleteError && (
          <div
            className="p-3 bg-error-10 border border-error-20 rounded text-error text-sm"
            data-testid="delete-error"
          >
            {deleteError}
          </div>
        )}

        <div className="flex justify-end gap-2 pt-4 border-t border-border">
          {/* The focus starts here, so Delete and Enter removes nothing. */}
          <Button data-autofocus onClick={closeDialog} data-testid="confirm-dialog-cancel">Cancel</Button>
          <Button
            data-testid="confirm-dialog-confirm"
            variant="danger"
            onClick={handleConfirm}
            disabled={type === 'station' || isSubmitting}
          >
            Delete
          </Button>
        </div>
      </div>
    </DialogWrapper>
  );
}
