import { invokeIpc } from './ipc';
import { noteLockHolders } from '../store/speleoStore';
import type { SpeleoFileAccess } from '../types/ipc.generated';

/** Keep the disk preflight and request ownership check; opening read-only needs no advance confirmation. */
export async function confirmSpeleoFileOpen(path: string, current: () => boolean = () => true, localOnly = false): Promise<boolean> {
  const access = await invokeIpc<SpeleoFileAccess | null>('speleodb_project_access_at', localOnly ? { path, localOnly: true } : { path });
  // An unverified answer is a local one: it names no holder because nobody was asked.
  if (access?.verification === 'verified') noteLockHolders([access.project]);
  return current();
}
