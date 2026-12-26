import { useEffect, useRef, useState } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import {
  useEditingBlocked,
  useEditingBlockedReason,
  isEditingBlockedNow,
  editingBlockedReasonNow,
} from '../../hooks/useEditingBlocked';
import { invokeIpc, getErrorMessage } from '../../utils/ipc';
import { projectIdentityKey } from '../../utils/projectIdentity';
import { Button } from '../common/Button';
import { DialogWrapper } from './DialogWrapper';
import DeleteShotImpactDetails from './DeleteShotImpactDetails';
import SplitWeldNotice from './SplitWeldNotice';
import type { DeleteShotImpact } from '../../types/commands';
import { setSource, trackDialogComplete } from '../../utils/telemetry';
import { useProse } from '../../hooks/useProse';
import { Prose } from '../common/Prose';

type ImpactPreviewState =
  | { key: string; status: 'loaded'; impact: DeleteShotImpact }
  | { key: string; status: 'error'; message: string };

type DeleteErrorState = {
  key: string;
  kind: 'readonly' | 'submit';
  message: string;
};

const READ_ONLY_VIEW_MESSAGE = 'Editing is disabled in the current view.';
const READ_ONLY_PROJECT_MESSAGE = 'This project is open read-only, so shots cannot be deleted.';

