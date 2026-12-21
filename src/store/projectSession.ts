import type { ProjectStore } from './projectStore';

/**
 * Identity of the committed open-project session at the moment an async
 * command, undo/redo, rename, or refresh was issued.
 *
 * Keyed on committed session tokens (`projectOpenGeneration` and `created_at`)
 * rather than `loading.clientOpId`: in-session imports and failed loads bump
 * `clientOpId` while leaving the current project open, whereas every committed
 * load, reload, create, close, delete, and tree replacement advances
 * `projectOpenGeneration`. A first save or Save As moves `file_path` without
 * changing either session token, so in-session saves stay current.
 */
export interface CommandSession {
  readonly projectKey: string | null;
  readonly openPath: string | null;
  readonly openGeneration: number;
}

/**
 * Whether the project changed identity between issuing a command and its reply.
 *
 * `created_at` alone: immutable for the life of a project, whereas `file_path`
 * changes on a first save or Save As.
 */
export function projectSwitched(before: string | null, after: string | null): boolean {
  return before !== null && after !== null && before !== after;
}

export function captureCommandSession(
  state: Pick<ProjectStore, 'project' | 'projectOpenGeneration'>,
): CommandSession {
  return {
    projectKey: state.project?.created_at ?? null,
    openPath: state.project?.file_path ?? null,
    openGeneration: state.projectOpenGeneration,
  };
}

/**
 * True when the committed session that issued a request is no longer current:
 * another project opened, the open project closed, the same file was reopened
 * or reloaded, or a SpeleoDB tree replacement swapped the open tree.
 */
export function sessionChanged(
  issued: CommandSession,
  current: Pick<ProjectStore, 'project' | 'projectOpenGeneration'>,
): boolean {
  const currentKey = current.project?.created_at ?? null;
  return (
    current.projectOpenGeneration !== issued.openGeneration ||
    projectSwitched(issued.projectKey, currentKey) ||
    (issued.projectKey !== null && currentKey === null)
  );
}
