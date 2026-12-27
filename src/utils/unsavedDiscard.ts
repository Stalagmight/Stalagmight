/**
 * Opens from SpeleoDB of the project that is open already, which may discard its unsaved
 * changes: from the question until the open settles. Autosave waits for them: it would write the very
 * changes the user is being asked about, or has just given up, and saved changes are
 * protected. Its own module, so the autosave can ask without an import cycle.
 */
let running = 0;

export function unsavedDiscardUnderWay(): boolean {
  return running > 0;
}

/** Run `work`, with autosave waiting when `hold`. */
export async function holdingAutosave<T>(hold: boolean, work: () => Promise<T>): Promise<T> {
  if (!hold) return work();
  running += 1;
  try {
    return await work();
  } finally {
    running -= 1;
  }
}
