/**
 * The one-click station actions that used to skip a dialog (RS 7, U-P2-7):
 * the Station details' "Also on" detach button, the context menu's Remove
 * Closure on a station with one closure, the Closures section's remove button
 * and the warning resolution's remove. Each asks the backend's preview first
 * and opens its dialog whenever something comes back (an archived station,
 * the line's own station, a closure's hidden end) or a name would repeat, so
 * nothing the user sees changes name unasked; otherwise it acts at once, as
 * before.
 */
import i18n from '../i18n';
import { useProjectStore } from '../store/projectStore';
import { useUIStore } from '../store/uiStore';
import { isEditingBlockedNow } from '../hooks/useEditingBlocked';
import { currentIdentityLabels } from '../hooks/useIdentityLabels';
import type { LoopClosure, Station, StationRef } from '../types/project';
import type { DetachLinePreview } from '../types/ipc/DetachLinePreview';
import type { RemoveClosureNaming } from '../types/ipc/RemoveClosureNaming';
import { sameClosureId, type ClosureId } from './closures';
import { findStation } from './findStation';
import { invokeIpc } from './ipc';
import { projectIdentityKey } from './projectIdentity';
import { TOAST_KEYS } from './toastKeys';

function sameStationRef(a: StationRef, b: StationRef): boolean {
  return a.line_id === b.line_id && a.station_index === b.station_index;
}

/**
 * Resolve the opposite endpoint of a loop closure relative to `anchorStation`.
 * Never returns `anchorStation` itself as its own partner.
 */
function resolveClosurePartner(
  closure: LoopClosure | undefined,
  anchorStation: StationRef | undefined,
  closureId: ClosureId,
  stations: readonly Station[],
  archivedSlot: StationRef | undefined,
): StationRef | undefined {
  if (!anchorStation) return undefined;
  if (closure) {
    if (sameStationRef(closure.station_a, anchorStation)) return closure.station_b;
    if (sameStationRef(closure.station_b, anchorStation)) return closure.station_a;
    // Anchor is another slot of a junction merged with one of the closure's ends.
    const anchorEntry = findStation(stations, anchorStation.line_id, anchorStation.station_index);
    if (anchorEntry?.merged_with?.some((m) => sameStationRef(m, closure.station_a))) {
      return closure.station_b;
    }
    if (anchorEntry?.merged_with?.some((m) => sameStationRef(m, closure.station_b))) {
      return closure.station_a;
    }
    return closure.station_a;
  }
  const anchorEntry = findStation(stations, anchorStation.line_id, anchorStation.station_index);
  const fromStation =
    anchorEntry?.closures_with?.find(
      (c) => !c.is_transitive && sameClosureId(c.closure_id, closureId) && !sameStationRef(c.station_ref, anchorStation),
    ) ??
    anchorEntry?.closures_with?.find(
      (c) => sameClosureId(c.closure_id, closureId) && !sameStationRef(c.station_ref, anchorStation),
    );
  if (fromStation) return fromStation.station_ref;
  if (archivedSlot && !sameStationRef(archivedSlot, anchorStation)) return archivedSlot;
  return undefined;
}

/** What a one-click action did: acted, opened its dialog, or failed. */
export type AskingOutcome = 'done' | 'asked' | 'failed';

/**
 * Whether editing became blocked while the preview was out (review finding
 * ui-5): a mode switch to Plan or Export, the Closures Computed View, or a
 * file turning read-only. The app-mode gate has no backend backstop, so the
 * action re-checks after its round trip, says why it did nothing, and fails.
 */
function blockedAfterPreview(): boolean {
  if (!isEditingBlockedNow()) return false;
  useUIStore.getState().showToast(i18n.t('dialogs.keptStations.editingDisabled'), TOAST_KEYS.EDIT_DISABLED, 'warning');
  return true;
}

/** Whether a detach must ask before running: something comes back, other lines
 *  come off with it or keep another station, a line at the junction shows a
 *  different identity afterwards, a station elsewhere changes what it shows, a
 *  comment becomes hidden, or a name would repeat. */
