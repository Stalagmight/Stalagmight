import type { ProjectStore } from './projectStore';

/**
 * Identity of the open-project session at the moment an async command, undo/redo,
 * rename, or refresh was issued.
 *
 * A first save or Save As moves `file_path` without changing any of these three
 * session tokens (`created_at`, `projectOpenGeneration`, `loading.clientOpId`),
 * so in-session saves stay current while switches, closes, reopens of the same
 * file, reloads, and SpeleoDB tree replacements all invalidate the snapshot.
 */
export interface CommandSession {
  readonly projectKey: string | null;
  readonly openPath: string | null;
  readonly openGeneration: number;
  readonly clientOpId: number;
}

/**
 * Whether the project changed identity between issuing a command and its reply (#24).
 *
 * `created_at` alone: immutable for the life of a project, whereas `file_path`
 * changes on a first save or Save As.
 */
export function projectSwitched(before: string | null, after: string | null): boolean {
  return before !== null && after !== null && before !== after;
}

export function captureCommandSession(state: Pick<ProjectStore, 'project' | 'projectOpenGeneration' | 'loading'>): CommandSession {
  return {
    projectKey: state.project?.created_at ?? null,
    openPath: state.project?.file_path ?? null,
    openGeneration: state.projectOpenGeneration,
    clientOpId: state.loading.clientOpId,
  };
}

/**
 * True when the session that issued a request is no longer the current one:
 * another project opened, the open project closed, the same file was reopened
 * or reloaded, or a SpeleoDB tree replacement swapped the open tree.
 */
export function sessionChanged(
  issued: CommandSession,
  current: Pick<ProjectStore, 'project' | 'projectOpenGeneration' | 'loading'>,
): boolean {
  const currentKey = current.project?.created_at ?? null;
  return (
    current.projectOpenGeneration !== issued.openGeneration ||
    current.loading.clientOpId !== issued.clientOpId ||
    projectSwitched(issued.projectKey, currentKey) ||
    (issued.projectKey !== null && currentKey === null)
  );
}
