/**
 * Why the open FILE is read-only, for the notices that word a refusal: made
 * with a newer Stalagmight, or in an older format waiting for the user to
 * accept its upgrade. Kept outside the project store so `editErrors` and
 * `saveFeedback`, which the store imports, can read it without a cycle; the
 * store's file-status check sets it whenever it reads the reason.
 */
let awaitingUpgrade = false;

/** Set by the project store's file-status check and its accept. */
export function setReadOnlyFileAwaitingUpgrade(value: boolean): void {
  awaitingUpgrade = value;
}

/** Whether the open file is read-only because it waits for its upgrade. */
export function isReadOnlyFileAwaitingUpgrade(): boolean {
  return awaitingUpgrade;
}

/** The i18n key of the notice a refused edit of a read-only file gets. */
export function readOnlyFileNoticeKey(): string {
  return awaitingUpgrade ? 'editGate.readOnlyOlderFormatNotice' : 'editGate.readOnlyFileNotice';
}