export default function DeleteShotChoiceDialog() {
  const { closeDialog, dialogData, openDialog, clearSelection } = useUIStore(
    useShallow((s) => ({
      closeDialog: s.closeDialog,
      dialogData: s.dialogData,
      openDialog: s.openDialog,
      clearSelection: s.clearSelection,
    })),
  );
  const deleteShot = useProjectStore((s) => s.deleteShot);
  const projectKey = useProjectStore((s) => projectIdentityKey(s.project));
  const editingBlocked = useEditingBlocked();
  const editingBlockedReason = useEditingBlockedReason();
  const prose = useProse();

  const lineId = dialogData.lineId as number | undefined;
  const shotId = dialogData.shotId as number | undefined;
  const lineName = dialogData.lineName as string | undefined;
  const targetKey = lineId !== undefined && shotId !== undefined ? `${projectKey}:${lineId}:${shotId}` : null;
  // The shot as a prose pill (RS-PROSE): `Main Line: 4 → 5` in plain words.
  const shotLabel = lineId !== undefined && shotId !== undefined ? prose.shot(lineId, shotId, true) : null;

  const [preview, setPreview] = useState<ImpactPreviewState | null>(null);
  const [previewAttempt, setPreviewAttempt] = useState(0);
  const [deleteError, setDeleteError] = useState<DeleteErrorState | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const isDeletingRef = useRef(false);

  const readOnlyMessage =
    editingBlockedReason === 'project'
      ? READ_ONLY_PROJECT_MESSAGE
      : editingBlocked
        ? READ_ONLY_VIEW_MESSAGE
        : null;

  useEffect(() => {
    setDeleteError((prev) => (prev?.kind === 'readonly' ? null : prev));
  }, [editingBlocked, editingBlockedReason]);

  const currentPreview = targetKey !== null && preview?.key === targetKey ? preview : null;
  const impact = currentPreview?.status === 'loaded' ? currentPreview.impact : null;
  const impactError = currentPreview?.status === 'error' ? currentPreview.message : null;
  const isPreviewLoading = !isLoading && targetKey !== null && currentPreview === null;
  const hasCurrentImpact = impact !== null;
  const error =
    targetKey !== null &&
    deleteError?.key === targetKey &&
    (deleteError.kind !== 'readonly' || !readOnlyMessage)
      ? deleteError.message
      : null;
  const shiftBlocked = impact?.shift_blocked ?? false;
  const shiftBlockedReasons = impact?.shift_blocked_reasons ?? [];
  const shiftDisabled = isLoading || !hasCurrentImpact || shiftBlocked || editingBlocked;
  const shiftDisabledTitle =
    readOnlyMessage ??
    (isPreviewLoading
      ? 'Checking shot deletion impact...'
      : impactError
        ? 'Shift Geometry is unavailable until the shot deletion impact loads.'
        : shiftBlocked
          ? 'Shift Geometry is not available for this shot.'
          : undefined);

  useEffect(() => {
    if (isDeletingRef.current) return;
    setPreview(null);
    if (lineId === undefined || shotId === undefined || targetKey === null) {
      return;
    }

    let cancelled = false;
    invokeIpc<DeleteShotImpact>('preview_delete_shot', { lineId, shotId }, { purpose: 'preview shot deletion' })
      .then((result) => {
        if (cancelled || isDeletingRef.current || projectIdentityKey(useProjectStore.getState().project) !== projectKey) {
          return;
        }
        setPreview({ key: targetKey, status: 'loaded', impact: result });
      })
      .catch((e) => {
        if (cancelled || isDeletingRef.current || projectIdentityKey(useProjectStore.getState().project) !== projectKey) {
          return;
        }
        setPreview({
          key: targetKey,
          status: 'error',
          message: getErrorMessage(e, 'Failed to load shot impacts'),
        });
      });

    return () => {
      cancelled = true;
    };
  }, [lineId, shotId, projectKey, targetKey, previewAttempt]);

  const handleRetryPreview = () => {
    if (isLoading || targetKey === null) return;
    setPreview(null);
    setPreviewAttempt((attempt) => attempt + 1);
  };

  const handleSplit = () => {
    if (lineId === undefined || shotId === undefined || targetKey === null || editingBlocked) return;
    if (isEditingBlockedNow()) {
      setDeleteError({
        key: targetKey,
        kind: 'readonly',
        message: editingBlockedReasonNow() === 'project' ? READ_ONLY_PROJECT_MESSAGE : READ_ONLY_VIEW_MESSAGE,
      });
      return;
    }
    setSource('dialog');
    openDialog('split-line', {
      lineId,
      shotId,
      lineName,
    });
  };

  const handleShift = async () => {
    if (lineId === undefined || shotId === undefined || targetKey === null) return;
    if (isLoading || !hasCurrentImpact || shiftBlocked || editingBlocked) return;
    if (isEditingBlockedNow()) {
      setDeleteError({
        key: targetKey,
        kind: 'readonly',
        message: editingBlockedReasonNow() === 'project' ? READ_ONLY_PROJECT_MESSAGE : READ_ONLY_VIEW_MESSAGE,
      });
      return;
    }
    isDeletingRef.current = true;
    setIsLoading(true);
    setDeleteError(null);
    const dialogKey = dialogData;
    try {
      const result = await deleteShot(lineId, shotId);
      if (result.success) {
        if (useUIStore.getState().dialogData !== dialogKey) {
          isDeletingRef.current = false;
          setIsLoading(false);
          return;
        }
        clearSelection();
        trackDialogComplete('delete-shot-choice');
        closeDialog();
        return;
      }
      setDeleteError({ key: targetKey, kind: 'submit', message: result.error ?? 'Failed to delete shot' });
    } catch (e) {
      setDeleteError({ key: targetKey, kind: 'submit', message: getErrorMessage(e, 'Failed to delete shot') });
    }
    isDeletingRef.current = false;
    setIsLoading(false);
  };

  return (
    <DialogWrapper title="Delete Shot" onClose={isLoading ? () => {} : closeDialog} size="md" data-testid="delete-shot-choice-dialog">
      <div className="space-y-4">
        <p className="text-text-secondary" data-testid="delete-shot-choice-lead">
          <Prose text={shotLabel ? `Shot ${shotLabel} is` : 'This shot is'} /> in the middle of the line. Choose
          whether to split the line or shift geometry.
        </p>

        {readOnlyMessage && (
          <div
            className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm"
            role="status"
            data-testid="delete-shot-choice-readonly-notice"
          >
            {readOnlyMessage}
          </div>
        )}

        {error && (
          <div className="p-3 bg-error-10 border border-error-20 rounded text-error text-sm" data-testid="delete-shot-choice-error">
            {error}
          </div>
        )}

        {isPreviewLoading && (
          <p
            className="flex items-center gap-2 text-sm text-text-secondary"
            role="status"
            data-testid="delete-shot-choice-loading"
          >
            <span
              className="inline-block w-3.5 h-3.5 border-2 border-text-secondary/30 border-t-text-secondary rounded-full animate-spin shrink-0"
              aria-hidden="true"
            />
            <span>Checking shot deletion impact...</span>
          </p>
        )}

        {impactError && (
          <div
            className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm space-y-2"
            role="alert"
            data-testid="delete-shot-choice-impact-error"
          >
            <p className="font-medium">Shift Geometry is unavailable until the shot deletion impact loads.</p>
            <p className="text-text-secondary">{impactError}</p>
            <div>
              <Button
                size="sm"
                onClick={handleRetryPreview}
                disabled={isLoading}
                data-testid="delete-shot-choice-retry-preview"
              >
                Retry
              </Button>
            </div>
          </div>
        )}

        {shiftBlocked && (
          <div
            className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm space-y-1"
            data-testid="delete-shot-choice-shift-blocked"
          >
            <p className="font-medium">Shift Geometry is not available for this shot.</p>
            {shiftBlockedReasons.length > 0 && (
              <ul className="list-disc pl-5 space-y-0.5">
                {shiftBlockedReasons.map((reason, index) => (
                  <li key={`shift-blocked-${index}`}>{reason}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        {/* What Shift Geometry would change: only while it can be chosen (UX-5). */}
        {!shiftBlocked && (
          <DeleteShotImpactDetails
            impact={impact}
            title="If you choose Shift Geometry, these relationships will update:"
          />
        )}

        {/* What Split Line welds: a loop closure left as the only connection
            becomes a junction and the piece past it moves (UX-5). */}
        <SplitWeldNotice impact={impact} prefix="If you choose Split Line, " />

        <div className="flex justify-end gap-2">
          <Button data-autofocus onClick={closeDialog} disabled={isLoading} data-testid="delete-shot-choice-cancel">
            Cancel
          </Button>
          <Button
            onClick={handleSplit}
            disabled={isLoading || targetKey === null || editingBlocked}
            title={readOnlyMessage ?? undefined}
            data-testid="delete-shot-choice-split"
          >
            Split Line
          </Button>
          <Button
            data-testid="delete-shot-choice-shift"
            variant="danger"
            onClick={handleShift}
            disabled={shiftDisabled}
            title={shiftDisabledTitle}
            data-primary-action=""
          >
            {isLoading ? 'Deleting...' : 'Shift Geometry'}
          </Button>
        </div>
      </div>
    </DialogWrapper>
  );
}
