import { useCallback, useEffect, useRef } from 'react';
import i18n from '../i18n';
import { useProjectStore } from '../store/projectStore';
import type { SpeleoErrorDto, SpeleoFileAccess, SpeleoReleaseContext } from '../types/ipc.generated';
import { invokeIpc } from './ipc';

/**
 * What the user is looking at when a question about discarding goes on screen
 * (#840 S7): the open project, its edits, the session and the account. The answer
 * is sent with it, and the backend discards only while all of that is unchanged.
 *
 * Read when the question is ASKED, never when it is answered or carried out: an
 * edit that lands while the question is up is not one the user agreed to lose.
 *
 * `null` when there is nothing to agree over (no linked project, signed out, the
 * read failed). It is sent as it is: the backend refuses a discard without one.
 */
export async function readDiscardConsent(): Promise<SpeleoReleaseContext | null> {
  const path = useProjectStore.getState().project?.file_path;
  if (!path) return null;
  try {
    const access = await invokeIpc<SpeleoFileAccess | null>(
      'speleodb_project_access_at', { path, localOnly: true });
    return access?.release_context ?? null;
  } catch {
    return null;
  }
}

/** "Discard", answered: what the question was about goes with it. */
export interface DiscardAnswer {
  expected: SpeleoReleaseContext | null;
}

export interface DiscardConsent {
  /** The state the question on screen is about. */
  given: () => Promise<SpeleoReleaseContext | null>;
  /** The question is being asked again, about the project as it is now. */
  askAgain: () => void;
}

/**
 * The consent behind a discard question a dialog shows while `asking`. Read once
 * each time the question appears; a dialog that stays up after a refusal calls
 * `askAgain` with the refusal on screen.
 */
export function useDiscardConsent(asking: boolean): DiscardConsent {
  const consent = useRef<Promise<SpeleoReleaseContext | null> | null>(null);
  const askAgain = useCallback(() => { consent.current = readDiscardConsent(); }, []);
  const given = useCallback(() => consent.current ?? Promise.resolve(null), []);
  useEffect(() => {
    if (asking) askAgain();
    else consent.current = null;
  }, [asking, askAgain]);
  return { given, askAgain };
}

/** The backend did nothing because the project or account is not what it was. */
export function projectChangedSinceAsked(e: unknown): boolean {
  return !!e && typeof e === 'object' && (e as Partial<SpeleoErrorDto>).project_changed === true;
}

export function projectChangedMessage(): string {
  return i18n.t('speleodb.discardConsent.changed');
}
