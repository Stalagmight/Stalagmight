import { useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { formatFixed, formatShortLength } from '../../i18n/format';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import {
  isEditingBlockedNow,
  useEditingBlockedNotice,
} from '../../hooks/useEditingBlocked';
import { useIdentityLabels } from '../../hooks/useIdentityLabels';
import { useProse } from '../../hooks/useProse';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import type { Shot } from '../../types/project';
import { meanOrLoneLeg } from '../../utils/angles';
import { rangeDeleteCase } from '../../utils/contextMenuHelpers';
import { findLineById } from '../../utils/findStation';
import { getErrorMessage } from '../../utils/ipc';
import { surveyedLength } from '../../utils/shotKind';
import { lockedShotsRefusal } from '../../utils/shotRowsDelete';
import { setSource, trackDialogComplete } from '../../utils/telemetry';
import { Button } from '../common/Button';
import { Prose } from '../common/Prose';
import { DialogWrapper } from './DialogWrapper';
import { SplitNameFields, useSplitNames } from './SplitNameFields';
import { DeleteChoiceCard } from './deleteShots/DeleteChoiceCard';
import { DeleteDrawing } from './deleteShots/DeleteDrawing';
import { deletesOnlyTheShot, outcomeRows, type DeleteChoice, type DeleteOutcomes, type DeleteTarget } from './deleteShots/deleteOutcome';
import { OutcomeRows } from './deleteShots/OutcomeRows';
import { useDeleteDrawings } from './deleteShots/useDeleteDrawing';
import { useDeletePreview } from './deleteShots/useDeletePreview';

/** Split first: it is the one that normally moves nothing. */
const CHOICES: readonly DeleteChoice[] = ['split', 'shift'];

/** A single shot (`shotId`) or a range by its first and last shot. */
interface DeleteShotsData {
  lineId?: number;
  shotId?: number;
  startShotId?: number;
  endShotId?: number;
  /** The way already picked where the dialog was opened from. */
  choice?: DeleteChoice;
}

/** `value`, or while `hold` the last one from before it. */
function useHeld<T>(value: T, hold: boolean): T {
  const last = useRef(value);
  if (!hold) last.current = value;
  return last.current;
}

/** The shots to delete, found in the open project. */
function useTarget({ lineId, shotId, startShotId = shotId, endShotId = shotId }: DeleteShotsData) {
  const line = useProjectStore((s) => findLineById(s.project?.lines, lineId));
  return useMemo(() => {
    if (!line) return null;
    const indexOf = (id: number | undefined) => line.shots.findIndex((s) => s.id === id);
    const [a, b] = [indexOf(startShotId), indexOf(endShotId)];
    if (a < 0 || b < 0) return null;
    const target: DeleteTarget = { lineId: line.id, start: Math.min(a, b), end: Math.max(a, b), total: line.shots.length };
    return { line, target, shots: line.shots.slice(target.start, target.end + 1) };
  }, [line, startShotId, endShotId]);
}

/**
 * Delete Shot(s): one shot or a run of them, from any table, the map or Shot
 * details. In the middle of a line there are two ways, and the dialog draws
 * both results side by side before anything is picked: split the line in two
 * (its pieces normally stay put) or close the gap. An end of the line, or a
 * shot whose removal changes nothing else, needs no choice.
 *
 * Nothing is picked and Cancel has the focus at first, so Delete and Enter
 * leaves the survey as it was; S or G, then Enter, deletes.
 */
export default function DeleteShotsDialog() {
  const { t } = useTranslation();
  const precision = useDecimalPrecision();
  const { closeDialog, dialogData, activeDialog, clearSelection, setSelection } = useUIStore(
    useShallow((s) => ({
      closeDialog: s.closeDialog,
      dialogData: s.dialogData,
      activeDialog: s.activeDialog,
      clearSelection: s.clearSelection,
      setSelection: s.setSelection,
    })),
  );
  const actions = useProjectStore(
    useShallow((s) => ({
      deleteShot: s.deleteShot,
      deleteShotAndSplit: s.deleteShotAndSplit,
      deleteShotRangeShift: s.deleteShotRangeShift,
      deleteShotRangeSplit: s.deleteShotRangeSplit,
    })),
  );
  const editingBlocked = useEditingBlockedNotice();
  const data = dialogData as DeleteShotsData;

  const [choice, setChoice] = useState<DeleteChoice | null>(data.choice ?? null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const radios = useRef<Partial<Record<DeleteChoice, HTMLInputElement | null>>>({});

  // The delete changes the project under the dialog before it closes: what
  // it shows stays as it was when the user confirmed.
  const now = { found: useTarget(data), labels: useIdentityLabels(), prose: useProse() };
  const { found, labels, prose } = useHeld(now, submitting);
  const { line, target, shots } = found ?? {};
  // The ways in refuse a locked shot before this opens; it says so too, for
  // one that got locked in between.
  const locked = useProjectStore((s) => (target ? lockedShotsRefusal(target, (i) => s.isShotFrozen(target.lineId, i)) : null));
  const blockedNotice = useHeld(editingBlocked ?? locked, submitting);

  const kind = target && rangeDeleteCase(target.start, target.end, target.total);
  const interior = kind === 'interior';
  const asked = useMemo(
    () => (line && shots ? { lineId: line.id, startShotId: shots[0]!.id, endShotId: shots[shots.length - 1]!.id } : null),
    [line, shots],
  );
  const preview = useDeletePreview(asked, submitting);
  const { impact } = preview;
  const outcomes = useMemo<DeleteOutcomes>(
    () => ({ ...(impact?.shift ? { shift: impact.shift } : {}), ...(impact?.split ? { split: impact.split } : {}) }),
    [impact],
  );
  const count = shots?.length ?? 1;
  const one = count === 1 ? shots?.[0] : undefined;
  // Until the preview answers, a zero-length shot is taken for the plain case.
  // A way already picked is one of two, whatever the shot.
  const plain = interior && data.choice === undefined && one !== undefined && (impact ? deletesOnlyTheShot(one, impact.shift) : one.length === 0);
  const choosing = interior && !plain;
  const available = (way: DeleteChoice) => (way === 'shift' ? !impact?.shift_blocked : !impact || impact.split !== undefined);
  const picked = choice !== null && available(choice) ? choice : null;
  const action: DeleteChoice | null = choosing ? picked : 'shift';

  const names = useSplitNames(line?.id, interior);
  const metres = useMemo(() => (value: number) => formatShortLength(value, precision.length), [precision.length]);
  const drawings = useHeld(useDeleteDrawings(choosing && target ? target : null, outcomes, metres), submitting);

  const ready =
    !submitting && blockedNotice === null && action !== null && outcomes[action] !== undefined && (action === 'shift' || names.valid);

  const pick = (way: DeleteChoice) => {
    if (submitting || blockedNotice !== null || !available(way)) return;
    setChoice(way);
    radios.current[way]?.focus();
  };

  const confirm = async () => {
    if (!ready || !asked || action === null || isEditingBlockedNow()) return;
    const { lineId, startShotId, endShotId } = asked;
    const { nameA, nameB } = names;
    const opened = dialogData;
    setSource('dialog');
    setSubmitting(true);
    setError(null);
    try {
      const result = await (action === 'shift'
        ? one ? actions.deleteShot(lineId, startShotId) : actions.deleteShotRangeShift(lineId, startShotId, endShotId)
        : one
          ? actions.deleteShotAndSplit(lineId, startShotId, nameA, nameB)
          : actions.deleteShotRangeSplit(lineId, startShotId, endShotId, nameA, nameB));
      if (result.success) {
        // Another dialog may have taken over while the delete ran.
        const uiNow = useUIStore.getState();
        if (uiNow.dialogData !== opened) return;
        // The first half keeps the line's id. Not in Data: its table follows
        // the selection, which would leave the seam for the line's header.
        if (action === 'split' && uiNow.appMode !== 'data') setSelection({ type: 'line', lineId });
        else clearSelection();
        if (activeDialog) trackDialogComplete(activeDialog);
        closeDialog();
        return;
      }
      setError(result.error ?? 'Failed to delete shots');
    } catch (e) {
      setError(getErrorMessage(e, 'Failed to delete shots'));
    }
    setSubmitting(false);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || event.nativeEvent.isComposing) return;
    const field = event.target instanceof HTMLInputElement ? event.target.type : null;
    if (event.key === 'Enter' && field !== null) {
      event.preventDefault();
      void confirm();
      return;
    }
    if (!choosing || field === 'text') return;
    const way = CHOICES.find((c) => t(`dialogs.deleteShots.${c}.key`).toLowerCase() === event.key.toLowerCase());
    if (!way) return;
    event.preventDefault();
    pick(way);
  };

  // ── Words ──────────────────────────────────────────────────────────────
  const station = (index: number) => ({ line_id: target?.lineId ?? 0, station_index: index });
  const lengthOf = (run: readonly Shot[]) => metres(surveyedLength(run).length);
  /** What is left of the line, as the last row of each way. */
  const linesRow = (way: DeleteChoice): { label: string; value: string } => {
    const label = t('dialogs.deleteShots.rows.lines');
    if (!line || !target) return { label, value: '' };
    const [before, after] = [line.shots.slice(0, target.start), line.shots.slice(target.end + 1)];
    const lines = way === 'split'
      ? t('dialogs.deleteShots.rows.twoLines', { a: names.nameA, lengthA: lengthOf(before), b: names.nameB, lengthB: lengthOf(after) })
      : t('dialogs.deleteShots.rows.oneLine', { line: labels.lineName(line.id), length: lengthOf([...before, ...after]) });
    const gone = outcomes[way]?.removed_stations ?? [];
    if (gone.length === 0) return { label, value: lines };
    const [first, last] = [labels.station(gone[0]!), labels.station(gone[gone.length - 1]!)];
    return { label, value: t('dialogs.deleteShots.rows.without', { count: gone.length, lines, first, last }) };
  };
  const rowsOf = (way: DeleteChoice) =>
    target ? outcomeRows({ t, labels, metres }, target, outcomes, way, linesRow(way)) : [];

  let lead: string | null;
  if (!line || !target || !shots) {
    lead = t('dialogs.deleteShots.lead.gone');
  } else if (plain && !impact) {
    // Which case it is waits for the preview.
    lead = null;
  } else if (one) {
    const place = plain ? 'zero' : interior ? 'shotInterior' : kind === 'prefix' ? 'shotStart' : 'shotEnd';
    lead = t(`dialogs.deleteShots.lead.${place}`, {
      shot: prose.shotAt(line.id, target.start, true),
      facts: t('dialogs.deleteShots.facts', {
        length: metres(one.length),
        azimuth: formatFixed(meanOrLoneLeg(one.azimuth_in, one.azimuth_out), undefined, precision.azimuth),
      }),
    });
  } else {
    const place = interior ? 'rangeInterior' : kind === 'prefix' ? 'rangeStart' : 'rangeEnd';
    lead = t(`dialogs.deleteShots.lead.${place}`, {
      count,
      from: prose.station(station(target.start)),
      to: prose.station(station(target.end + 1)),
      line: prose.line(line.id),
      length: lengthOf(shots),
    });
  }

  const checking = (
    <span className="flex items-center gap-2" role="status" data-testid="delete-shots-loading">
      <span
        className="inline-block w-3.5 h-3.5 border-2 border-text-secondary/30 border-t-text-secondary rounded-full animate-spin shrink-0"
        aria-hidden="true"
      />
      {t('dialogs.deleteShots.checking')}
    </span>
  );
  /** The sketch of a way, or why there is none. */
  const pictureOf = (way: DeleteChoice): ReactNode => {
    const drawing = drawings[way];
    if (drawing) return <DeleteDrawing drawing={drawing} testId={`delete-shots-drawing-${way}`} />;
    let instead: ReactNode = null;
    if (preview.loading) instead = checking;
    else if (!available(way)) {
      const reasons = way === 'shift' ? impact?.shift_blocked_reasons ?? [] : [];
      instead = (
        <div className="space-y-1 text-warning-text" data-testid={`delete-shots-unavailable-${way}`}>
          <p className="font-medium">{t(way === 'shift' ? 'dialogs.deleteShots.shiftBlocked' : 'dialogs.deleteShots.split.unavailable')}</p>
          {reasons.map((reason) => <p key={reason}>{reason}</p>)}
        </div>
      );
    } else if (impact) instead = t('dialogs.deleteShots.noDrawing');
    return (
      <div className="flex aspect-[384/176] items-center justify-center rounded bg-background p-3 text-center text-sm text-text-secondary">
        {instead}
      </div>
    );
  };

  const confirmLabel = submitting
    ? t('dialogs.deleteShots.deleting')
    : choosing && picked
      ? t(`dialogs.deleteShots.${picked}.confirm`)
      : t('dialogs.deleteShots.confirm', { count });
  const whyNot = blockedNotice ?? (choosing && !picked ? t('dialogs.deleteShots.chooseFirst') : action === 'split' ? names.error : null);

  return (
    <DialogWrapper
      title={t('dialogs.deleteShots.title', { count })}
      onClose={submitting ? () => {} : closeDialog}
      size={choosing ? '4xl' : 'lg'}
      onKeyDown={onKeyDown}
      data-testid="delete-shots-dialog"
    >
      <div className="space-y-4">
        {lead !== null && (
          <p className="text-text-secondary" data-testid="delete-shots-lead">
            <Prose text={lead} />
          </p>
        )}
        {plain && target && impact && (
          <p className="text-text-secondary" data-testid="delete-shots-zero">
            <Prose
              text={t('dialogs.deleteShots.lead.zeroStation', {
                station: labels.station(station(target.end + 1)),
                line: labels.lineName(target.lineId),
                next: labels.station(station(target.end + 2)),
                previous: labels.station(station(target.start)),
              })}
            />
          </p>
        )}

        {blockedNotice && (
          <div className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm" role="status" data-testid="delete-shots-readonly">
            {blockedNotice}
          </div>
        )}
        {error && (
          <div className="p-3 bg-error-10 border border-error-20 rounded text-error text-sm" role="alert" data-testid="delete-shots-error">
            {error}
          </div>
        )}
        {preview.error && (
          <div className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm space-y-2" role="alert" data-testid="delete-shots-check-failed">
            <p className="font-medium">{t('dialogs.deleteShots.checkFailed')}</p>
            <p className="text-text-secondary">{preview.error}</p>
            <Button size="sm" onClick={preview.retry} data-testid="delete-shots-retry">
              {t('dialogs.deleteShots.retry')}
            </Button>
          </div>
        )}

        {choosing && !preview.error && (
          <div
            className="grid gap-3 min-[720px]:grid-cols-2"
            role="radiogroup"
            aria-label={t('dialogs.deleteShots.choices')}
          >
            {CHOICES.map((way) => (
              <DeleteChoiceCard
                key={way}
                choice={way}
                title={t(`dialogs.deleteShots.${way}.title`)}
                shortcut={t(`dialogs.deleteShots.${way}.key`)}
                selected={picked === way}
                disabled={submitting || blockedNotice !== null || !available(way)}
                onSelect={() => pick(way)}
                radioRef={(el) => {
                  radios.current[way] = el;
                }}
                rows={rowsOf(way)}
              >
                {pictureOf(way)}
              </DeleteChoiceCard>
            ))}
          </div>
        )}
        {choosing && picked === 'split' && target && (
          <SplitNameFields
            {...names.fieldsProps}
            // The names are taken once the split has run.
            {...(submitting ? { errorA: null, errorB: null } : {})}
            labelA={t('dialogs.deleteShots.nameA', { station: labels.station(station(target.start)) })}
            labelB={t('dialogs.deleteShots.nameB', { station: labels.station(station(target.end + 1)) })}
            disabled={submitting}
          />
        )}

        {!choosing && preview.loading && <p className="text-sm text-text-secondary">{checking}</p>}
        {!choosing && !plain && outcomes.shift && <OutcomeRows rows={rowsOf('shift')} testId="delete-shots-rows-shift" />}
        {!choosing && impact?.shift_blocked && (
          <div className="p-3 bg-warning-10 border border-warning-20 rounded text-warning-text text-sm space-y-1" data-testid="delete-shots-blocked">
            <p className="font-medium">{t('dialogs.deleteShots.rangeBlocked')}</p>
            {impact.blocking_datums && impact.blocking_datums.length > 0 && (
              <p>
                <Prose
                  text={t('dialogs.deleteShots.blockingDatums', {
                    count: impact.blocking_datums.length,
                    stations: impact.blocking_datums.map((ref) => prose.station(ref)).join(', '),
                  })}
                />
              </p>
            )}
          </div>
        )}
      </div>
      {/* In a small window the sketches scroll under it: Cancel, which has the focus, never does. */}
      <div className="sticky -bottom-4 -mx-4 -mb-4 mt-4 flex flex-wrap items-center justify-end gap-2 border-t border-border bg-panel p-4">
        <p className="mr-auto text-sm text-text-secondary">{t('dialogs.deleteShots.undo', { count })}</p>
        <Button data-autofocus onClick={closeDialog} disabled={submitting} data-testid="delete-shots-cancel">
          {t('common.actions.cancel')}
        </Button>
        <Button
          variant="danger"
          onClick={() => void confirm()}
          disabled={!ready}
          title={(!ready && whyNot) || undefined}
          data-testid="delete-shots-confirm"
        >
          {confirmLabel}
        </Button>
      </div>
    </DialogWrapper>
  );
}
