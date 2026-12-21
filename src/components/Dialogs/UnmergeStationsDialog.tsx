import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import type { TFunction } from 'i18next';
import { useShallow } from 'zustand/react/shallow';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { findStation } from '../../utils/findStation';
import { getErrorMessage, invokeIpc } from '../../utils/ipc';
import { projectIdentityKey } from '../../utils/projectIdentity';
import type { StationRef } from '../../types/project';
import type { DetachLinePreview, DetachLineResult } from '../../types/ipc.generated';
import type { ArchivedStation } from '../../types/ipc/ArchivedStation';
import type { NameCollision } from '../../types/ipc/NameCollision';
import type { ShownElsewhere as ShownElsewhereEntry } from '../../types/ipc/ShownElsewhere';
import type { StationIdentity } from '../../types/ipc/StationIdentity';
import { useIdentityLabels } from '../../hooks/useIdentityLabels';
import { useEditingBlocked, isEditingBlockedNow } from '../../hooks/useEditingBlocked';
import { listNames } from '../../utils/listNames';
import { EntityBlob } from '../common/EntityBlob';
import { Prose } from '../common/Prose';
import { proseToPlain, proseValue } from '../../utils/prose';
import { Button } from '../common/Button';
import { DialogWrapper } from './DialogWrapper';
import { trackDialogComplete } from '../../utils/telemetry';
import { displayStationName } from '../../utils/formatters';
import {
  answeredName,
  CollisionRows,
  HiddenComments,
  HomeIdentityPill,
  renamesFromAnswers,
  renamesProblem,
  recordIdentity,
  StickyDialogFooter,
  useCollisionAnswers,
} from './keptStationParts';
import { useKeptProse, type KeptProse } from './keptStationProse';

/** A station's name as a detach shows it: after the chosen answers. */
type NameOf = (id: number, fallback: string) => string;

/** The record's own name before any letter the dialog's answers give: a
 *  collision names it as it is, else the preview's name. */
function ownNameOf(id: number, fallback: string, collisions: readonly NameCollision[] | undefined): string {
  for (const collision of collisions ?? []) {
    for (const suggestion of [collision.letter, collision.alternative]) {
      if (suggestion.station.id === id) return suggestion.station.name;
    }
  }
  return fallback;
}

/**
 * Whether a station on `lines` already carries a letter after `name`
 * (`0a`, `0b`): a name that took a letter earlier because of the station
 * that comes back, which the dialog's note is about (RS-FX6, P3-13). Without
 * one, the note says nothing true and is left out.
 */
export function letterTakenEarlier(
  name: string,
  lines: readonly number[],
  lineStationNames: (lineId: number) => readonly string[],
): boolean {
  if (name === '') return false;
  return lines.some((line) =>
    lineStationNames(line).some(
      (other) => other.length > name.length && other.startsWith(name) && /^[a-z]+$/.test(other.slice(name.length)),
    ),
  );
}

/** A station that moves inside the one that comes back: shown directly
 *  inside it, with the stations still archived inside `record` (any depth). */
export interface InsideRow {
  record: ArchivedStation;
  inner: ArchivedStation[];
}

/** Every station the station that comes back (`id`) keeps inside it
 *  (RS-FX4), each of which a second Detach gives back, as the backend moves
 *  them: `id`'s whole subtree, and, when the detached line keeps the
 *  junction (RS 4.2 case 2), every record but the junction's own history,
 *  since they go with the lines that come off (RS-FX8, N7). One row per
 *  station directly inside the one that comes back (a record directly under
 *  `id` comes up to it), naming the stations nested inside it (RS-FX9: the
 *  nested ones move too, and picking North / 9 left Side / 7, archived in
 *  Side / 0, unsaid). History records are never named: nothing brings them
 *  back. */
export function recordsInside(
  records: readonly ArchivedStation[] | undefined,
  id: number,
  kept = false,
): InsideRow[] {
  const list = records ?? [];
  const byId = new Map(list.map((r) => [r.id, r] as const));
  // The record each one is under once `id` comes back: `id`'s own records
  // come up to it (undefined), the others keep their owners.
  const ownerOf = (r: ArchivedStation): number | undefined => (r.into === id ? undefined : r.into);
  // Whether `r` is inside `id`'s subtree (bounded: a cycle is no member).
  const underId = (r: ArchivedStation): boolean => {
    let at: ArchivedStation | undefined = r;
    for (let steps = 0; at && steps <= list.length; steps++) {
      if (at.into === id) return true;
      at = at.into === undefined ? undefined : byId.get(at.into);
    }
    return false;
  };
  const moves = (r: ArchivedStation): boolean =>
    r.id !== id && (kept ? !(r.into === undefined && r.lines.length === 0) : underId(r));
  const moved = list.filter(moves);
  // The top of each moved record's chain among the moved, bounded.
  const topOf = (r: ArchivedStation): ArchivedStation | undefined => {
    let at = r;
    for (let steps = 0; steps <= list.length; steps++) {
      const owner = ownerOf(at);
      if (owner === undefined) return at;
      const next = byId.get(owner);
      if (!next || !moves(next)) return at;
      at = next;
    }
    return undefined;
  };
  const rows: InsideRow[] = moved
    .filter((r) => ownerOf(r) === undefined && r.lines.length > 0)
    .map((record) => ({ record, inner: [] }));
  const rowOf = new Map(rows.map((row) => [row.record.id, row] as const));
  for (const r of moved) {
    if (ownerOf(r) === undefined || r.lines.length === 0) continue;
    const top = topOf(r);
    if (top) rowOf.get(top.id)?.inner.push(r);
  }
  return rows;
}

function stationRefKey(ref: StationRef): string {
  return `${ref.line_id}:${ref.station_index}`;
}

function sameStationRef(a: StationRef, b: StationRef): boolean {
  return a.line_id === b.line_id && a.station_index === b.station_index;
}

/** Whether detaching `ref`'s line gives it back the station it had before a
 *  merge, while the other lines keep the junction: a line that is NOT the
 *  junction's owner (the owner shows it by its own name, so detaching it
 *  either mints a new Station ID or, `kept`, keeps the station on it). */
function comesOffAlone(ref: StationRef, previews: ReadonlyMap<number, DetachLinePreview>): boolean {
  const preview = previews.get(ref.line_id);
  return preview?.restored === true && !preview.kept;
}

