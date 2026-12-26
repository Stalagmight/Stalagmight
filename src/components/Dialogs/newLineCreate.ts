/**
 * Creating the line the New Line form describes (#920): joined to a station,
 * or free at a point of the plan. One backend command, so one undo step,
 * either way.
 */
import { isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import i18n from '../../i18n';
import { captureCommandSession, sessionChanged } from '../../store/projectSession';
import { useProjectStore } from '../../store/projectStore';
import { useSpeleoStore } from '../../store/speleoStore';
import type { LineData, LineId, StationRef } from '../../types/project';
import { editRefusalNotice, isReverifyDivergedError } from '../../utils/editErrors';
import { getErrorMessage } from '../../utils/ipc';
import type { PlanPoint } from '../../utils/newLineStart';
import { liveSectionId } from './NewLineSectionSelect';

export type NewLineSpot = { join: StationRef } | { at: PlanPoint };

export type NewLineOutcome =
  | { lineId: LineId }
  /** Created, but the project it went into is no longer the open one: a line id
   *  means nothing in the next one, which counts its own from 0. */
  | { projectChanged: true }
  /** Nothing was created; `lockLost` when SpeleoDB's prompt has to answer first. */
  | { refused: string; lockLost?: true };

export async function createNewLine(
  line: LineData,
  sectionId: number | null,
  spot: NewLineSpot,
): Promise<NewLineOutcome> {
  // Re-checked at commit time: the read-only views have no backend backstop,
  // and a placement on the map leaves the form's own gate behind.
  if (isEditingBlockedNow()) return { refused: i18n.t('newSection.readOnly') };
  const { createLine, createLineAndMerge } = useProjectStore.getState();
  const issued = captureCommandSession(useProjectStore.getState());
  // The Section as it stands now: it may have gone meanwhile.
  const section = liveSectionId(sectionId);
  try {
    const result = 'join' in spot
      ? await createLineAndMerge(line, 0, spot.join, 'Move', section)
      : await createLine(line, section, spot.at);
    if (result.success && sessionChanged(issued, useProjectStore.getState())) return { projectChanged: true };
    if (result.success && result.line_id != null) return { lineId: result.line_id };
    const refused = editRefusalNotice(result.error) ?? result.error ?? i18n.t('editGate.commandFailed');
    return isReverifyDivergedError(result.error) && useSpeleoStore.getState().divergence !== null
      ? { refused, lockLost: true }
      : { refused };
  } catch (e) {
    return { refused: getErrorMessage(e, i18n.t('editGate.commandFailed')) };
  }
}
