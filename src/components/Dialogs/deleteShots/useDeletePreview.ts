import { useCallback, useEffect, useState } from 'react';
import { useProjectStore } from '../../../store/projectStore';
import type { DeleteShotImpact, DeleteShotRangeImpact } from '../../../types/commands';
import { getErrorMessage, invokeIpc } from '../../../utils/ipc';
import { projectIdentityKey } from '../../../utils/projectIdentity';

/** What both previews answer; a range also names the datums that block it. */
export type DeleteImpact = DeleteShotImpact & Partial<Pick<DeleteShotRangeImpact, 'blocking_datums'>>;

type Answer = { key: string; impact: DeleteImpact } | { key: string; error: string };

export interface DeletePreview {
  impact: DeleteImpact | null;
  error: string | null;
  loading: boolean;
  retry: () => void;
}

/**
 * The backend's dry run of deleting shots `startShotId..=endShotId` of a line.
 * An answer counts only for the shots and the project state it was asked for,
 * so a late reply never describes another shot. `paused` holds the last
 * answer while a delete runs: the edit changes the project under the dialog,
 * and a new question about shots that are going would only flash an error.
 */
export function useDeletePreview(
  shots: { lineId: number; startShotId: number; endShotId: number } | null,
  paused = false,
): DeletePreview {
  const projectKey = useProjectStore((s) => projectIdentityKey(s.project));
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [attempt, setAttempt] = useState(0);
  const { lineId, startShotId, endShotId } = shots ?? {};
  const key = shots ? `${projectKey}:${lineId}:${startShotId}:${endShotId}` : null;

  useEffect(() => {
    if (key === null || paused) return;
    setAnswer(null);
    let live = true;
    const asked = startShotId === endShotId
      ? invokeIpc<DeleteShotImpact>('preview_delete_shot', { lineId, shotId: startShotId }, { purpose: 'preview shot deletion' })
      : invokeIpc<DeleteShotRangeImpact>(
          'preview_delete_shot_range',
          { lineId, startShotId, endShotId },
          { purpose: 'preview shot range deletion' },
        );
    asked
      .then((impact) => {
        if (live) setAnswer({ key, impact });
      })
      .catch((e) => {
        if (live) setAnswer({ key, error: getErrorMessage(e, 'Failed to load shot impacts') });
      });
    return () => {
      live = false;
    };
  }, [key, lineId, startShotId, endShotId, attempt, paused]);

  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  const current = answer !== null && (paused || answer.key === key) ? answer : null;
  return {
    impact: current && 'impact' in current ? current.impact : null,
    error: current && 'error' in current ? current.error : null,
    loading: key !== null && current === null,
    retry,
  };
}