/**
 * The slot to preselect (demo findings I-7, V-1): the likely intent is a line
 * that is NOT the junction's owner, which comes off alone with its own station
 * back ({@link comesOffAlone}). So the clicked one (`slots[0]`) when it is such
 * a line, else the first other line that is, else the clicked one. A clicked
 * owner that keeps the junction (`kept`: every other line comes off with it,
 * on a hub together) is no longer preselected when another line can come off
 * alone. While the previews are still out, or when none says, the clicked one.
 * A two-line junction whose result does not depend on the choice offers none
 * ({@link sameDetachResult}).
 */
export function defaultDetachSlot(
  slots: StationRef[],
  previews: ReadonlyMap<number, DetachLinePreview>,
): StationRef | undefined {
  const [clicked, ...others] = slots;
  if (!clicked || !previews.has(clicked.line_id) || comesOffAlone(clicked, previews)) return clicked;
  return others.find((ref) => comesOffAlone(ref, previews)) ?? clicked;
}

/** The preview's per-line results in the order the dialog lists them: the
 *  lines that come off first, then those that stay, each in slot order. */
export function orderedResults(preview: DetachLinePreview): DetachLineResult[] {
  return [...preview.lines.filter((r) => r.comes_off), ...preview.lines.filter((r) => !r.comes_off)];
}

/** What a detach does when it does not depend on the line chosen. */
export interface SameDetachResult {
  /** The slot of the line that comes off: it gets back `preview`'s station. */
  off: StationRef;
  /** The slot of the line that keeps the junction. */
  keeper: StationRef;
  preview: DetachLinePreview;
}

