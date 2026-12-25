import { emailsMatch } from './email';
import type { SpeleoLinkState } from '../store/speleoStore';

/**
 * Who holds the open project's write lock, as the link state stores it (#840 S3).
 *
 * SpeleoDB's lock belongs to the account, and a refused Start Editing can name the
 * signed-in account itself: the lock another session of the account took, or one a
 * crashed session left. Every holder SpeleoDB names is stored through here (the
 * other writers only clear it, or store this account's own acquired lock), so no
 * path can store the user's own address as a competing editor. That
 * flag closes the routes that would take the lock again (Save Changes), and the
 * SpeleoDB tab reads it as "Currently being edited by <you>".
 *
 * Neither field opens anything: only `editState` says this session edits, and only
 * an acquired lock sets that.
 */
export type LockHolderFields = Pick<SpeleoLinkState, 'lockHolder' | 'lockedByOther'>;

/** Nobody is known to hold the lock. */
export const NO_LOCK_HOLDER: LockHolderFields = { lockHolder: null, lockedByOther: false };

/** `holder` names somebody other than `me`. An unknown `me` cannot claim a lock. */
function namesAnother(holder: string | null | undefined, me: string | null | undefined): boolean {
  return !!holder?.trim() && !emailsMatch(holder, me);
}

/** SpeleoDB answered who holds the lock (`null`: nobody, or it could not be read). */
export function reportedHolder(
  holder: string | null | undefined,
  me: string | null | undefined,
): LockHolderFields {
  return holder?.trim() ? { lockHolder: holder, lockedByOther: namesAnother(holder, me) } : NO_LOCK_HOLDER;
}

/**
 * SpeleoDB refused the lock. A named holder is compared with this account. An
 * unnamed one is somebody else until a status says otherwise; the last known
 * holder is kept only when it was somebody else, since our own address is no
 * answer to "who refused us".
 */
export function refusingHolder(
  holder: string | null | undefined,
  lastKnown: string | null,
  me: string | null | undefined,
): LockHolderFields {
  if (holder?.trim()) return reportedHolder(holder, me);
  return { lockHolder: namesAnother(lastKnown, me) ? lastKnown : null, lockedByOther: true };
}

/**
 * The signed-in address became known (or changed) after the holder was stored:
 * decide again whose lock it is. Returns `link` itself when nothing changes, since
 * a status reply is dropped when the link object changed under it.
 */
export function withHolderFor(link: SpeleoLinkState, me: string | null | undefined): SpeleoLinkState {
  if (link.editState === 'editing' || !link.lockHolder) return link;
  const lockedByOther = namesAnother(link.lockHolder, me);
  return lockedByOther === link.lockedByOther ? link : { ...link, lockedByOther };
}