export function detachNeedsDialog(
  preview: DetachLinePreview,
  currentShown?: { id: number; name: string },
): boolean {
  const stayingLines = (preview.lines ?? []).filter((r) => !r.comes_off);
  const stayingLineIds = new Set(stayingLines.map((r) => r.line_id));
  const stayingChanges = stayingLines.some(
    (r) =>
      r.joined_with.some((id) => !stayingLineIds.has(id)) ||
      (currentShown !== undefined && (r.station_id !== currentShown.id || r.name !== currentShown.name)),
  );
  const detachingRedirected = (preview.lines ?? []).some(
    (r) =>
      r.comes_off &&
      (r.station_id !== preview.station_id ||
        r.joined_with.length > 0 ||
        (currentShown !== undefined && r.name !== currentShown.name)),
  );
  return (
    preview.restored ||
    preview.kept ||
    (preview.together ?? []).length > 0 ||
    (preview.rest_choices ?? []).length > 1 ||
    preview.shown_before !== undefined ||
    stayingChanges ||
    detachingRedirected ||
    (preview.shown_elsewhere ?? []).length > 0 ||
    (preview.comments_hidden ?? []).length > 0 ||
    (preview.collisions ?? []).length > 0
  );
}

/** Whether a closure removal must be asked: its hidden end comes back, or a
 *  name would repeat. */
export function removalNeedsDialog(naming: RemoveClosureNaming): boolean {
  return naming.comes_back !== undefined || (naming.collisions ?? []).length > 0;
}

/**
 * Detach `partner`'s line from the station at `stationRef` (any two slots of
 * one station are a pair; the pair form detaches the partner's line), or open
 * Detach Line from Station on that line when the preview says it must ask. A
 * preview that fails detaches at once: the command reports its own refusal.
 */
export async function detachLineAsking(
  stationRef: StationRef,
  partner: StationRef,
  mergedStations: readonly StationRef[],
): Promise<AskingOutcome> {
  const preview = await Promise.resolve()
    .then(() =>
      invokeIpc<DetachLinePreview>(
        'preview_detach_line',
        { stationRef, lineId: partner.line_id },
        { purpose: 'preview detach line' },
      ),
    )
    .catch(() => null);
  if (blockedAfterPreview()) return 'failed';
  const labels = currentIdentityLabels();
  const shownId = labels.shownStationId(stationRef);
  const currentShown = shownId !== null ? { id: shownId, name: labels.stationName(stationRef) } : undefined;
  if (preview && detachNeedsDialog(preview, currentShown)) {
    useUIStore.getState().openDialog('unmerge-stations', {
      stationRef,
      mergedStations: [...mergedStations],
      chosenLine: partner.line_id,
    });
    return 'asked';
  }
  const result = await useProjectStore.getState().unmergeStationPair(stationRef, partner);
  return result.success ? 'done' : 'failed';
}

/**
 * Remove loop closure `closureId`, or open Remove Closure on it when the
 * preview says it must ask. `anchor` is the station the user acted on (the
 * dialog names the closure by its other end); without one, the closure's
 * first end. A preview that fails removes at once.
 */
export async function removeClosureAsking(closureId: bigint, anchor?: StationRef): Promise<AskingOutcome> {
  const projectKey = projectIdentityKey(useProjectStore.getState().project);
  const naming = await Promise.resolve()
    .then(() =>
      invokeIpc<RemoveClosureNaming>(
        'preview_remove_loop_closure',
        { closureId: Number(closureId) },
        { purpose: 'preview remove loop closure' },
      ),
    )
    .catch(() => null);
  if (projectIdentityKey(useProjectStore.getState().project) !== projectKey) return 'failed';
  if (blockedAfterPreview()) return 'failed';
  if (naming && removalNeedsDialog(naming)) {
    const state = useProjectStore.getState();
    const closure = state.project?.loop_closures?.find((c) => sameClosureId(c.id, closureId));
    const anchorStation = anchor ?? closure?.station_a ?? naming.archived_slot;
    const other = resolveClosurePartner(
      closure,
      anchorStation,
      closureId,
      state.stations ?? [],
      naming.archived_slot,
    );
    if (anchorStation && other) {
      useUIStore.getState().openDialog('remove-closure', {
        anchorStation,
        closures: [{ closureId, stationRef: other }],
      });
      return 'asked';
    }
    if (anchorStation) {
      useUIStore.getState().openDialog('remove-closure', {
        anchorStation,
        closures: [],
      });
      return 'asked';
    }
    return 'failed';
  }
  const result = await useProjectStore.getState().removeLoopClosure(closureId);
  return result.success ? 'done' : 'failed';
}