function sameLineResults(
  a: readonly DetachLineResult[] | undefined,
  b: readonly DetachLineResult[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  const byLine = new Map(lb.map((r) => [r.line_id, r] as const));
  return la.every((ra) => {
    const rb = byLine.get(ra.line_id);
    if (!rb) return false;
    return (
      ra.station_id === rb.station_id &&
      ra.name === rb.name &&
      ra.comes_off === rb.comes_off &&
      ra.joined_with.length === rb.joined_with.length &&
      ra.joined_with.every((id, i) => id === rb.joined_with[i])
    );
  });
}

function sameShownElsewhere(
  a: readonly ShownElsewhereEntry[] | undefined,
  b: readonly ShownElsewhereEntry[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  return la.every((ea, i) => {
    const eb = lb[i]!;
    return (
      ea.station.line_id === eb.station.line_id &&
      ea.station.station_index === eb.station.station_index &&
      ea.before.id === eb.before.id &&
      ea.before.name === eb.before.name &&
      ea.before.home_line === eb.before.home_line &&
      ea.after.id === eb.after.id &&
      ea.after.name === eb.after.name &&
      ea.after.home_line === eb.after.home_line
    );
  });
}

function sameHiddenComments(
  a: readonly StationIdentity[] | undefined,
  b: readonly StationIdentity[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  return la.every((ha, i) => {
    const hb = lb[i]!;
    return (
      ha.id === hb.id &&
      ha.name === hb.name &&
      ha.home_line === hb.home_line &&
      (ha.comment ?? '') === (hb.comment ?? '')
    );
  });
}

function sameCollisions(
  a: readonly NameCollision[] | undefined,
  b: readonly NameCollision[] | undefined,
): boolean {
  const la = a ?? [];
  const lb = b ?? [];
  if (la.length !== lb.length) return false;
  return la.every((ca, i) => {
    const cb = lb[i]!;
    return (
      ca.line_id === cb.line_id &&
      ca.name === cb.name &&
      ca.letter.station.id === cb.letter.station.id &&
      ca.letter.to === cb.letter.to &&
      ca.alternative.station.id === cb.alternative.station.id &&
      ca.alternative.to === cb.alternative.to
    );
  });
}

/**
 * On a junction of two lines where one line keeps the station when detached
 * (`kept`: an archived station names every other line) and the other gets back
 * exactly the station the keeper's preview names (with the same per-line
 * outcomes, remote identity changes, hidden comments, and collisions), both
 * choices give the same result: the keeper stays on the junction and the other
 * line comes off with its own station back. Then there is nothing to choose,
 * and two radio rows that read as different actions mislead. `null` while a
 * preview is out, or when the choice changes the result.
 */
export function sameDetachResult(
  slots: StationRef[],
  previews: ReadonlyMap<number, DetachLinePreview>,
): SameDetachResult | null {
  const [a, b] = slots;
  if (slots.length !== 2 || !a || !b || a.line_id === b.line_id) return null;
  const either = (keeper: StationRef, off: StationRef): SameDetachResult | null => {
    const kept = previews.get(keeper.line_id);
    const back = previews.get(off.line_id);
    if (!kept?.kept || !back || back.kept || !back.restored) return null;
    if (back.name !== kept.name || back.station_id !== kept.station_id) return null;
    if (!sameLineResults(kept.lines, back.lines)) return null;
    if (!sameShownElsewhere(kept.shown_elsewhere, back.shown_elsewhere)) return null;
    if (!sameHiddenComments(kept.comments_hidden, back.comments_hidden)) return null;
    if (!sameCollisions(kept.collisions, back.collisions)) return null;
    // Without a sweep promotion joining or redirecting a line, a single loop
    // closure can only make BOTH choices report `shown_before` when `via` is
    // absent and the two choices move the closure to opposite lines.
    const promoted = (back.lines ?? []).some(
      (r) => r.joined_with.length > 0 || (r.comes_off && r.station_id !== back.station_id),
    );
    if (kept.shown_before !== undefined && back.shown_before !== undefined && !promoted) return null;
    return { off, keeper, preview: back };
  };
  return either(a, b) ?? either(b, a);
}

/**
 * Detach a line from a station several lines share (plan 5.2; the dialog kept
 * its `unmerge-stations` name for telemetry). Demo finding V-1: the choice is
 * worded as what comes off (the row of a line that keeps the junction reads
 * "Far Room and Upstream, together (Main Line keeps this station)", so the
 * history, which names the lines that come off, names what the user picked),
 * and under it the dialog lists what every line ends up with, name and
 * Station ID, from the backend's per-line preview: lines that come off
 * together stay joined on ONE station, so a line among them whose own station
 * is another archived station keeps that one archived inside it, and the
 * dialog says so.
 *
 * On the station graph a merge is ONE station that two or more lines pass. The
 * user picks which line leaves it: that line gets its own station at the same
 * place (no comment), and the datums and closures attached through it go
 * along; the other lines stay joined. A line an archived station names gets
 * that station back whole (RS 4.2: Station ID, name, comment, with the lines
 * and the stations archived inside it); a native line beside another native
 * line gets a new station with the junction's name. When archived stations
 * name every other line, the chosen line keeps the junction and the others
 * get back one archived station, the one the picker chooses (I-1). The dialog says which, from the
 * backend's `preview_detach_line` (review finding UX-4), asked for every line
 * when the dialog opens. The clicked slot's line is listed first. It is
 * preselected unless it is the junction's owner (detaching it would give it a
 * NEW Station ID, or keep the junction on it while the others come off) and
 * another line would come off alone with its own station back: that line is
 * then the likely intent and preselected (demo findings I-7, V-1). When the
 * chosen line gets its station back, the dialog says which comment comes
 * back with it (an archived station keeps its own). Its own line detaches with
 * `unmerge_stations(slot)`; another line with `unmerge_station_pair(slot,
 * other)`, which detaches the PARTNER's line. When the choice does not change
 * the result ({@link sameDetachResult}: two lines, one keeps the junction and
 * the other gets its own station back) the dialog offers no choice: one
 * sentence says which line comes off and what it gets back, and Detach
 * detaches that line, so the history names it too (demo finding N-2). For any
 * junction the dialog waits for the previews before showing options or enabling
 * Detach, so a two-line junction never flashes a choice and a three-or-more
 * line junction never preselects the wrong line or commits before collisions
 * and consequences arrive. If a line's preview fails, the dialog explains why,
 * offers Retry, and keeps Detach disabled for that line.
 */
const EMPTY_PREVIEWS: ReadonlyMap<number, DetachLinePreview> = new Map();
const EMPTY_PREVIEW_ERRORS: ReadonlyMap<number, string> = new Map();

export default function UnmergeStationsDialog() {
  const { t } = useTranslation();
  const { closeDialog, dialogData } = useUIStore(
    useShallow((s) => ({ closeDialog: s.closeDialog, dialogData: s.dialogData })),
  );
  const { stations, unmergeStations, unmergeStationPair } = useProjectStore(
    useShallow((s) => ({
      stations: s.stations,
      unmergeStations: s.unmergeStations,
      unmergeStationPair: s.unmergeStationPair,
    })),
  );
  const projectKey = useProjectStore((s) => projectIdentityKey(s.project));
  const labels = useIdentityLabels();
  const prose = useKeptProse();
  const editingBlocked = useEditingBlocked();

  const stationRef = dialogData.stationRef as StationRef | undefined;
  const mergedStationsFromDialog = dialogData.mergedStations as StationRef[] | undefined;
  // The line the user already chose (the "Also on" detach button, the
  // rename prompt's "Detach Side"): preselected, the default never moves it.
  const chosenLine = typeof dialogData.chosenLine === 'number' ? dialogData.chosenLine : undefined;

  /** Every slot of the station: the clicked one first, then the other lines through it. */
  const slots = useMemo(() => {
    if (!stationRef) return [];
    const fromDialog = Array.isArray(mergedStationsFromDialog) ? mergedStationsFromDialog : [];
    const others =
      fromDialog.length > 0
        ? fromDialog
        : findStation(stations, stationRef.line_id, stationRef.station_index)?.merged_with ?? [];
    const deduped = new Map<string, StationRef>([[stationRefKey(stationRef), stationRef]]);
    for (const ref of others) deduped.set(stationRefKey(ref), ref);
    return Array.from(deduped.values());
  }, [mergedStationsFromDialog, stationRef, stations]);

  const [selectedKey, setSelectedKey] = useState('');
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Settled preview batch keyed by `requestKey` so scope/project/Retry changes
  // immediately mark previews loading during render with no stale frame.
  const [previewState, setPreviewState] = useState<{
    key: string;
    previews: ReadonlyMap<number, DetachLinePreview>;
    errors: ReadonlyMap<number, string>;
  } | null>(null);
  // Incremented when the user clicks Retry after a preview failure.
  const [previewRetryCount, setPreviewRetryCount] = useState(0);
  // Once the user picks a line, the default stops following the previews.
  const pickedRef = useRef(false);
  // Tracks whether the junction or pre-chosen line changed vs. a Retry/refresh.
  const prevScopeKeyRef = useRef<string | null>(null);
  // Tracks the last Retry count that triggered a fetch, so only target changes
  // and explicit Retries clear an existing submit error.
  const prevRetryCountRef = useRef(0);
  const prevTargetKeyRef = useRef<string | null>(null);
  // Prevents re-running completed preview fetches when `isLoading` toggles back
  // to false after a backend detach refusal on an unchanged project state.
  const fetchedRequestKeyRef = useRef<string | null>(null);
  // Synchronous double-submit guard and close latch so detach cannot dispatch
  // twice or flash loading state while `closeDialog()` unmounts.
  const submittingRef = useRef(false);
  const closingRef = useRef(false);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const stationRefRef = useRef(stationRef);
  stationRefRef.current = stationRef;
  // The record the remaining junction shows (RS 4.2 case 2), when the user
  // picked one; the selected line's preview is asked again with it. The
  // pick's preview is kept apart from the line's default one (`previews`),
  // so clearing the pick shows the default again (review finding ui-1).
  const [restKeep, setRestKeep] = useState<number | undefined>(undefined);
  const [pickPreview, setPickPreview] = useState<{
    requestKey: string;
    line: number;
    restKeep: number;
    preview: DetachLinePreview;
  } | null>(null);
  const [pickFailed, setPickFailed] = useState(false);

  const targetKey = `${stationRef ? stationRefKey(stationRef) : ''}|${chosenLine ?? ''}`;
  const scopeKey = `${stationRef ? stationRefKey(stationRef) : ''}|${slots.map(stationRefKey).join(',')}|${chosenLine ?? ''}`;
  const requestKey = `${projectKey}|${scopeKey}|${previewRetryCount}`;

  useEffect(() => {
    if (isLoading || closingRef.current) return;
    if (fetchedRequestKeyRef.current === requestKey) return;
    fetchedRequestKeyRef.current = requestKey;

    const currentSlots = slotsRef.current;
    const currentStationRef = stationRefRef.current;
    const scopeChanged = prevScopeKeyRef.current !== scopeKey;
    const targetChanged = prevTargetKeyRef.current !== targetKey;
    const retryClicked = prevRetryCountRef.current !== previewRetryCount;
    prevScopeKeyRef.current = scopeKey;
    prevTargetKeyRef.current = targetKey;
    prevRetryCountRef.current = previewRetryCount;
    const chosen = chosenLine === undefined ? undefined : currentSlots.find((ref) => ref.line_id === chosenLine);
    if (scopeChanged) {
      pickedRef.current = chosen !== undefined;
      setSelectedKey(chosen ? stationRefKey(chosen) : '');
    }
    if (targetChanged || retryClicked) {
      setError(null);
    }
    setRestKeep(undefined);
    setPickPreview(null);
    setPickFailed(false);
    if (!currentStationRef || currentSlots.length === 0) return;
    const uniqueLineIds = Array.from(new Set(currentSlots.map((ref) => ref.line_id)));
    const requestProjectKey = projectIdentityKey(useProjectStore.getState().project);
    let live = true;
    let completed = false;
    type PreviewOutcome =
      | { ok: true; lineId: number; preview: DetachLinePreview }
      | { ok: false; lineId: number; error: string };
    void Promise.all(
      uniqueLineIds.map((lineId): Promise<PreviewOutcome> =>
        Promise.resolve()
          .then(() =>
            invokeIpc<DetachLinePreview>(
              'preview_detach_line',
              { stationRef: currentStationRef, lineId },
              { purpose: 'preview detach line' },
            ),
          )
          .then((preview): PreviewOutcome => {
            if (!preview) return { ok: false, lineId, error: '' };
            return { ok: true, lineId, preview };
          })
          .catch((e): PreviewOutcome => ({ ok: false, lineId, error: getErrorMessage(e, '') })),
      ),
    ).then((answers) => {
      if (!live) return;
      if (projectIdentityKey(useProjectStore.getState().project) !== requestProjectKey) return;
      completed = true;
      const byLine = new Map<number, DetachLinePreview>();
      const errorsByLine = new Map<number, string>();
      for (const answer of answers) {
        if (answer.ok) {
          byLine.set(answer.lineId, answer.preview);
        } else {
          errorsByLine.set(answer.lineId, answer.error);
        }
      }
      setPreviewState({ key: requestKey, previews: byLine, errors: errorsByLine });
      const preferred = defaultDetachSlot(currentSlots, byLine);
      if (!pickedRef.current) {
        setSelectedKey(preferred ? stationRefKey(preferred) : '');
      }
    });
    return () => {
      live = false;
      if (!completed) {
        fetchedRequestKeyRef.current = null;
      }
    };
  }, [requestKey, scopeKey, targetKey, chosenLine, previewRetryCount, isLoading]);

  // While submitting or closing, keep the settled batch rendered so
  // `refreshProjectState()` mid-command does not flash a loading state.
  const settledForCurrent = previewState !== null && (previewState.key === requestKey || isLoading);
  const previews = settledForCurrent ? previewState.previews : EMPTY_PREVIEWS;
  const previewErrors = settledForCurrent ? previewState.errors : EMPTY_PREVIEW_ERRORS;

  const selected = useMemo(
    () => slots.find((ref) => stationRefKey(ref) === selectedKey) ?? null,
    [slots, selectedKey],
  );
  const same = useMemo(() => sameDetachResult(slots, previews), [slots, previews]);

  // A remaining-junction pick asks the chosen line's preview again with it.
  const restLine = same ? same.off.line_id : selected?.line_id;
  // The pick's preview has not answered yet: what is on screen is not what
  // Detach would send. Frozen while submitting so `refreshProjectState()`
  // mid-command does not flash back to the un-picked default preview.
  const pickPending =
    restKeep !== undefined &&
    !(
      pickPreview !== null &&
      (pickPreview.requestKey === requestKey || isLoading) &&
      pickPreview.line === restLine &&
      pickPreview.restKeep === restKeep
    );
  const previewBatchKey = previewState?.key ?? null;
  useEffect(() => {
    if (
      isLoading ||
      closingRef.current ||
      previewBatchKey !== requestKey ||
      !pickPending ||
      restKeep === undefined ||
      !stationRef ||
      restLine === undefined
    ) {
      return;
    }
    const requestProjectKey = projectIdentityKey(useProjectStore.getState().project);
    const pickRequestKey = requestKey;
    let live = true;
    Promise.resolve()
      .then(() => {
        if (!live) return null;
        return invokeIpc<DetachLinePreview>(
          'preview_detach_line',
          { stationRef, lineId: restLine, restKeep },
          { purpose: 'preview detach line' },
        );
      })
      .then((preview) => {
        if (!live) return;
        if (projectIdentityKey(useProjectStore.getState().project) !== requestProjectKey) return;
        if (!preview) throw new Error('no preview');
        setPickPreview({ requestKey: pickRequestKey, line: restLine, restKeep, preview });
      })
      .catch(() => {
        if (!live) return;
        if (projectIdentityKey(useProjectStore.getState().project) !== requestProjectKey) return;
        // Back to the station chosen for them: the preview on screen.
        setRestKeep(undefined);
        setPickFailed(true);
      });
    return () => {
      live = false;
    };
  }, [restKeep, restLine, stationRef, requestKey, previewBatchKey, pickPending, isLoading]);
  /** The preview on screen for `line`: the pick's once it answered, else the
   *  line's default. */
  const previewOf = (line: number): DetachLinePreview | null =>
    restKeep !== undefined && line === restLine && !pickPending && pickPreview
      ? pickPreview.preview
      : previews.get(line) ?? null;
  const naming = selected ? previewOf(selected.line_id) : null;
  // Preview completion is tracked independently of how options are displayed:
  // confirmation always waits until previews settle and the selected line has
  // a loaded preview. Options also wait for previews so neither 2-line nor
  // 3+-line junctions flash tentative choices or jump selection on arrival.
  const previewsLoading = !settledForCurrent;
  const showOptions = !previewsLoading;
  const target = same ? same.off : selected;
  const selectedPreviewError = !same && selected ? previewErrors.get(selected.line_id) : undefined;
  const selectedPreviewReason = selectedPreviewError !== undefined ? proseValue(selectedPreviewError).trim() : '';
  // The other lines as prose tokens, for the sentences that name them.
  const otherLines = selected
    ? slots.filter((ref) => ref.line_id !== selected.line_id).map((ref) => prose.line(ref.line_id))
    : [];
  /** A row's sentence, for a line that keeps the junction: the lines that
   *  then come off together (V-1), as prose tokens; null for another line. */
  const rowSentence = (ref: StationRef, clicked: boolean): string | null => {
    if (!previews.get(ref.line_id)?.kept) return null;
    const others = listNames(
      slots.filter((o) => o.line_id !== ref.line_id).map((o) => prose.line(o.line_id)),
      t,
    );
    return t(clicked ? 'dialogs.detachLine.togetherClicked' : 'dialogs.detachLine.together', {
      line: prose.line(ref.line_id),
      others,
    });
  };
  /** A row's label: the line (a line pill), or its sentence with the lines
   *  as pills (the radio is named by the plain sentence, see `CollisionRows`). */
  const rowLabel = (ref: StationRef, clicked: boolean, sentence: string | null): ReactNode => {
    if (sentence !== null) {
      return (
        <span>
          <Prose text={sentence} />
        </span>
      );
    }
    const line = labels.lineName(ref.line_id);
    return <EntityBlob entity="line" lineId={ref.line_id}>{clicked ? t('dialogs.detachLine.thisLine', { line }) : line}</EntityBlob>;
  };

  // The preview of the line that comes off: its collisions are what the
  // dialog asks about.
  const targetPreview = target ? previewOf(target.line_id) : null;
  const [answers, setAnswer] = useCollisionAnswers(targetPreview?.collisions);
  // The names shown follow the chosen answers (RS-FX6, P2-2): the station
  // that comes back keeps its own name when the other one takes the letter.
  const nameOf: NameOf = (id, fallback) => answeredName(id, fallback, targetPreview?.collisions, answers);
  // The junction's records: the ones under the station that comes back stay
  // inside it (RS-FX6, P3-12).
  const junctionRecords = findStation(stations, stationRef?.line_id, stationRef?.station_index)?.archived;
  // The note on earlier letters only when one exists (RS-FX6, P3-13).
  const lettersStay =
    targetPreview?.restored === true &&
    letterTakenEarlier(
      ownNameOf(targetPreview.station_id, targetPreview.name, targetPreview.collisions),
      targetPreview.lines.filter((r) => r.station_id === targetPreview.station_id).map((r) => r.line_id),
      labels.lineStationNames,
    );

  // A name the command would refuse is never sent (RS-FX9).
  const renameProblem = targetPreview ? renamesProblem(renamesFromAnswers(targetPreview.collisions, answers)) : null;
  const canConfirm =
    !isLoading &&
    target !== null &&
    !previewsLoading &&
    !pickPending &&
    targetPreview !== null &&
    !editingBlocked &&
    renameProblem === null;

  const handleConfirm = async () => {
    if (submittingRef.current || closingRef.current || !stationRef || !target || previewsLoading || pickPending || !targetPreview) {
      return;
    }
    if (isEditingBlockedNow()) {
      setError(t('dialogs.keptStations.editingDisabled'));
      return;
    }
    if (renameProblem !== null) return;

    submittingRef.current = true;
    setIsLoading(true);
    setError(null);
    try {
      // The dialog's answers (RS 4.2): every collision answered, and the
      // record the remaining junction shows when the user picked one.
      const answered = {
        renames: renamesFromAnswers(targetPreview.collisions, answers),
        ...(restKeep !== undefined ? { restKeep } : {}),
      };
      const own = sameStationRef(target, stationRef);
      const result = own
        ? await unmergeStations(stationRef, answered)
        : await unmergeStationPair(stationRef, target, answered);
      if (!result.success) {
        setError(result.error ?? t('dialogs.detachLine.failed'));
        return;
      }
      closingRef.current = true;
      trackDialogComplete('unmerge-stations');
      closeDialog();
    } catch (e) {
      setError(getErrorMessage(e, t('dialogs.detachLine.failed')));
    } finally {
      if (!closingRef.current) {
        submittingRef.current = false;
        setIsLoading(false);
      }
    }
  };

  if (!stationRef) {
    return (
      <DialogWrapper title={t('dialogs.detachLine.title')} onClose={closeDialog} size="md" data-testid="unmerge-stations-dialog">
        <div className="space-y-4">
          <p className="text-error text-sm">{t('dialogs.detachLine.notFound')}</p>
          <div className="flex justify-end">
            <Button onClick={closeDialog} data-testid="unmerge-stations-close">{t('dialogs.detachLine.close')}</Button>
          </div>
        </div>
      </DialogWrapper>
    );
  }

  return (
    <DialogWrapper title={t('dialogs.detachLine.title')} onClose={closeDialog} size="md" data-testid="unmerge-stations-dialog">
      <div className="space-y-4">
        {error && (
          <div className="p-3 bg-error-10 border border-error-20 rounded text-error text-sm">
            {error}
          </div>
        )}

        {same ? (
          <SameResultBody
            same={same}
            keeperPreview={previews.get(same.keeper.line_id)}
            nameOf={nameOf}
          />
        ) : (
          <>
            <p className="text-sm text-text-secondary" data-testid="unmerge-stations-lead">
              <Prose
                text={t(previewsLoading ? 'dialogs.detachLine.leadWaiting' : 'dialogs.detachLine.lead', {
                  station: prose.station(stationRef),
                  count: slots.length,
                })}
              />
            </p>

            {previewsLoading && (
              <div
                className="flex items-center gap-2 text-sm text-text-secondary"
                role="status"
                aria-live="polite"
                aria-busy="true"
                data-testid="unmerge-stations-loading"
              >
                <span
                  aria-hidden="true"
                  className="h-4 w-4 shrink-0 border-2 border-accent border-t-transparent rounded-full animate-spin"
                />
                <span>{t('dialogs.detachLine.checkingPreviews')}</span>
              </div>
            )}

            {showOptions && (
              <div className="space-y-2 max-h-56 overflow-y-auto border border-border rounded p-2">
                {slots.map((ref, i) => {
                  const key = stationRefKey(ref);
                  const sentence = rowSentence(ref, i === 0);
                  const lineFailed = previewErrors.has(ref.line_id);
                  return (
                    <label key={key} className="flex items-center gap-2 text-sm p-1 rounded hover:bg-background-50">
                      <input
                        type="radio"
                        name="unmerge-station"
                        value={key}
                        checked={selectedKey === key}
                        onChange={() => {
                          pickedRef.current = true;
                          setSelectedKey(key);
                          // A remaining-junction pick belongs to the line it
                          // was made for.
                          setRestKeep(undefined);
                          setPickPreview(null);
                          setPickFailed(false);
                        }}
                        {...(sentence !== null ? { 'aria-label': proseToPlain(sentence) } : {})}
                        data-testid={`unmerge-station-option-${ref.line_id}-${ref.station_index}`}
                      />
                      {rowLabel(ref, i === 0, sentence)}
                      {lineFailed && (
                        <span
                          className="text-xs text-error"
                          data-testid={`unmerge-station-option-failed-${ref.line_id}-${ref.station_index}`}
                        >
                          {t('dialogs.detachLine.previewUnavailable')}
                        </span>
                      )}
                    </label>
                  );
                })}
              </div>
            )}

            {showOptions && selected && selectedPreviewError !== undefined && (
              <div
                className="p-3 bg-error-10 border border-error-20 rounded text-error text-sm space-y-2"
                role="alert"
                data-testid="unmerge-stations-preview-error"
              >
                <p>
                  <Prose
                    text={
                      selectedPreviewReason !== ''
                        ? t('dialogs.detachLine.previewFailedReason', {
                            line: prose.line(selected.line_id),
                            error: selectedPreviewReason,
                          })
                        : t('dialogs.detachLine.previewFailed', {
                            line: prose.line(selected.line_id),
                          })
                    }
                  />
                </p>
                <div className="flex items-center justify-between gap-2">
                  <p className="text-xs text-text-secondary">{t('dialogs.detachLine.previewFailedHint')}</p>
                  <Button
                    size="sm"
                    onClick={() => setPreviewRetryCount((count) => count + 1)}
                    disabled={isLoading}
                    data-testid="unmerge-stations-preview-retry"
                  >
                    {t('common.actions.retry')}
                  </Button>
                </div>
              </div>
            )}

            {naming && selected && (
              <p className="text-sm text-text-primary" data-testid="unmerge-stations-naming">
                <Prose
                  text={
                    naming.kept
                      ? t('dialogs.detachLine.keeps', {
                          line: prose.line(selected.line_id),
                          others: listNames(otherLines, t),
                          count: otherLines.length,
                        })
                      : t(naming.restored ? 'dialogs.detachLine.restores' : 'dialogs.detachLine.copies', {
                          line: prose.line(selected.line_id),
                        })
                  }
                />
              </p>
            )}

            {/* The remaining junction's station comes before what it decides:
                what the lines that come off get back, the stations inside
                it and the After Detach list (RS-FX10). */}
            {naming && (naming.rest_choices ?? []).length > 1 && (
              <RestPicker
                preview={naming}
                restKeep={restKeep}
                onRestKeep={(id) => {
                  setPickFailed(false);
                  setRestKeep(id === naming.rest_default ? undefined : id);
                }}
                disabled={isLoading}
              />
            )}
            {pickFailed && (
              <p className="text-xs text-error" data-testid="unmerge-stations-rest-failed">
                {t('dialogs.detachLine.restFailed')}
              </p>
            )}

            {naming && selected && (
              <ComesBack
                preview={naming}
                slot={selected}
                line={selected.line_id}
                lines={naming.kept ? otherLines.length : 1}
                nameOf={nameOf}
                inside={recordsInside(junctionRecords, naming.station_id, naming.kept)}
              />
            )}

            {naming && naming.lines.length > 0 && <DetachResults preview={naming} nameOf={nameOf} />}
          </>
        )}

        {targetPreview && <ShownElsewhere preview={targetPreview} nameOf={nameOf} />}

        {targetPreview && <HiddenComments hidden={targetPreview.comments_hidden} testId="unmerge-stations-comments-hidden" />}

        {targetPreview && (
          <p className="text-xs text-text-secondary" data-testid="unmerge-stations-explain">
            <Prose
              text={
                same
                  ? t('dialogs.detachLine.explainComesOff', { line: prose.line(same.off.line_id) })
                  : naming?.kept && selected
                    ? t('dialogs.detachLine.explainKeeps', {
                        line: prose.line(selected.line_id),
                        others: listNames(otherLines, t),
                      })
                    : t('dialogs.detachLine.explain')
              }
            />
          </p>
        )}

        {targetPreview && (
          <CollisionRows
            collisions={targetPreview.collisions}
            answers={answers}
            onAnswer={setAnswer}
            testIdPrefix="unmerge-stations"
            subject={targetPreview.restored ? { id: targetPreview.station_id, role: 'comesBack' } : undefined}
            disabled={isLoading}
          />
        )}

        {lettersStay && (
          <p className="text-xs text-text-secondary" data-testid="unmerge-stations-letters-stay">
            {t('dialogs.detachLine.lettersStay')}
          </p>
        )}

        <StickyDialogFooter testId="unmerge-stations-footer">
          <Button onClick={closeDialog} disabled={isLoading} data-testid="unmerge-stations-cancel">
            {t('dialogs.detachLine.cancel')}
          </Button>
          <Button
            variant="primary"
            onClick={handleConfirm}
            disabled={!canConfirm}
            data-testid="unmerge-stations-confirm"
          >
            {isLoading ? t('dialogs.detachLine.working') : t('dialogs.detachLine.confirm')}
          </Button>
        </StickyDialogFooter>
      </div>
    </DialogWrapper>
  );
}

/** What every line ends up with after the chosen detach (V-1): its name and
 *  Station ID there, and whether it comes off (with which lines) or stays.
 *  Under RS a line shows its node's one identity, so no line keeps a name of
 *  its own for it; what comes back and the lines that come off together are
 *  `ComesBack`'s, the collision rows `CollisionRows`' (RS 7). */
function DetachResults({ preview, nameOf }: { preview: DetachLinePreview; nameOf: NameOf }) {
  const { t } = useTranslation();
  const prose = useKeptProse();
  return (
    <div className="text-sm text-text-primary" data-testid="unmerge-stations-results">
      <p className="text-text-secondary">{t('dialogs.detachLine.results')}</p>
      <ul className="mt-1 space-y-1 list-disc pl-5">
        {orderedResults(preview).map((r) => {
          const params = {
            line: prose.line(r.line_id),
            // The name the line shows afterwards, said with its Station ID:
            // text (no slot shows it yet).
            name: displayStationName(nameOf(r.station_id, r.name)),
            id: r.station_id,
            joined: listNames(r.joined_with.map((id) => prose.line(id)), t),
          };
          const key = !r.comes_off
            ? 'dialogs.detachLine.resultStays'
            : r.joined_with.length > 0
              ? 'dialogs.detachLine.resultOffWith'
              : preview.restored
                ? 'dialogs.detachLine.resultOff'
                : 'dialogs.detachLine.resultOffNew';
          return (
            <li key={r.line_id} data-testid={`unmerge-stations-result-${r.line_id}`}>
              <Prose text={t(key, params)} />
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/**
 * The stations away from the junction that show another station after the
 * detach (RS 4.2, M-P2-8): a loop end whose closure's kept end comes off with
 * the lines, or a station a promotion the detach makes merges. Nothing when
 * there are none.
 */
function ShownElsewhere({ preview, nameOf }: { preview: DetachLinePreview; nameOf: NameOf }) {
  const { t } = useTranslation();
  const prose = useKeptProse();
  const entries = preview.shown_elsewhere ?? [];
  if (entries.length === 0) return null;
  return (
    <div className="text-sm text-text-primary" data-testid="unmerge-stations-shown-elsewhere">
      <p className="text-text-secondary">{t('dialogs.detachLine.shownElsewhereLead')}</p>
      <ul className="mt-1 space-y-1 list-disc pl-5">
        {entries.map((e) => (
          <li
            key={`${e.station.line_id}:${e.station.station_index}`}
            data-testid={`unmerge-stations-shown-elsewhere-${e.station.line_id}-${e.station.station_index}`}
          >
            <Prose
              text={t('dialogs.detachLine.shownElsewhere', {
                line: prose.line(e.station.line_id),
                before: prose.identity(e.before),
                after: prose.identity({ ...e.after, name: nameOf(e.after.id, e.after.name) }),
              })}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

/** One line's displayed identity change at the junction when a loop closure
 *  made it show another station before the detach. */
interface ShownBeforeNotice {
  line: number;
  before: StationIdentity;
  after: string;
}

/** The name `line` shows at the junction after the detach (following collision
 *  answers), from `preview.lines` when present or `fallback` otherwise. */
function shownAfterName(
  preview: DetachLinePreview | undefined,
  line: number,
  nameOf: NameOf,
  fallback: string,
): string {
  const lineResult = preview?.lines.find((r) => r.line_id === line);
  return lineResult ? nameOf(lineResult.station_id, lineResult.name) : fallback;
}

/** Shared across both the full and simplified Detach layouts: explains which
 *  loop-closure identity a line showed at the junction before the detach and
 *  which name it will show afterwards. */
function ShownBeforeNotices({ notices }: { notices: readonly ShownBeforeNotice[] }) {
  const { t } = useTranslation();
  const prose = useKeptProse();
  if (notices.length === 0) return null;
  if (notices.length === 1) {
    const only = notices[0]!;
    return (
      <p className="text-sm text-text-secondary" data-testid="unmerge-stations-shown-before">
        <Prose
          text={t('dialogs.detachLine.shownBefore', {
            line: prose.line(only.line),
            station: prose.identity(only.before),
            name: displayStationName(only.after),
          })}
        />
      </p>
    );
  }
  return (
    <div className="space-y-1 text-sm text-text-secondary" data-testid="unmerge-stations-shown-before">
      {notices.map((notice) => (
        <p key={notice.line} data-testid={`unmerge-stations-shown-before-${notice.line}`}>
          <Prose
            text={t('dialogs.detachLine.shownBefore', {
              line: prose.line(notice.line),
              station: prose.identity(notice.before),
              name: displayStationName(notice.after),
            })}
          />
        </p>
      ))}
    </div>
  );
}

/** A station that stays inside the one that comes back, with the stations
 *  nested in it, each by its home line (its Station ID said in words), and
 *  the line to detach again to get it back. */
function insideText(t: TFunction, prose: KeptProse, record: ArchivedStation, inner: readonly ArchivedStation[]): string {
  const line = prose.line(record.lines[0]!);
  const station = prose.identityNoId(recordIdentity(record));
  if (inner.length === 0) return t('dialogs.detachLine.staysInside', { station, id: record.id, line });
  return t('dialogs.detachLine.staysInsideWith', {
    station,
    id: record.id,
    inner: listNames(
      inner.map((r) => t('dialogs.detachLine.insideStation', { station: prose.identityNoId(recordIdentity(r)), id: r.id })),
      t,
    ),
    line,
  });
}

/** Whether the station `preview` restores does not survive visibly on any
 *  detached line (a promoted closure re-archived it, a moved loop closure
 *  still hides it, or its comment is explicitly listed as hidden). */
function restoredCommentHidden(preview: DetachLinePreview, junctionLoopEnd: boolean): boolean {
  if ((preview.comments_hidden ?? []).some((h) => h.id === preview.station_id)) return true;
  if (preview.lines.length > 0 && !preview.lines.some((r) => r.comes_off && r.station_id === preview.station_id)) {
    return true;
  }
  return junctionLoopEnd && !preview.kept && preview.shown_before === undefined;
}

/**
 * What comes back on the detached line (RS 4.2, 7): the station's name (as
 * the chosen answers leave it, RS-FX6 P2-2), its comment when it has one, and
 * its Station ID, said of the lines that get it ("They get back" when
 * several do, P3-15); the stations an earlier merge archived inside it,
 * which stay inside it (P3-12); the lines that come off with it because they
 * were one station; and, when a loop closure made the line show another
 * station, the name it shows instead afterwards (its own, the one that comes
 * back, or the junction's when it keeps the junction).
 */
function ComesBack({
  preview,
  slot,
  line,
  lines,
  nameOf,
  inside,
}: {
  preview: DetachLinePreview;
  slot: StationRef;
  line: number;
  /** How many lines get the station back. */
  lines: number;
  nameOf: NameOf;
  inside: readonly InsideRow[];
}) {
  const { t } = useTranslation();
  const labels = useIdentityLabels();
  const prose = useKeptProse();
  const comment = (preview.comment ?? '').trim();
  const commentHidden = restoredCommentHidden(preview, Boolean(labels.shown(slot)?.loop_end));
  const shownBeforeNotices: ShownBeforeNotice[] = preview.shown_before
    ? [
        {
          line,
          before: preview.shown_before,
          after: shownAfterName(preview, line, nameOf, nameOf(preview.station_id, preview.name)),
        },
      ]
    : [];
  return (
    <>
      {preview.restored && (
        <div className="text-sm text-text-primary" data-testid="unmerge-stations-comes-back">
          <p>
            {/* The name a station archived now comes back by: text. */}
            {t('dialogs.detachLine.comesBack', {
              name: displayStationName(nameOf(preview.station_id, preview.name)),
              id: preview.station_id,
              count: lines,
            })}
          </p>
          {comment !== '' && !commentHidden && (
            <p className="text-text-secondary" data-testid="unmerge-stations-comes-back-comment">
              {t('dialogs.detachLine.comesBackComment', { comment })}
            </p>
          )}
          {inside.map(({ record, inner }) => (
            <p key={record.id} className="text-text-secondary" data-testid={`unmerge-stations-inside-${record.id}`}>
              <Prose text={insideText(t, prose, record, inner)} />
            </p>
          ))}
        </div>
      )}
      {(preview.together ?? []).length > 0 && (
        <p className="text-sm text-text-primary" data-testid="unmerge-stations-together">
          <Prose
            text={t('dialogs.detachLine.offTogether', {
              count: (preview.together ?? []).length,
              lines: listNames((preview.together ?? []).map((id) => prose.line(id)), t),
              line: prose.line(line),
            })}
          />
        </p>
      )}
      <ShownBeforeNotices notices={shownBeforeNotices} />
    </>
  );
}

/** The remaining junction's station (RS 4.2 case 2), when several archived
 *  stations could show it: one radio each, rule K's preselected. */
function RestPicker({
  preview,
  restKeep,
  onRestKeep,
  disabled,
}: {
  preview: DetachLinePreview;
  restKeep: number | undefined;
  onRestKeep: (id: number) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const chosen = restKeep ?? preview.rest_default ?? preview.station_id;
  return (
    <fieldset className="space-y-1 text-sm" data-testid="unmerge-stations-rest">
      <legend className="text-text-primary">{t('dialogs.detachLine.restLead')}</legend>
      {preview.rest_choices.map((identity) => (
        <label key={identity.id} className="flex items-center gap-2 p-1 rounded hover:bg-background-50">
          <input
            type="radio"
            name="unmerge-rest"
            value={identity.id}
            checked={chosen === identity.id}
            disabled={disabled}
            onChange={() => onRestKeep(identity.id)}
            data-testid={`unmerge-stations-rest-${identity.id}`}
          />
          <HomeIdentityPill identity={identity} testId={`unmerge-stations-rest-${identity.id}-pill`} />
        </label>
      ))}
    </fieldset>
  );
}

/** The summary when the choice does not change the result: which line comes
 *  off and what it gets back (its comment when still visible), which line
 *  keeps the station, any loop-closure identity that stops showing at the
 *  junction, and per-line post-detach results when a promoted closure places
 *  either line on a different station. Remote identity changes, hidden
 *  comments, and collisions are rendered by the shared notice blocks below. */
function SameResultBody({
  same: { off, keeper, preview },
  keeperPreview,
  nameOf,
}: {
  same: SameDetachResult;
  keeperPreview: DetachLinePreview | undefined;
  nameOf: NameOf;
}) {
  const { t } = useTranslation();
  const labels = useIdentityLabels();
  const prose = useKeptProse();
  const currentKeeperNodeId = labels.stationId(keeper);
  const currentKeeperShown = labels.shown(keeper);
  const currentKeeperShownId = labels.shownStationId(keeper);
  const currentKeeperName = labels.stationName(keeper);
  const line = prose.line(off.line_id);
  const comment = (preview.comment ?? '').trim();
  const commentHidden = restoredCommentHidden(preview, Boolean(labels.shown(off)?.loop_end));
  const shownBeforeNotices: ShownBeforeNotice[] = [];
  if (preview.shown_before) {
    shownBeforeNotices.push({
      line: off.line_id,
      before: preview.shown_before,
      after: shownAfterName(preview, off.line_id, nameOf, nameOf(preview.station_id, preview.name)),
    });
  }
  const offLineResult = preview.lines.find((r) => r.line_id === off.line_id);
  const keeperLineResult =
    preview.lines.find((r) => r.line_id === keeper.line_id) ??
    keeperPreview?.lines.find((r) => r.line_id === keeper.line_id);
  const keeperStaysLoopEnd =
    keeperPreview?.shown_before === undefined &&
    keeperLineResult !== undefined &&
    currentKeeperNodeId !== null &&
    keeperLineResult.station_id === currentKeeperNodeId &&
    currentKeeperShown?.loop_end === true;
  const keeperNameLookupId =
    keeperStaysLoopEnd && currentKeeperShownId !== null ? currentKeeperShownId : keeperLineResult?.station_id;
  const keeperAfterName =
    keeperLineResult && keeperNameLookupId !== undefined
      ? nameOf(keeperNameLookupId, keeperLineResult.name)
      : currentKeeperName;
  if (keeperPreview?.shown_before) {
    shownBeforeNotices.push({
      line: keeper.line_id,
      before: keeperPreview.shown_before,
      after: keeperAfterName,
    });
  }
  const keeperChanged =
    keeperLineResult !== undefined &&
    (keeperPreview?.shown_before !== undefined ||
      (currentKeeperNodeId !== null &&
        (keeperLineResult.station_id !== currentKeeperNodeId || keeperAfterName !== currentKeeperName)));
  const keeperStation =
    keeperChanged && keeperLineResult
      ? keeperStaysLoopEnd
        ? prose.slotName(keeper, keeperAfterName)
        : prose.identity(
            {
              id: keeperLineResult.station_id,
              name: keeperAfterName,
              ...(keeperLineResult.joined_with.length === 0 ? { home_line: keeper.line_id } : {}),
            },
            false,
          )
      : prose.station(keeper);
  const offRedirected =
    offLineResult !== undefined &&
    (offLineResult.station_id !== preview.station_id || offLineResult.joined_with.length > 0);
  const keeperRedirected =
    keeperLineResult !== undefined &&
    (keeperLineResult.joined_with.length > 0 ||
      (currentKeeperNodeId !== null && keeperLineResult.station_id !== currentKeeperNodeId));
  const showResults = preview.lines.length > 0 && (offRedirected || keeperRedirected);
  return (
    <>
      <p className="text-sm text-text-primary" data-testid="unmerge-stations-naming">
        <Prose
          text={t('dialogs.detachLine.comesOff', {
            line,
            name: displayStationName(nameOf(preview.station_id, preview.name)),
            id: preview.station_id,
            keeper: prose.line(keeper.line_id),
            station: keeperStation,
          })}
        />
      </p>
      {comment !== '' && !commentHidden && (
        <p className="text-sm text-text-secondary" data-testid="unmerge-stations-comes-back-comment">
          {t('dialogs.detachLine.comesBackComment', { comment })}
        </p>
      )}
      <ShownBeforeNotices notices={shownBeforeNotices} />
      {showResults && <DetachResults preview={preview} nameOf={nameOf} />}
    </>
  );
}
