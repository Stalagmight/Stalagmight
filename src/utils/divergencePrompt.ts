import { useProjectStore } from '../store/projectStore';
import { useSpeleoStore } from '../store/speleoStore';
import { useUIStore } from '../store/uiStore';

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

/** What the open prompt is to come back to, if anything. */
export function pendingDivergenceReturn(): IssuedReturn | undefined {
  return (useUIStore.getState().dialogData as { returnTo?: IssuedReturn }).returnTo;
}

/**
 * Come back to the refused work after the prompt closed. Not when the project it
 * was meant for is gone, nor over a dialog that opened meanwhile. Resuming can
 * find SpeleoDB diverged after all: the prompt then takes the work along again.
 */
export function returnAfterDivergence(returnTo: IssuedReturn | undefined): void {
  if (!returnTo) return;
  const { project, projectOpenGeneration } = useProjectStore.getState();
  if (project === null || (project.created_at ?? null) !== returnTo.createdAt) return;
  if (projectOpenGeneration !== returnTo.openGeneration && !returnTo.survivesReload) return;
  const { divergence, link } = useSpeleoStore.getState();
  if (divergence !== null) {
    openWith(returnTo);
    return;
  }
  const ui = useUIStore.getState();
  if (ui.activeDialog !== null) return;
  const readOnly = link !== null && link.editState !== 'editing';
  ui.openDialog(returnTo.dialog, { ...returnTo.data, ...(readOnly ? returnTo.refusal : undefined) });
}
