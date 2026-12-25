/**
 * An answered sign-out or account switch is being carried out (`utils/accountChange`),
 * from its last cancellable question until the account changes or the change stops.
 * Its own module, so the autosave and the stores can ask without an import cycle.
 *
 * - Another account change is refused: replacing this one would leave its locks
 *   handed back and nobody signed out.
 * - Autosave waits: it would write the very edits the user has just chosen to
 *   discard, while the locks are still being handed back.
 */
let running = 0;

export function accountChangeUnderWay(): boolean {
  return running > 0;
}

/** Mark it as under way; the returned function (idempotent) ends it. */
export function beginAccountChange(): () => void {
  running += 1;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    running -= 1;
  };
}
