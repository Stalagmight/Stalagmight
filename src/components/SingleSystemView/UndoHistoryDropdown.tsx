import { useState, useRef, useEffect, useCallback, useId, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../store/projectStore';
import { stepHeldPaste } from '../../store/pastePreviewStore';
import { useUIStore } from '../../store/uiStore';
import { exclusiveLayerOpen } from '../../hooks/exclusiveLayers';
import { useDismissableLayer } from '../../hooks/useDismissableLayer';
import { notifyIfFileReadOnly } from '../../hooks/useEditingBlocked';
import { getErrorMessage } from '../../utils/ipc';
import { setSource, type SourceName } from '../../utils/telemetry';
import { showBlockedNotice } from '../../utils/blockedNotice';
import { isEditRefusalError } from '../../utils/editErrors';
import { normalizeShortcut, parseKeyEvent } from '../../utils/shortcuts';
import { defaultConfig } from '../../types/config';
import { DisabledReason } from '../common/DisabledReason';
import { cancelOpenCellEdit, hasOpenCellEdit, isHeldUndoRepeat } from '../common/SpreadsheetGrid/openCellEdit';
import { takeBackStagedPaste } from '../DataWorkspace/takeBackStagedPaste';
import { BackendProse } from '../common/Prose';
import { formatDate, formatRelativeTime, formatNumber } from '../../i18n/format';
import type { CommandResult, UndoHistoryItem, PreviewData } from '../../types/commands';
import {
  ChevronDownIcon,
  CircleIcon,
  DashedLineIcon,
  DotIcon,
  LayersIcon,
  LinkIcon,
  LinkOffIcon,
  MoveAllIcon,
  MoveHorizontalIcon,
  PencilIcon,
  PlusIcon,
  TargetIcon,
  TrashIcon,
} from '../common/icons';

/**
 * The attribute that marks the chevron inside an Undo / Redo trigger: a click
 * on it opens the history list instead of undoing. `UndoHistoryDropdown` sets
 * it on its built-in chevron when `chevronTestId` is provided, and exports it
 * for custom-chevron callers and tests.
 */
export const HISTORY_TOGGLE_ATTR = 'data-history-toggle';

/** A press on Undo must not take the focus from an open table cell editor: the
 *  blur would close it (writing its draft) before the click says what to undo.
 *  Redo is no way back out of a cell, so there the blur saves what was typed. */
function keepCellEditOpen(event: React.MouseEvent): void {
  if (hasOpenCellEdit()) event.preventDefault();
}

/**
 * True when `relatedTarget` is a DOM node contained by `container`. WebKit
 * throws from `Node.contains()` when the argument is not a Node - a mouse/focus
 * leave into browser chrome or the WebGL canvas overlay hands us `window` or
 * `null` as the related target - so this guards with `instanceof Node` before
 * calling `contains` (matching the SectionsPanel / Dock leave handlers).
 */
export function relatedTargetWithin(
  container: HTMLElement | null,
  relatedTarget: EventTarget | null | undefined
): boolean {
  return relatedTarget instanceof Node && !!container?.contains(relatedTarget);
}

interface UndoHistoryDropdownProps {
  /** 'undo' for undo button, 'redo' for redo button */
  mode: 'undo' | 'redo';
  /** Whether the button should be enabled */
  disabled: boolean;
  /** Trigger button content */
  children: React.ReactNode;
  /** Callback when single undo/redo is triggered (only used when dropdown is closed;
   *  when open, the dropdown calls store undo/redo directly to enable stay-open + refresh) */
  onSingleAction: () => void;
  /** Test ID prefix for data-testid attributes */
  testId: string;
  /** Accessible name for the trigger. Needed when `children` is an icon-only
   *  (condensed) label that carries no text of its own. */
  ariaLabel?: string;
  /** Tighten the trigger's padding at the toolbar's final condensation stage. */
  compact?: boolean;
  /**
   * [#303] Let HOVER (and ArrowDown) open the panel even while `disabled` - the case being
   * an empty undo stack on a linked project, where the panel's only content is the Unwind
   * entry that continues the walk past the commit boundary.
   *
   * The BUTTON stays inert either way: Undo / Ctrl+Z on an empty stack must keep doing
   * nothing, and the Unwind is deliberately reachable only through its own entry plus a
   * confirmation. This opens the panel; it never performs anything. Together with a held
   * write lock it also drops the DOM `disabled` attribute, so the trigger keeps a tab stop
   * - without one the entry had no keyboard route at all - and `handleButtonClick` holds
   * the "performs nothing" line.
   *
   * The toolbar passes it for the undo trigger unless something else (placement mode)
   * is the reason for `disabled` - that reason must still suppress the panel.
   */
  hoverableWhenEmpty?: boolean;
  /**
   * Why the button is `disabled`, when a read-only file turned it off (demo
   * finding V-5): the button is then `aria-disabled` instead, shows the reason
   * in `DisabledReason` on hover, as the menu rows do, and a click shows it as
   * the blocked-edit notice, never an undo. Ignored while enabled.
   */
  reason?: string | undefined;
  /**
   * When provided, renders the history chevron as a built-in full-height
   * right-edge segment inside the trigger button (with this `data-testid`) so
   * clicks anywhere from the chevron to the top, bottom, or right edge open
   * the history list instead of triggering Undo/Redo, while keeping button
   * width constant whether the chevron is visible or hidden.
   */
  chevronTestId?: string;
}

/** Map command types to icon components (matching toolbar icon style) */
function getCommandIcon(commandType: string): ReactNode {
  switch (commandType) {
    case 'create_line':
      return <PlusIcon size={14} />;
    case 'update_shot':
    case 'update_line_metadata':
    case 'edit_shot_credit':
      return <PencilIcon size={14} />;
    case 'delete_line':
    case 'delete_shot':
      return <TrashIcon size={14} />;
    case 'merge_stations':
      return <LinkIcon size={14} />;
    case 'batch':
      return <LayersIcon size={14} />;
    case 'create_shot':
      return <PlusIcon size={14} />;
    case 'set_zero_datum':
      return <TargetIcon size={14} />;
    case 'remove_zero_datum':
      return <CircleIcon size={14} />;
    case 'move_line':
    case 'move_segment':
    case 'move_station':
      return commandType === 'move_segment' ? <MoveHorizontalIcon size={14} /> : <MoveAllIcon size={14} />;
    case 'unmerge_stations':
      return <LinkOffIcon size={14} />;
    // `set_shot_reference` is the pre-#27 tag. Persisted undo history is not
    // rewritten on upgrade, so both spellings have to map to the icon.
    case 'set_shot_kind':
    case 'set_shot_reference':
      return <DashedLineIcon size={14} />;
    default:
      return <DotIcon size={14} />;
  }
}

/** Format timestamp for display using Intl for consistent cross-runtime support */
function formatTimestamp(timestamp: string | null, t: (key: string) => string): string {
  if (!timestamp) {
    return t('common.states.unknown');
  }

  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) {
    return t('common.states.unknown');
  }

  const now = new Date();
  const diffMs = Math.abs(now.getTime() - date.getTime());

  if (diffMs < 86400000) {
    // Less than 1 day - show relative time
    return formatRelativeTime(date);
  }

  // 1 day or older - show date with time
  return formatDate(date, undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

/** A history row's description wraps to at most this many lines (RS-FX6,
 *  P3-16): a one-line cut at 40 characters hid the end of "Merge Side / 0
 *  into Main / 12 (keeps 12)", the part that says which station was kept. */
export const HISTORY_ROW_CLASS = 'text-sm text-text-primary whitespace-normal break-words line-clamp-3';

interface DetailPreviewPopupProps {
  previewData: PreviewData | null;
  anchorRect: DOMRect;
  dropdownRect: DOMRect;
  commandType: string;
}

/** Detail preview popup showing field changes */
function DetailPreviewPopup({ previewData, anchorRect, dropdownRect, commandType }: DetailPreviewPopupProps) {
  const { t } = useTranslation();
  const popupRef = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<'right' | 'left'>('right');

  // Calculate position on mount and when anchor changes
  useEffect(() => {
    const popupWidth = 220; // Approximate width of preview popup
    const padding = 8; // Gap between dropdown and preview
    const viewportWidth = window.innerWidth;

    // Calculate position to the right of the dropdown
    const rightEdge = dropdownRect.right + padding + popupWidth;

    // Flip to left if would overflow right edge
    if (rightEdge > viewportWidth) {
      setPosition('left');
    } else {
      setPosition('right');
    }
  }, [dropdownRect]);

  // If no preview data, show "No details" message
  const hasChanges = previewData && previewData.changes.length > 0;

  // Calculate actual position
  const style: React.CSSProperties = {
    position: 'fixed',
    top: anchorRect.top,
    zIndex: 60, // Above dropdown (z-50)
    ...(position === 'right'
      ? { left: dropdownRect.right + 8 }
      : { right: window.innerWidth - dropdownRect.left + 8 }),
  };

  return createPortal(
    <div
      ref={popupRef}
      className="detail-preview-popup bg-panel border border-border rounded-lg shadow-lg p-3 w-[220px]"
      style={style}
      data-testid="detail-preview-popup"
    >
      {!hasChanges ? (
        <div className="text-sm text-text-secondary">{t('undo.preview.noDetails')}</div>
      ) : (
        <>
          <div className="space-y-1">
            {previewData.changes.map((change, idx) => {
              // Batch sub-commands: only for actual batch commands
              const looksLikeBatchSubcommand = commandType === 'batch';

              if (looksLikeBatchSubcommand) {
                // Batch sub-command: description as header, details on next line
                return (
                  <div key={idx} className="text-xs" title={change.newValue ? `${change.field}: ${change.newValue}` : change.field}>
                    <div className="text-text-secondary truncate">{change.field}</div>
                    {change.newValue && (
                      <div className="text-text-primary truncate pl-2">{change.newValue}</div>
                    )}
                  </div>
                );
              }

              // Single-line "Field: value" format
              return (
                <div key={idx} className="text-xs truncate" title={
                  change.oldValue && change.newValue
                    ? `${change.field}: ${change.oldValue} → ${change.newValue}`
                    : change.newValue
                      ? `${change.field}: ${change.newValue}`
                      : change.oldValue
                        ? `${change.field}: ${change.oldValue}`
                        : change.field
                }>
                  <span className="text-text-secondary">{change.field}: </span>
                  {change.oldValue && change.newValue ? (
                    // Both values: "Field: old → new"
                    <>
                      <span className="text-text-primary">{change.oldValue}</span>
                      <span className="text-text-secondary"> &rarr; </span>
                      <span className="text-text-primary">{change.newValue}</span>
                    </>
                  ) : change.newValue ? (
                    // Info-only: "Field: value"
                    <span className="text-text-primary">{change.newValue}</span>
                  ) : change.oldValue ? (
                    // Removed: "Field: ̶v̶a̶l̶u̶e̶"
                    <span className="text-text-secondary line-through">{change.oldValue}</span>
                  ) : (
                    <span className="text-text-secondary">{t('undo.preview.empty')}</span>
                  )}
                </div>
              );
            })}
          </div>
          {previewData.additionalChanges > 0 && (
            <div className="mt-1 pt-1 border-t border-border text-xs text-text-secondary">
              {t('undo.preview.more', {
                count: previewData.additionalChanges,
                countFormatted: formatNumber(previewData.additionalChanges),
              })}
            </div>
          )}
        </>
      )}
    </div>,
    document.body
  );
}

export default function UndoHistoryDropdown({
  mode,
  disabled,
  children,
  onSingleAction,
  testId,
  ariaLabel,
  compact = false,
  reason,
  chevronTestId,
}: UndoHistoryDropdownProps) {
  const { t } = useTranslation();
  const modeLabel = mode === 'undo' ? t('undo.actions.undo') : t('undo.actions.redo');
  const [isOpen, setIsOpen] = useState(false);
  const [items, setItems] = useState<UndoHistoryItem[]>([]);
  const itemsRef = useRef<UndoHistoryItem[]>(items);
  itemsRef.current = items;
  // State for preview popup
  const [hoveredItem, setHoveredItem] = useState<UndoHistoryItem | null>(null);
  const [hoveredItemRect, setHoveredItemRect] = useState<DOMRect | null>(null);
  const [dropdownRect, setDropdownRect] = useState<DOMRect | null>(null);
  // State for keyboard navigation - index into items array (-1 = none)
  const [activeIndex, setActiveIndex] = useState(-1);
  // Separate hover highlight index (does not trigger focus stealing)
  const [hoverIndex, setHoverIndex] = useState(-1);
  // Action queue state for sequential execution
  const [isActionInProgress, setIsActionInProgress] = useState(false);
  const isActionInProgressRef = useRef(false);
  // Queue entries carry their own direction and context (or resolve latest
  // direction-specific context at execution time) so opposite-direction
  // shortcuts never blame the open panel's direction or top entry.
  type HistoryDirection = 'undo' | 'redo';
  interface ActionContext {
    description: string;
    commandType: string;
    timestamp: string | null;
  }
  interface ProjectIdentity {
    openGeneration: number;
    createdAt: string | null;
  }
  interface QueuedAction {
    direction: HistoryDirection;
    action: () => Promise<CommandResult>;
    context?: ActionContext;
    resolveLatest?: boolean;
    fallbackDescription?: string;
    source?: SourceName;
    projectIdentity: ProjectIdentity;
  }
  const actionQueueRef = useRef<QueuedAction[]>([]);
  // aria-live announcement for remaining action count
  const [announcement, setAnnouncement] = useState('');
  // Flag to track if dropdown was opened via keyboard (for focus management)
  const keyboardNavActiveRef = useRef(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const dropdownRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const scrollContainerRef = useRef<HTMLDivElement>(null);
  const hoverTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const leaveTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const keyboardOpenTimeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Token to detect stale hover callbacks (incremented on any close)
  const hoverTokenRef = useRef(0);
  // Track disabled in a ref to avoid closure issues
  const disabledRef = useRef(disabled);
  disabledRef.current = disabled;
  // Track isOpen in a ref for use in async callbacks / event listeners
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;
  // Unique ID for ARIA attributes
  const menuId = useId();

  const { getUndoStack, getRedoStack, undoTo, redoTo, undo, redo, canUndo, canRedo, projectOpenGeneration } = useProjectStore(
    useShallow((s) => ({
      getUndoStack: s.getUndoStack,
      getRedoStack: s.getRedoStack,
      undoTo: s.undoTo,
      redoTo: s.redoTo,
      undo: s.undo,
      redo: s.redo,
      canUndo: s.canUndo,
      canRedo: s.canRedo,
      projectOpenGeneration: s.projectOpenGeneration,
    })),
  );
  const openDialog = useUIStore((s) => s.openDialog);
  const hasModalOverlay = useUIStore((s) => s.activeDialog !== null || s.screenOccupants > 0);
  const openGenerationAtOpenRef = useRef<number | null>(null);

  const currentProjectIdentity = useCallback((): ProjectIdentity => {
    const state = useProjectStore.getState();
    return {
      openGeneration: state.projectOpenGeneration,
      createdAt: state.project?.created_at ?? null,
    };
  }, []);

  const isSameProject = useCallback((captured: ProjectIdentity): boolean => {
    const current = currentProjectIdentity();
    return current.openGeneration === captured.openGeneration && current.createdAt === captured.createdAt;
  }, [currentProjectIdentity]);

  // Clear preview/hover state without closing the dropdown (reusable helper)
  const clearPreviewState = useCallback(() => {
    setHoveredItem(null);
    setHoveredItemRect(null);
    setDropdownRect(null);
  }, []);

  // Centralized "hard close" helper that cancels all timers and closes
  const hardClose = useCallback(() => {
    // Increment token to invalidate any pending hover callback
    hoverTokenRef.current += 1;

    // Clear any pending hover timeout
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
      hoverTimeoutRef.current = null;
    }

    // Clear any pending leave timeout
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current);
      leaveTimeoutRef.current = null;
    }

    // Clear any pending keyboard open timeout
    if (keyboardOpenTimeoutRef.current) {
      clearTimeout(keyboardOpenTimeoutRef.current);
      keyboardOpenTimeoutRef.current = null;
    }

    // Clear hovered item state
    clearPreviewState();

    // Cancel any pending queued actions to prevent stale actions from executing
    // against a different undo/redo stack after reopen
    actionQueueRef.current = [];

    // Reset keyboard navigation state
    setActiveIndex(-1);
    setHoverIndex(-1);
    keyboardNavActiveRef.current = false;

    setIsOpen(false);
  }, [clearPreviewState]);

  // Fetch stack data for a specific direction
  const fetchDirectionStack = useCallback(async (direction: HistoryDirection): Promise<UndoHistoryItem[]> => {
    return direction === 'undo' ? await getUndoStack() : await getRedoStack();
  }, [getUndoStack, getRedoStack]);

  // Fetch stack data for this dropdown's direction and return it (single fetch, no double call)
  const fetchStack = useCallback(async (): Promise<UndoHistoryItem[]> => {
    try {
      const stack = await fetchDirectionStack(mode);
      itemsRef.current = stack;
      setItems(stack);
      return stack;
    } catch (error) {
      console.error(`Failed to fetch ${mode} stack:`, error);
      itemsRef.current = [];
      setItems([]);
      return [];
    }
  }, [mode, fetchDirectionStack]);

  // Build detailed error message with context for the requested direction
  const buildErrorMessage = useCallback((
    errorReason: string,
    context: ActionContext,
    direction: HistoryDirection
  ): string => {
    const lines: string[] = [];
    lines.push(t('undo.errors.failedAction', { mode: direction, description: context.description }));
    lines.push('');
    lines.push(t('undo.errors.reason', { reason: errorReason }));
    lines.push('');
    lines.push(t('undo.errors.commandType', { commandType: context.commandType }));
    if (context.timestamp) {
      lines.push(t('undo.errors.timestamp', { timestamp: formatTimestamp(context.timestamp, t) }));
    }
    return lines.join('\n');
  }, [t]);

  // Process the action queue sequentially
  const processQueue = useCallback(async () => {
    // Already processing - the current processor will pick up new items
    if (isActionInProgressRef.current) return;
    isActionInProgressRef.current = true;

    try {
      while (actionQueueRef.current.length > 0) {
        const queued = actionQueueRef.current.shift()!;
        const { direction, action: nextAction, resolveLatest, fallbackDescription, source, projectIdentity } = queued;
        const actionLabel = direction === 'undo' ? t('undo.actions.undo') : t('undo.actions.redo');

        // Abort stale queued actions if the active project changed before dispatch.
        if (!isSameProject(projectIdentity)) {
          actionQueueRef.current = [];
          hardClose();
          return;
        }

        let context: ActionContext = queued.context ?? {
          description: fallbackDescription ?? t('undo.singleAction'),
          commandType: 'unknown',
          timestamp: null,
        };

        if (resolveLatest) {
          const { canUndo: canUndoNow, canRedo: canRedoNow } = useProjectStore.getState();
          const canPerform = direction === 'undo' ? canUndoNow : canRedoNow;
          if (!canPerform) {
            continue;
          }

          if (direction === mode && itemsRef.current.length > 0) {
            const firstItem = itemsRef.current[0]!;
            context = {
              description: firstItem.description,
              commandType: firstItem.commandType,
              timestamp: firstItem.timestamp,
            };
          } else {
            let targetStack: UndoHistoryItem[] | undefined;
            try {
              targetStack = await fetchDirectionStack(direction);
            } catch {
              // Keep direction-neutral fallback context; never reuse the open panel's item.
            }
            // Re-check project identity after the async stack read (whether it resolved or rejected).
            if (!isSameProject(projectIdentity)) {
              actionQueueRef.current = [];
              hardClose();
              return;
            }
            if (Array.isArray(targetStack)) {
              if (targetStack.length === 0) {
                // Backend confirms the target stack is empty - skip cleanly without error.
                continue;
              }
              const firstItem = targetStack[0]!;
              context = {
                description: firstItem.description,
                commandType: firstItem.commandType,
                timestamp: firstItem.timestamp,
              };
            }
          }
        }

        setIsActionInProgress(true);
        // Stamp telemetry source right before the undo/redo command itself so
        // preceding stack reads (get_redo_stack / get_undo_stack) or queue wait
        // time do not consume or expire it.
        if (source) setSource(source);

        let result: CommandResult | undefined;
        try {
          result = await nextAction();
        } catch (error) {
          // If the project changed while nextAction was in flight, drop silently instead
          // of showing an error dialog or refreshing against the newly opened project.
          if (!isSameProject(projectIdentity)) {
            actionQueueRef.current = [];
            hardClose();
            return;
          }

          // Secondary safety net: unexpected thrown exceptions
          console.error(`Failed to execute queued ${direction} action:`, error);
          const errorReason = getErrorMessage(error);
          const errorStack = error instanceof Error ? error.stack : undefined;

          // Refresh stack so dropdown reflects actual backend state even after error
          await fetchStack();

          // Clear loading state, keep dropdown open, show error dialog
          actionQueueRef.current = [];
          openDialog('error', {
            title: t('undo.errors.failedTitle', { mode: actionLabel }),
            message: buildErrorMessage(errorReason, context, direction),
            stackTrace: errorStack,
          });
          return;
        }

        // If the project switched while nextAction was in flight (e.g. store returned
        // PROJECT_CHANGED), close quietly instead of reporting an error over the new project.
        if (!isSameProject(projectIdentity)) {
          actionQueueRef.current = [];
          hardClose();
          return;
        }

        // Primary error path: check CommandResult.success (fail closed: treat missing result as error)
        if (!result?.success) {
          // The store already displayed the read-only notice or divergence prompt.
          if (isEditRefusalError(result?.error)) {
            actionQueueRef.current = [];
            hardClose();
            return;
          }

          console.error(`${direction} action failed:`, result?.error);
          const errorReason = result?.error ?? t('undo.errors.unknownError');

          // Refresh stack so dropdown reflects actual backend state even after error
          await fetchStack();

          // Clear loading state, keep dropdown open, show error dialog
          actionQueueRef.current = [];
          openDialog('error', {
            title: t('undo.errors.failedTitle', { mode: actionLabel }),
            message: buildErrorMessage(errorReason, context, direction),
          });
          return;
        }

        // After action completes successfully, refresh the stack
        const refreshedStack = await fetchStack();
        if (!isSameProject(projectIdentity)) {
          actionQueueRef.current = [];
          hardClose();
          return;
        }

        // Reset navigation and scroll to top
        setActiveIndex(0);
        setHoverIndex(-1);
        if (scrollContainerRef.current) {
          if (typeof scrollContainerRef.current.scrollTo === 'function') {
            scrollContainerRef.current.scrollTo({ top: 0 });
          } else {
            scrollContainerRef.current.scrollTop = 0;
          }
        }

        // Close-on-empty: if stack is now empty, discard remaining queued actions and hard
        // close.
        //

        // local entry is exactly when a history walk reaches a commit boundary, and closing
        // the panel there hides the pinned control that continues in that same direction.
        if (refreshedStack.length === 0) {
          actionQueueRef.current = [];
          setAnnouncement(t('undo.announcement.none'));
          hardClose();
          return;
        }
        // Announce remaining item count for screen readers
        const count = refreshedStack.length;
        setAnnouncement(t('undo.announcement.remaining', { count, countFormatted: formatNumber(count) }));
      }
    } finally {
      isActionInProgressRef.current = false;
      setIsActionInProgress(false);
      // If external state drained this dropdown's stack while the queue was running
      // (when the availability effect was paused), close cleanly now.
      if (isOpenRef.current) {
        const state = useProjectStore.getState();
        const ownAvailable = mode === 'undo' ? state.canUndo : state.canRedo;
        if (!ownAvailable || disabledRef.current) {
          hardClose();
        }
      }
    }
  }, [mode, fetchStack, fetchDirectionStack, hardClose, openDialog, t, buildErrorMessage, isSameProject]);

  // Enqueue an action and start processing if idle
  const enqueueAction = useCallback((queued: Omit<QueuedAction, 'projectIdentity'>) => {
    // Immediately dismiss detail preview popup
    clearPreviewState();

    actionQueueRef.current.push({ ...queued, projectIdentity: currentProjectIdentity() });
    void processQueue();
  }, [clearPreviewState, processQueue, currentProjectIdentity]);

  // Open dropdown with delay
  const openDropdown = useCallback(() => {
    // [#303] `hoverableWhenEmpty` is the one waiver: an empty undo stack disables the

    if (disabledRef.current) return;

    // Clear any pending leave timeout
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current);
      leaveTimeoutRef.current = null;
    }

    // Already open: re-entering only cancels the close timer without re-fetching.
    if (isOpenRef.current) return;

    // Capture current token to detect if mouse left before timeout fires
    const currentToken = hoverTokenRef.current;

    // Set hover timeout for 300ms delay
    hoverTimeoutRef.current = setTimeout(async () => {
      // Bail out if token changed (any close path was triggered) or disabled is now true
      if (
        hoverTokenRef.current !== currentToken ||
        (disabledRef.current)
      ) {
        return;
      }

      try {
        // Single fetch - use returned stack to decide whether to open
        const stack = await fetchStack();

        // Re-check token and disabled after async operation
        if (
          hoverTokenRef.current !== currentToken ||
          (disabledRef.current)
        ) {
          return;
        }

        // Open when there is something to show. A pointer passing by never closes
        // a menu the user opened; a click or a key does.
        if (stack.length > 0 && !exclusiveLayerOpen()) {
          setIsOpen(true);
          return;
        }

      } catch {
        // Error already logged in fetchStack
      }
    }, 300);
  }, [fetchStack]);

  // Close dropdown with small delay buffer (for mouse leave)
  const closeDropdown = useCallback((event?: React.MouseEvent) => {
    // If focus/pointer moved to a related target inside the component, stay open.
    if (relatedTargetWithin(containerRef.current, event?.relatedTarget)) {
      // Moving within the component, don't close
      return;
    }

    // Increment token to invalidate any pending hover callback
    hoverTokenRef.current += 1;

    // Clear any pending hover timeout
    if (hoverTimeoutRef.current) {
      clearTimeout(hoverTimeoutRef.current);
      hoverTimeoutRef.current = null;
    }

    // Clear any existing leave timeout before scheduling new one
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current);
      leaveTimeoutRef.current = null;
    }

    // Small delay before closing to allow moving within component
    // Mouse leave still closes even during an action in flight (per spec)
    leaveTimeoutRef.current = setTimeout(() => {
      // Reset all navigation state on close
      setActiveIndex(-1);
      setHoverIndex(-1);
      keyboardNavActiveRef.current = false;
      setIsOpen(false);
    }, 100);
  }, []);

  // Cancel close if entering dropdown
  const cancelClose = useCallback(() => {
    if (leaveTimeoutRef.current) {
      clearTimeout(leaveTimeoutRef.current);
      leaveTimeoutRef.current = null;
    }
  }, []);

  // Handle item hover - show preview popup immediately (no delay per spec)
  const handleItemHover = useCallback((item: UndoHistoryItem, event: React.MouseEvent<HTMLButtonElement>) => {
    const target = event.currentTarget;
    const rect = target.getBoundingClientRect();
    const dropdown = dropdownRef.current;
    if (dropdown) {
      setDropdownRect(dropdown.getBoundingClientRect());
    }
    setHoveredItemRect(rect);
    setHoveredItem(item);
  }, []);

  // Handle item leave - clear preview
  const handleItemLeave = useCallback(() => {
    setHoveredItem(null);
    setHoveredItemRect(null);
  }, []);

  // Scroll active item into view
  const scrollActiveItemIntoView = useCallback((index: number) => {
    if (!scrollContainerRef.current || index < 0) return;
    const container = scrollContainerRef.current;
    const itemId = `${menuId}-item-${index}`;
    const itemElement = container.querySelector(`[id="${itemId}"]`) as HTMLElement | null;
    if (itemElement) {
      itemElement.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    }
  }, [menuId]);

  // Handle item click with index validation - closes dropdown after action
  const handleItemClick = useCallback(async (index: number) => {
    if (disabledRef.current) {
      if (reason !== undefined) showBlockedNotice(reason);
      hardClose();
      return;
    }
    // Validate index before sending to backend
    if (!Number.isInteger(index) || index < 0) {
      console.error('Invalid undo/redo index:', index);
      return;
    }
    // Going back to a named step leaves an open cell editor's draft behind;
    // committing it first would shift every index in this list by one.
    if (mode === 'undo') cancelOpenCellEdit();
    // Find the item to get context for error messages
    const item = items.find(i => i.index === index);
    const context = item
      ? { description: item.description, commandType: item.commandType, timestamp: item.timestamp }
      : { description: t('undo.actionIndex', { index }), commandType: 'unknown', timestamp: null };

    const action = mode === 'undo' ? undoTo : redoTo;
    enqueueAction({
      direction: mode,
      action: () => action(index),
      context,
      source: 'toolbar',
    });
    // Close dropdown immediately after clicking an item
    hardClose();
  }, [mode, undoTo, redoTo, enqueueAction, hardClose, items, t, reason]);

  // Handle keyboard navigation on trigger button
  const handleButtonKeyDown = useCallback(async (event: React.KeyboardEvent) => {
    if (isOpen && items.length > 0) {
      switch (event.key) {
        case 'ArrowDown': {
          event.preventDefault();
          const nextIndex = activeIndex < items.length - 1 ? activeIndex + 1 : 0;
          setActiveIndex(nextIndex);
          scrollActiveItemIntoView(nextIndex);
          return;
        }
        case 'ArrowUp': {
          event.preventDefault();
          const prevIndex = activeIndex > 0 ? activeIndex - 1 : items.length - 1;
          setActiveIndex(prevIndex);
          scrollActiveItemIntoView(prevIndex);
          return;
        }
        case 'Home': {
          event.preventDefault();
          setActiveIndex(0);
          scrollActiveItemIntoView(0);
          return;
        }
        case 'End': {
          event.preventDefault();
          const lastIndex = items.length - 1;
          setActiveIndex(lastIndex);
          scrollActiveItemIntoView(lastIndex);
          return;
        }
        case 'Enter': {
          event.preventDefault();
          const item = items[activeIndex];
          if (item && activeIndex >= 0 && activeIndex < items.length) {
            handleItemClick(item.index);
          }
          return;
        }
        case 'Escape': {
          event.preventDefault();
          hardClose();
          buttonRef.current?.focus();
          return;
        }
      }
    }

    // Arrow Down opens dropdown and focuses first item.
    // [#303] `hoverableWhenEmpty` lets it through while `disabled` too - that is the state

    // entry landed. The button still performs nothing; this only opens the panel.
    if (
      event.key === 'ArrowDown' &&
      !isOpen &&
      (!disabledRef.current)
    ) {
      event.preventDefault();
      // Fetch stack and open
      const stack = await fetchStack();
      // [#303] Mirror of the hover path in `openDropdown`, deliberately: an empty stack

      // cannot disagree about whether there is anything in it.
      if (stack.length > 0) {
        // Mark as keyboard navigation for focus management
        keyboardNavActiveRef.current = true;
        setIsOpen(true);
        if (stack.length > 0) {
          // Set first item as active after React renders (store timeout for cleanup)
          keyboardOpenTimeoutRef.current = setTimeout(() => {
            setActiveIndex(0);
            scrollActiveItemIntoView(0);
            keyboardOpenTimeoutRef.current = null;
          }, 0);
        }

        // anyway - it is not in `items`. The keyboard-open focus effect lands on it
        // instead; deferring the focus here as well raced that effect and lost, because a
        // `setTimeout(0)` scheduled before the commit can fire on either side of it.
      }
    }
  }, [
    isOpen,
    items,
    activeIndex,
    fetchStack,
    scrollActiveItemIntoView,
    handleItemClick,
    hardClose,
  ]);

  // Handle keyboard navigation when dropdown is open
  const handleDropdownKeyDown = useCallback((event: React.KeyboardEvent) => {
    // [#303] Only `isOpen` gates the whole handler. An open panel with an EMPTY list is a

    // `items.length === 0` made it a dead end: Escape did not close it, and the entry's
    // own Enter had to survive this handler untouched. Each list branch carries its own
    // emptiness guard instead, placed BEFORE `preventDefault` so a key this panel has no
    // list use for still reaches the focused entry.
    if (!isOpen) return;

    switch (event.key) {
      case 'ArrowDown': {
        if (items.length === 0) break;
        event.preventDefault();
        const nextIndex = activeIndex < items.length - 1 ? activeIndex + 1 : 0;
        setActiveIndex(nextIndex);
        scrollActiveItemIntoView(nextIndex);
        break;
      }
      case 'ArrowUp': {
        if (items.length === 0) break;
        event.preventDefault();
        const prevIndex = activeIndex > 0 ? activeIndex - 1 : items.length - 1;
        setActiveIndex(prevIndex);
        scrollActiveItemIntoView(prevIndex);
        break;
      }
      case 'Enter': {
        if (items.length === 0) break;
        event.preventDefault();
        const item = items[activeIndex];
        if (item && activeIndex >= 0 && activeIndex < items.length) {
          handleItemClick(item.index);
        }
        break;
      }
      case 'Escape': {
        event.preventDefault();
        hardClose();
        // Return focus to trigger button
        buttonRef.current?.focus();
        break;
      }
      case 'Home': {
        if (items.length === 0) break;
        event.preventDefault();
        setActiveIndex(0);
        scrollActiveItemIntoView(0);
        break;
      }
      case 'End': {
        if (items.length === 0) break;
        event.preventDefault();
        const lastIndex = items.length - 1;
        setActiveIndex(lastIndex);
        scrollActiveItemIntoView(lastIndex);
        break;
      }
    }
  }, [isOpen, items, activeIndex, handleItemClick, hardClose, scrollActiveItemIntoView]);

  // Handle button click - when dropdown is open, perform action and stay open; when closed, delegate to parent
  // Note: when open, we call store undo/redo directly (not onSingleAction) because we need the Promise
  // to chain refresh logic. onSingleAction is fire-and-forget and used only for the closed-dropdown path.
  const handleButtonClick = useCallback((event?: React.MouseEvent) => {
    if (disabledRef.current) {
      if (reason !== undefined) showBlockedNotice(reason);
      return;
    }
    // The chevron inside the trigger (`HISTORY_TOGGLE_ATTR`) reads as "show the
    // list": a click on it opens the history, never performs an undo (demo
    // finding I-11). An open list stays open, so a click that lands after the
    // hover already opened it does not close it again.
    if (event?.target instanceof Element && event.target.closest(`[${HISTORY_TOGGLE_ATTR}]`)) {
      if (isOpenRef.current) return;
      hoverTokenRef.current += 1;
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
        hoverTimeoutRef.current = null;
      }
      const token = hoverTokenRef.current;
      void fetchStack().then((stack) => {
        if (hoverTokenRef.current === token && !disabledRef.current && stack.length > 0) setIsOpen(true);
      });
      return;
    }
    // A table cell is still being edited (`keepCellEditOpen` left it open for
    // this click): that is what Undo takes back, not the edit before it.
    if (mode === 'undo' && cancelOpenCellEdit()) return;
    if (mode === 'undo' && takeBackStagedPaste()) {
      hardClose();
      return;
    }
    if (isOpenRef.current) {
      if (stepHeldPaste(mode)) return; // a paste held on screen comes first
      // Dropdown is open: perform single undo/redo and refresh (stay open)
      const action = mode === 'undo' ? undo : redo;
      enqueueAction({
        direction: mode,
        action: () => action(),
        resolveLatest: true,
        fallbackDescription: t('undo.singleAction'),
        source: 'toolbar',
      });
    } else {
      // Dropdown is not open: delegate to parent via onSingleAction (closed-only path)
      setSource('toolbar');
      hardClose();
      onSingleAction();
    }
  }, [mode, undo, redo, enqueueAction, onSingleAction, hardClose, t, fetchStack, reason]);

  // Close on Escape - use hardClose and return focus to button
  useEffect(() => {
    if (!isOpen) return;

    const handleEscape = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        const { activeDialog, screenOccupants } = useUIStore.getState();
        if (activeDialog || screenOccupants > 0) return;
        event.preventDefault();
        hardClose();
        // Return focus to trigger button for consistent behavior
        buttonRef.current?.focus();
      }
    };

    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('keydown', handleEscape);
    };
  }, [isOpen, hardClose]);

  // Handle Ctrl+Z/Y keyboard shortcuts when dropdown is open - perform action and stay open
  // Uses stopPropagation + preventDefault to prevent the global useKeyboardShortcuts handler
  // from also executing the action (which would cause double-undo/redo)
  useEffect(() => {
    if (!isOpen) return;

    const handleShortcut = (event: KeyboardEvent) => {
      // Honor a key already consumed (including by a sibling history dropdown if both
      // Undo and Redo menus are open via keyboard at the same time).
      if (event.defaultPrevented) {
        return;
      }
      // The held Ctrl+Z that just closed a table cell editor: the table swallows it.
      if (isHeldUndoRepeat(event)) return;

      // Don't intercept when focus is in a text input - let native text undo/redo work
      if (
        event.target instanceof HTMLInputElement ||
        event.target instanceof HTMLTextAreaElement ||
        event.target instanceof HTMLSelectElement ||
        (event.target instanceof HTMLElement && event.target.isContentEditable)
      ) {
        return;
      }

      const { activeDialog, screenOccupants, appMode, placementMode } = useUIStore.getState();
      // Never intercept or dispatch behind a modal dialog or screen occupant (e.g., an open error dialog).
      if (activeDialog || screenOccupants > 0) {
        return;
      }

      const normalizedKey = parseKeyEvent(event);
      if (!normalizedKey || normalizedKey === 'Ctrl' || normalizedKey === 'Alt' || normalizedKey === 'Shift') {
        return;
      }

      const shortcuts = useProjectStore.getState().config?.shortcuts;
      const undoBindings = Array.isArray(shortcuts?.undo) ? shortcuts.undo : defaultConfig.shortcuts.undo;
      const redoBindings = Array.isArray(shortcuts?.redo) ? shortcuts.redo : defaultConfig.shortcuts.redo;
      const matches = (bindings: string[]): boolean =>
        bindings.some((binding) => normalizeShortcut(binding) === normalizedKey);

      const actionDirection: HistoryDirection | null = matches(undoBindings)
        ? 'undo'
        : matches(redoBindings)
          ? 'redo'
          : null;

      if (actionDirection) {
        // Prevent both the global keyboard shortcut handler and any sibling open
        // history dropdown capture listener on document from also firing.
        event.stopImmediatePropagation();
        event.preventDefault();

        if (stepHeldPaste(actionDirection)) return; // a paste held on screen comes first
        if (appMode !== 'survey' || placementMode !== null) return;
        if (notifyIfFileReadOnly()) return;
        if (disabledRef.current) {
          if (reason !== undefined) showBlockedNotice(reason);
          hardClose();
          return;
        }

        // Check availability in the requested direction before dispatch.
        // When the requested stack is empty (e.g. Ctrl+Y while the Undo menu is
        // open with nothing to redo), stay open and do nothing - no command, no error.
        const { canUndo: canUndoNow, canRedo: canRedoNow } = useProjectStore.getState();
        const canPerform = actionDirection === 'undo' ? canUndoNow : canRedoNow;
        if (!canPerform) return;

        // If the open panel has no loaded items for its own direction, do not dispatch.
        if (actionDirection === mode && itemsRef.current.length === 0) return;

        const action = actionDirection === 'undo' ? undo : redo;
        enqueueAction({
          direction: actionDirection,
          action: () => action(),
          resolveLatest: true,
          fallbackDescription: t('undo.keyboardAction'),
          source: 'keyboard',
        });
      }
    };

    // Use capture phase to intercept before global handler
    document.addEventListener('keydown', handleShortcut, true);
    return () => {
      document.removeEventListener('keydown', handleShortcut, true);
    };
  }, [isOpen, mode, undo, redo, enqueueAction, t, reason, hardClose]);

  // Close on outside mousedown / external scroll / resize via the shared hook.
  // The whole layer (trigger + absolutely-positioned dropdown) lives inside
  // containerRef, so that's the single "inside" element; the inner undo-history
  // list (scrollContainerRef) is the scroll-safe surface so paging through
  // history doesn't dismiss.
  useDismissableLayer({
    open: isOpen,
    onDismiss: hardClose,
    contains: [containerRef],
    scrollSafe: [scrollContainerRef],
    exclusive: true,
    trigger: buttonRef,
  });

  // Cleanup timeouts on unmount
  useEffect(() => {
    return () => {
      if (hoverTimeoutRef.current) {
        clearTimeout(hoverTimeoutRef.current);
      }
      if (leaveTimeoutRef.current) {
        clearTimeout(leaveTimeoutRef.current);
      }
      if (keyboardOpenTimeoutRef.current) {
        clearTimeout(keyboardOpenTimeoutRef.current);
      }
    };
  }, []);

  // Focus dropdown when opened via keyboard (only when keyboardNavActiveRef is true)
  useEffect(() => {
    if (!isOpen || !keyboardNavActiveRef.current) return;

    // the container would otherwise hold - the panel is otherwise a place the keyboard can
    // enter and find nothing. Landing here rather than in a deferred callback is what
    // makes it deterministic: this runs after the commit that rendered the entry.
    const landing = dropdownRef.current;
    if (landing) {
      landing.focus();
      // Clear the flag after focusing to prevent re-focusing on hover state changes
      keyboardNavActiveRef.current = false;
    }
  }, [isOpen, items]);

  // Close the open dropdown if its stack drains, its trigger becomes disabled
  // (e.g. read-only file or placement mode), or a different project opens, so an
  // empty or stale panel never dangles beneath a disabled trigger button.
  const canUndoOrRedo = mode === 'undo' ? canUndo : canRedo;
  useEffect(() => {
    if (!isOpen) {
      openGenerationAtOpenRef.current = null;
      return;
    }
    if (openGenerationAtOpenRef.current === null) {
      openGenerationAtOpenRef.current = projectOpenGeneration;
    } else if (openGenerationAtOpenRef.current !== projectOpenGeneration) {
      hardClose();
      return;
    }
    if (disabled || (!isActionInProgressRef.current && !canUndoOrRedo)) {
      hardClose();
    }
  }, [isOpen, canUndoOrRedo, disabled, projectOpenGeneration, hardClose]);

  // Get the active item ID for aria-activedescendant
  const activeItemId = activeIndex >= 0 && items[activeIndex]
    ? `${menuId}-item-${activeIndex}`
    : undefined;

  // A read-only file's reason (V-5): the button stays reachable by the
  // pointer (`aria-disabled`), so the reason can show and a click can say it.
  const explained = disabled && reason !== undefined;
  // Tie chevron visibility directly to the button's active state so history is
  // never advertised when disabled (empty stack, placement mode, or read-only).
  const chevronVisible = !disabled;
  const button = (
    <button
      ref={buttonRef}
      onClick={handleButtonClick}
      onKeyDown={handleButtonKeyDown}

      // entry reachable by mouse only - the panel behind it had no keyboard route at

      // The button performs nothing either way: `handleButtonClick` still returns on
      // `disabledRef`, and the styling below stays keyed on the ORIGINAL `disabled` so
      // it reads inert.
      //
      // The accepted cost is a tab stop that can open a panel with nothing in it (the

      // worse deal: the toolbar passes it as `!placementModeActive`, so it is true on a
      // LOCAL project too, and there the panel can never open - a tab stop that does

      // `openDropdown` opens on, which keeps focusable and can-open the same set.
      disabled={explained ? undefined : disabled}
      aria-disabled={explained ? true : undefined}
      aria-label={ariaLabel}
      aria-expanded={isOpen}
      aria-haspopup="menu"
      aria-controls={isOpen ? `${menuId}-menu` : undefined}
      className={`
        inline-flex items-stretch text-sm rounded transition-colors
        ${chevronTestId ? '' : (compact ? 'px-1.5 py-1' : 'px-3 py-1.5')}
        ${disabled
          ? 'opacity-50 cursor-not-allowed'
          : 'bg-background hover:bg-background-80'
        }
      `}
      data-testid={testId}
    >
      {chevronTestId ? (
        <>
          <span className={`inline-flex items-center ${compact ? 'pl-1.5 pr-1 py-1' : 'pl-2.5 pr-1.5 py-1.5'}`}>
            {children}
          </span>
          {/* Always occupy the chevron slot so toggling availability, placement
              mode, or read-only status never changes button width (which would
              re-trigger carousel-fit compaction). Because the outer button has
              no padding, this segment stretches full button height and flush to
              the right edge with zero dead margin. */}
          <span
            className={`inline-flex items-center justify-center self-stretch text-[10px] rounded-r transition-colors ${
              compact ? 'px-1' : 'px-1.5'
            } ${
              chevronVisible
                ? 'opacity-60 hover:opacity-100 hover:bg-button-secondary-hover'
                : 'invisible pointer-events-none'
            }`}
            aria-hidden="true"
            title={chevronVisible ? (mode === 'undo' ? t('undo.history.undo') : t('undo.history.redo')) : undefined}
            data-testid={chevronTestId}
            {...(chevronVisible ? { [HISTORY_TOGGLE_ATTR]: '' } : {})}
          >
            <ChevronDownIcon size={10} />
          </span>
        </>
      ) : (
        children
      )}
    </button>
  );

  return (
    <div
      ref={containerRef}
      className="relative"
      onMouseEnter={openDropdown}
      onMouseLeave={closeDropdown}
      onMouseDown={mode === 'undo' ? keepCellEditOpen : undefined}
    >
      {explained ? (
        <DisabledReason reason={reason} placement="below" testId={`${testId}-reason`}>
          {button}
        </DisabledReason>
      ) : (
        button
      )}

      {isOpen && (
        <div
          ref={dropdownRef}
          id={`${menuId}-menu`}
          className="absolute left-0 top-full mt-1 w-72 bg-panel border border-border rounded-lg shadow-lg z-50"
          role="menu"
          aria-activedescendant={activeItemId}
          data-dropdown-open={hasModalOverlay ? undefined : ''}
          data-testid={`${testId}-dropdown`}
          onMouseEnter={cancelClose}
          onKeyDown={handleDropdownKeyDown}
          tabIndex={-1}
        >
          <div className="px-3 py-2 text-xs font-medium text-text-secondary uppercase tracking-wide border-b border-border">
            {mode === 'undo' ? t('undo.history.undo') : t('undo.history.redo')}
          </div>

          {/* Loading indicator shown at top of dropdown during action */}
          {isActionInProgress && (
            <div
              className="flex items-center justify-center gap-2 px-3 py-1.5 border-b border-border"
              data-testid={`${testId}-loading`}
            >
              <div className="w-4 h-4 border-2 border-accent border-t-transparent rounded-full animate-spin" />
              <span className="text-xs text-text-secondary">{t('undo.processing')}</span>
            </div>
          )}

          <div
            ref={scrollContainerRef}
            className="overflow-y-auto undo-history-scrollable"
            style={{
              // Fixed height for 5 items (~44px each = 220px)
              // Uses height (not maxHeight) to maintain size even with fewer items
              height: '220px',
            }}
          >
            {items.length === 0 ? (
              <div className="px-3 py-4 text-center text-text-secondary text-sm">
                {t('undo.history.empty', { mode: modeLabel })}
              </div>
            ) : (
              items.map((item, idx) => {
                // Keyboard nav takes precedence; otherwise use hover highlight
                const isKeyboardActive = idx === activeIndex;
                const isHoverActive = idx === hoverIndex;
                const isHighlighted = isKeyboardActive || isHoverActive;
                return (
                  <button
                    key={item.index}
                    id={`${menuId}-item-${idx}`}
                    role="menuitem"
                    onClick={() => handleItemClick(item.index)}
                    onMouseEnter={(e) => {
                      handleItemHover(item, e);
                      // Update hover index for visual highlight (does not affect keyboard nav)
                      setHoverIndex(idx);
                    }}
                    onMouseLeave={() => {
                      handleItemLeave();
                      setHoverIndex(-1);
                    }}
                    className={`
                      w-full px-3 py-1.5 flex items-center gap-2 transition-colors text-left
                      ${isHighlighted ? 'bg-background-50' : 'hover:bg-background-50'}
                      ${isActionInProgress ? 'opacity-50' : ''}
                    `}
                    data-testid={`${testId}-item-${item.index}`}
                    tabIndex={-1}
                  >
                    {/* Icon */}
                    <span className="w-5 h-5 flex items-center justify-center text-sm shrink-0">
                      {getCommandIcon(item.commandType)}
                    </span>

                    {/* Description and timestamp */}
                    <div className="flex-1 min-w-0">
                      {/* The names the label says are prose pills (RS-PROSE,
                          `descriptionParts`); the tooltip stays plain. */}
                      <div
                        className={HISTORY_ROW_CLASS}
                        title={item.description}
                        data-testid={`${testId}-description-${item.index}`}
                      >
                        <BackendProse text={item.description} parts={item.descriptionParts} />
                      </div>
                      <div className="text-xs text-text-secondary">
                        {formatTimestamp(item.timestamp, t)}
                      </div>
                    </div>
                  </button>
                );
              })
            )}
          </div>

        </div>
      )}

      {/* Detail preview popup - rendered via portal */}
      {hoveredItem && hoveredItemRect && dropdownRect && (
        <DetailPreviewPopup
          previewData={hoveredItem.previewData}
          anchorRect={hoveredItemRect}
          dropdownRect={dropdownRect}
          commandType={hoveredItem.commandType}
        />
      )}

      {/* ARIA live region for announcing remaining action count */}
      <span
        role="status"
        aria-live="polite"
        aria-atomic="true"
        className="sr-only"
        data-testid={`${testId}-announcement`}
      >
        {announcement}
      </span>

      {/* CSS for auto-hide scrollbar and preview animation */}
      <style>{`
        .undo-history-scrollable {
          scrollbar-width: thin;
          scrollbar-color: transparent transparent;
        }
        .undo-history-scrollable:hover {
          scrollbar-color: var(--color-border) transparent;
        }
        .undo-history-scrollable::-webkit-scrollbar {
          width: 6px;
        }
        .undo-history-scrollable::-webkit-scrollbar-track {
          background: transparent;
        }
        .undo-history-scrollable::-webkit-scrollbar-thumb {
          background-color: transparent;
          border-radius: 3px;
        }
        .undo-history-scrollable:hover::-webkit-scrollbar-thumb {
          background-color: var(--color-border);
        }

        /* Detail preview popup fade-in animation */
        @keyframes previewFadeIn {
          from {
            opacity: 0;
          }
          to {
            opacity: 1;
          }
        }
        .detail-preview-popup {
          animation: previewFadeIn 150ms ease-out;
        }
        /* Respect prefers-reduced-motion */
        @media (prefers-reduced-motion: reduce) {
          .detail-preview-popup {
            animation: none;
          }
        }
      `}</style>
    </div>
  );
}
