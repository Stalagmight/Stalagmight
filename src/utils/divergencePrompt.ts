import { useProjectStore } from '../store/projectStore';
import { useSpeleoStore } from '../store/speleoStore';
import { useUIStore } from '../store/uiStore';
import i18n from '../i18n';
import { TOAST_KEYS } from './toastKeys';

/**
 * The SpeleoDB divergence prompt over work that is not in the project yet (#840
 * S9): a typed-in line, a half-placed DMP import. An edit refused because the
 * write lock is gone raises the prompt, and the prompt takes the one dialog
 * slot, so the refused work has to be carried across it.
 */
export interface DivergenceReturn {
  /** The dialog to come back to, with the data it opens with. */
  dialog: string;
  data: Record<string, unknown>;
  /** Added to `data` only while the project is still read-only: why it was refused. */
  refusal?: Record<string, unknown>;
  /** Whether `data` still means something on a reloaded survey (Take the SpeleoDB
      version, a fast-forward). Leave it out when it names lines of the open one. */
  survivesReload?: boolean;
}

interface IssuedReturn extends DivergenceReturn {
  createdAt: string | null;
  openGeneration: number;
}

function openWith(returnTo: IssuedReturn): void {
  useUIStore.getState().openDialog('speleodb-divergence', { returnTo });
}

/** Open the prompt now, and `returnTo` once the user is done with it. */
export function openDivergencePrompt(returnTo: DivergenceReturn): void {
  const { project, projectOpenGeneration } = useProjectStore.getState();
  openWith({
    ...returnTo,
    createdAt: project?.created_at ?? null,
    openGeneration: projectOpenGeneration,
  });
}

/**
 * Close the prompt and come back to the work it interrupted, `first` done before
 * that. The work counts as on its way for the whole time (`isDmpImportUnderWay`):
 * a half-imported file is in the project while no dialog says so.
 */
export async function leaveDivergencePrompt(first?: () => Promise<unknown>): Promise<void> {
  const returnTo = pendingDivergenceReturn();
  const release = holdDivergenceReturn(returnTo);
  try {
    useUIStore.getState().closeDialog();
    if (first) await first();
    returnAfterDivergence(returnTo);
  } finally {
    release();
  }
}

/** Count the work as on its way back until the returned function is called. */
export function holdDivergenceReturn(returnTo: IssuedReturn | undefined): () => void {
  return returnTo ? useUIStore.getState().holdDialogReturn(returnTo.dialog) : () => undefined;
}

/** What the open prompt is to come back to, if anything. */
export function pendingDivergenceReturn(): IssuedReturn | undefined {
  return (useUIStore.getState().dialogData as { returnTo?: IssuedReturn }).returnTo;
}

/**
 * Come back to the refused work after the prompt closed. Not when the project it
 * was meant for is gone, and after a dialog that opened meanwhile. Resuming can
 * find SpeleoDB diverged after all: the prompt then takes the work along again.
 */
export function returnAfterDivergence(returnTo: IssuedReturn | undefined): void {
  if (!returnTo) return;
  const { project, projectOpenGeneration } = useProjectStore.getState();
  if (project === null || (project.created_at ?? null) !== returnTo.createdAt) return;
  if (projectOpenGeneration !== returnTo.openGeneration && !returnTo.survivesReload) {
    // Said, not silent: the user chose what happens to the project, not to this.
    useUIStore.getState().showToast(
      i18n.t('speleodb.divergence.workDropped'), TOAST_KEYS.SPELEODB_WORK_DROPPED, 'warning',
    );
    return;
  }
  const { divergence, link } = useSpeleoStore.getState();
  if (divergence !== null) {
    openWith(returnTo);
    return;
  }
  if (useUIStore.getState().activeDialog !== null) {
    onceSlotIsFree(returnTo);
    return;
  }
  const readOnly = link !== null && link.editState !== 'editing';
  useUIStore.getState().openDialog(returnTo.dialog, {
    ...returnTo.data,
    ...(readOnly ? returnTo.refusal : undefined),
  });
}

/**
 * A choice in the prompt failed and its error window took the prompt's place
 * (Save as an unmanaged file onto a full disk): the prompt, with the work, comes
 * back when that window closes. A no-op while the prompt is still up.
 */
export function restoreDivergencePrompt(returnTo: IssuedReturn | undefined): void {
  if (!returnTo || useUIStore.getState().activeDialog === 'speleodb-divergence') return;
  onceSlotIsFree(returnTo);
}

function onceSlotIsFree(returnTo: IssuedReturn): void {
  if (useUIStore.getState().activeDialog === null) {
    returnAfterDivergence(returnTo);
    return;
  }
  const release = holdDivergenceReturn(returnTo);
  const stop = useUIStore.subscribe((state) => {
    if (state.activeDialog !== null) return;
    stop();
    returnAfterDivergence(returnTo);
    release();
  });
}
