/**
 * Why the open FILE is read-only, for the notices that word a refusal: made
 * with a newer Stalagmight, or in an older format waiting for the user to
 * accept its upgrade. The project store registers where to read it from, so
 * `editErrors` and `saveFeedback`, which the store imports, can read it
 * without a cycle, and it can never outlive the store's state.
 */
let awaitingUpgrade: () => boolean = () => false;

/** Registered by the project store: whether its open file awaits its upgrade. */
export function registerReadOnlyFileAwaitingUpgrade(source: () => boolean): void {
  awaitingUpgrade = source;
}

/** Whether the open file is read-only because it waits for its upgrade. */
export function isReadOnlyFileAwaitingUpgrade(): boolean {
  return awaitingUpgrade();
}

/** The i18n key of the notice a refused edit of a read-only file gets. */
export function readOnlyFileNoticeKey(): string {
  return isReadOnlyFileAwaitingUpgrade() ? 'editGate.readOnlyOlderFormatNotice' : 'editGate.readOnlyFileNotice';
}
