import { useState, useRef, useCallback, useMemo, useEffect, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useTranslation } from 'react-i18next';
import { useShallow } from 'zustand/react/shallow';
import { useUIStore } from '../../store/uiStore';
import { useProjectStore } from '../../store/projectStore';
import { Button } from '../common/Button';
import { ExpandIcon, ShrinkIcon } from '../common/icons';
import { DialogWrapper } from './DialogWrapper';
import type { Shot, LineData, LineId, ShotData } from '../../types/project';
import { SpreadsheetGrid } from '../common/SpreadsheetGrid';
import type { CellEdit, GridScrollRequest } from '../common/SpreadsheetGrid/types';
import { bareHeader, quoted, refusalOf } from '../common/SpreadsheetGrid/gridPastePlan';
import { usePasteReportToast } from '../SingleSystemView/usePasteReportToast';
import {
  type ShotDraft,
  materializeDraft,
  draftMissing,
  isBlankDraft,
} from '../SingleSystemView/dataTableDrafts';
import {
  ANGLE_FAMILY_KEYS,
  applyAngleMode,
  applyEdits,
  type AzimuthMode,
  blankRow,
  canSubmit,
  collectShots,
  countEditsPastCap,
  deleteRows,
  deriveAngleMode,
  deriveAzimuthMode,
  insertBlankRows,
  moveRows,
  normalizeAngleFamilies,
  refusedCells,
  reorderForAngleMode,
  summarizeSubmit,
} from './newLineRows';
import {
  AZIMUTH_AVG_KEY,
  buildNewLineShotColumns,
  DEFAULT_NEW_LINE_HIDDEN_COLUMNS,
  MISSING_PROBLEM_COLUMNS,
  PITCH_AVG_KEY,
} from './newLineShotColumns';
import { useNewLineViewPersistence } from './useNewLineViewPersistence';
import { getNextLineColor } from '../../utils/colors';
import { useDecimalPrecision } from '../../hooks/useDecimalPrecision';
import { useEditingBlocked } from '../../hooks/useEditingBlocked';
import { useGridLabels } from '../../hooks/useGridLabels';
import { ShotColumnsMenu } from '../common/ShotColumnsMenu';
import { getNumberFormatLocale } from '../../i18n/format';
import { formatShortcut } from '../../utils/shortcuts';
import { nextShotKind } from '../../utils/shotKind';
import { trackDialogComplete } from '../../utils/telemetry';
import { openDivergencePrompt } from '../../utils/divergencePrompt';
import { LOCK_LOST_NOTICE } from '../../utils/editErrors';
import { lineStartEqual, unjoinedStart, type LineStart } from '../../utils/newLineStart';
import { stationById, stationByRef, stationIndexOf } from '../../utils/stationSearch';
import { showNewLine } from '../DataWorkspace/showNewLine';
import { TOAST_KEYS } from '../../utils/toastKeys';
import { CreditPeopleFields } from '../common/CreditFields';
import { OptionalDateInput } from '../common/OptionalDateInput';
import { listPeopleProps, type CreditLists } from '../common/LineMetadataForm';
import { personKey } from '../../utils/people';
import {
  isLineNameRefusal,
  lineNameProblem,
  lineNameProblemMessage,
  nextFreeLineName,
} from '../../utils/nameValidation';
import { NewLineSectionSelect } from './NewLineSectionSelect';
import { LineStartField, LineStartNote } from './LineStartField';
import { createNewLine, type NewLineSpot } from './newLineCreate';

/** Grid height to assume before the first measurement, and under jsdom (which
 *  has no ResizeObserver). Tall enough that virtualization renders rows. */
const FALLBACK_GRID_HEIGHT = 360;
/** Never size the row area below this, so the grid stays usable on a short
 *  window rather than collapsing to the header. */
const ROW_AREA_MIN = 120;

interface SavedFormState {
  name: string;
  /** Original default name when the form first opened, so dirty tracking
   *  survives a map-pick or placement-cancel round-trip. */
  initialName?: string;
  people: CreditLists;
  /** Original prefilled people when the form first opened, so dirty tracking
   *  survives a map-pick or placement-cancel round-trip. */
  initialPeople?: CreditLists;
  date: string;
  color: string;
  /** The full grid contents, including partially-filled rows, so a cancelled
   *  placement restores exactly what was on screen. */
  drafts: ShotDraft[];
  /** Continues the monotonic key counter, so restored rows can never collide
   *  with rows added afterwards. */
  nextKey: number;
  /** The Section (#327) the line goes into; null for none. */
  caveSectionId?: number | null;
  /** Where the line starts; absent or null while unanswered. */
  start?: LineStart | null;
  /** Original initial start when the form first opened, so picking a start on
   *  the map counts as an unsaved change across round-trips. */
  initialStart?: LineStart | null;
  /** The opening of the project `start` was answered in (`projectOpenGeneration`). */
  startGeneration?: number;
}

/** The `import` dialog's data: what the caller chose, or a form coming back. */
interface NewLineDialogData {
  savedFormState?: SavedFormState;
  submitError?: string;
  /** The Section Add line was started from (its menu in the Sections dock). */
  caveSectionId?: number;
}

export default function ImportDialog() {
  const { t } = useTranslation();
  const { closeDialog, openDialog, startPlacementMode, dialogData, resolvedTheme, showToast, lastUsedCredit, setLastUsedCredit } =
    useUIStore(
      useShallow((s) => ({
        closeDialog: s.closeDialog,
        openDialog: s.openDialog,
        startPlacementMode: s.startPlacementMode,
        dialogData: s.dialogData,
        resolvedTheme: s.resolvedTheme,
        showToast: s.showToast,
        lastUsedCredit: s.lastUsedCredit,
        setLastUsedCredit: s.setLastUsedCredit,
      })),
    );
  const { project, surveyData, openGeneration } = useProjectStore(
    useShallow((s) => ({ project: s.project, surveyData: s.surveyData, openGeneration: s.projectOpenGeneration })),
  );
  // Data gets its new line back in Data; Survey stays in Survey (#920).
  const fromData = useUIStore((s) => s.appMode === 'data');
  const precision = useDecimalPrecision();
  const editingBlocked = useEditingBlocked();
  const gridLabels = useGridLabels('dataTable.shotNoun');
  const numberLocale = getNumberFormatLocale();

  // Restore form state when reopening after placement cancel, or after the
  // backend refused the line (`submitError`: another window or an undo took
  // the name while the line was being placed).
  const saved = dialogData as NewLineDialogData | undefined;
  const restored = saved?.savedFormState;

  // Form state. A line must have a name, unique in the project: a new one
  // starts as the first free `Line N`.
  const [initialName] = useState<string>(
    () => restored?.initialName ?? restored?.name ?? nextFreeLineName(project?.lines)
  );
  const [name, setName] = useState<string>(() => restored?.name ?? initialName);
  const [submitError, setSubmitError] = useState<string | null>(saved?.submitError ?? null);
  const nameProblem = lineNameProblem(name, project?.lines);
  // Checked here first; a refusal the backend still made is shown in the same place.
  const nameError = nameProblem
    ? lineNameProblemMessage(nameProblem, name)
    : submitError && isLineNameRefusal(submitError)
      ? submitError
      : null;
  // Surveyors / explorers of every shot entered here, prefilled with the ones
  // the last line of this session was created or imported with.
  const [initialPeople] = useState<CreditLists>(
    () => restored?.initialPeople ?? restored?.people ?? lastUsedCredit
  );
  const [people, setPeople] = useState<CreditLists>(() => restored?.people ?? initialPeople);
  const [peopleTyping, setPeopleTyping] = useState(false);
  const [date, setDate] = useState<string>(restored?.date ?? '');
  // The Section the new line goes into (#327): the one Add line was started
  // from, else none.
  const [caveSectionId, setCaveSectionId] = useState<number | null>(
    restored?.caveSectionId ?? saved?.caveSectionId ?? null
  );
  // Where it starts. The first line has nothing to join, so it defaults to the
  // map center. Any later line starts unanswered in both Survey and Data so no
  // line is joined, left unjoined, or deferred to placement without a choice.
  const stations = useMemo(
    () => (surveyData && surveyData.stationCount > 0 ? stationIndexOf(surveyData, project?.lines) : null),
    [surveyData, project?.lines]
  );
  const [initialStart] = useState<LineStart | null>(() =>
    restored?.initialStart !== undefined
      ? restored.initialStart
      : restored?.start !== undefined
        ? restored.start
        : !stations
          ? { kind: 'center' }
          : null
  );
  const [chosen, setChosen] = useState<{ start: LineStart | null; generation: number }>(() => ({
    start: restored?.start !== undefined ? restored.start : (!stations ? { kind: 'center' } : null),
    generation: restored?.startGeneration ?? openGeneration,
  }));
  const setStart = (next: LineStart | null) => setChosen({ start: next, generation: openGeneration });
  // A station or map point is an answer only while it belongs to the same open
  // project: not when the station went away (an undo), and not once another
  // copy of the project was loaded (Take the SpeleoDB version), where Station
  // IDs and local coordinates can belong to a different cave.
  const start =
    chosen.start?.kind === 'station' &&
    (chosen.generation !== openGeneration || !stations || !stationById(stations, chosen.start.stationId))
      ? null
      : chosen.start?.kind === 'point' && chosen.generation !== openGeneration
        ? null
        : chosen.start;
  // The Section picker shares its row, once the project has Sections.
  const wideStart = !project?.cave_sections?.length;
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  // Row keys are handed out from a monotonic counter and NEVER reused: the grid
  // tells rows apart by them, so a recycled key would pass a later row off as
  // the one it replaced.
  const keyCounterRef = useRef<number>(restored?.nextKey ?? 0);
  const nextKey = useCallback(() => keyCounterRef.current++, []);
  const [drafts, setDrafts] = useState<ShotDraft[]>(
    () => restored?.drafts ?? [blankRow(keyCounterRef.current++)]
  );

  // Get next available color
  const usedColors = project?.lines.map((s) => s.color) ?? [];
  const [color, setColor] = useState<string>(
    restored?.color ?? getNextLineColor(usedColors, resolvedTheme)
  );

  // --- Grid layout (persisted under its own config keys) --------------------
  const [columnOrder, setColumnOrder] = useState<string[]>([]);
  const [hiddenColumns, setHiddenColumns] = useState<ReadonlySet<string>>(
    () => new Set(DEFAULT_NEW_LINE_HIDDEN_COLUMNS)
  );
  const [columnWidths, setColumnWidths] = useState<Record<string, number>>({});
  const viewSetters = useMemo(
    () => ({ setColumnOrder, setHiddenColumns, setColumnWidths }),
    []
  );
  useNewLineViewPersistence(
    { columnOrder, hiddenColumns, columnWidths },
    viewSetters,
    DEFAULT_NEW_LINE_HIDDEN_COLUMNS
  );
  // Normalized on the way to the grid: a set stored before these columns existed
  // can leave an average AND its legs visible at once. The stored value stays the
  // user's; only what renders is repaired.
  const hiddenColumnList = useMemo(
    () => [...normalizeAngleFamilies(hiddenColumns)],
    [hiddenColumns]
  );

  // --- Chrome: column-visibility menu + expand ------------------------------
  // The dialog draws these itself (the grid's built-in toolbar is off), so the
  // column control is the same eye menu the data table uses rather than a second
  // idiom for the same job.
  const [expanded, setExpanded] = useState(false);

  /** Show/hide a group of columns together (LRUD is one row, four keys). */
  const toggleCols = useCallback((keys: string[]) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      const allVisible = keys.every((k) => !next.has(k));
      for (const k of keys) {
        if (allVisible) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  }, []);



  // --- Grid height ----------------------------------------------------------
  // Virtualization needs an explicit pixel height, and the box is either a fixed
  // 300px (less in a short window) or (expanded) whatever the window leaves, so it has to be measured.
  // The box holds nothing but the grid - the chrome row is its sibling.
  const gridBoxRef = useRef<HTMLDivElement | null>(null);
  const [gridHeight, setGridHeight] = useState(FALLBACK_GRID_HEIGHT);
  useEffect(() => {
    const el = gridBoxRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const measure = () => {
      const h = Math.max(ROW_AREA_MIN, el.clientHeight);
      setGridHeight((prev) => (Math.abs(prev - h) > 1 ? h : prev));
    };
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    measure();
    return () => ro.disconnect();
  }, []);

  // --- Rows -----------------------------------------------------------------
  // Materialized per DRAFT, not per render: the row mutators hand back the same
  // draft object for every row an edit did not touch, so one keystroke rebuilds
  // one row instead of all of them - this grid takes 5000-row pastes.
  const rowCache = useMemo(() => new WeakMap<ShotDraft, Shot>(), []);
  const rows = useMemo<Shot[]>(
    () =>
      drafts.map((d) => {
        const cached = rowCache.get(d);
        if (cached) return cached;
        const row = materializeDraft(d);
        rowCache.set(d, row);
        return row;
      }),
    [drafts, rowCache]
  );

  // One funnel for every edit path, so the row cap has a single place to report
  // from: `applyEdits` refuses edits that would grow the list past MAX_PASTE_ROWS
  // and says how many, which would otherwise vanish without a word. It is also
  // where the structural invariants live, so nothing may write `drafts` around
  // it (see onCycleShotKind).
  const applyGridEdits = useCallback(
    (edits: CellEdit[]) => {
      if (editingBlocked) return;
      // Decide the capped-paste toast BEFORE scheduling state. Reading the drop
      // count back out of the updater used to lose it: the updater can run later
      // than this function returns (so the read saw a stale 0 and the toast
      // vanished) or twice under StrictMode (which would double it). The cap is
      // only ever reached by a paste, which arrives as one batch against the
      // rows on screen, so `drafts.length` here is the same count `applyEdits`
      // would see - no updater `prev` needed.
      const droppedPastCap = countEditsPastCap(drafts.length, edits);
      // Still functional: the grid calls this once PER cleared cell when several
      // required cells are emptied at once, and each call computing from the same
      // captured `drafts` meant only the last one survived - while the grid
      // showed them all cleared, so Create could go green with a measurement the
      // user believed they had removed.
      setDrafts((current) => applyEdits(current, edits, nextKey).rows);
      if (droppedPastCap > 0) {
        showToast(
          t('newSection.pasteCapped', { count: droppedPastCap }),
          TOAST_KEYS.NEW_LINE_PASTE_CAP,
          'error'
        );
      }
    },
    [editingBlocked, drafts, nextKey, showToast, t]
  );

  // The J/R cell goes through that same funnel, addressing its row by grid
  // position like every other edit. Writing `kind` straight into the drafts
  // array skipped `normalizeRows`, so cycling the kind of the trailing blank row
  // consumed the invitation row - no fresh blank below it, nowhere left to type,
  // and Create disabled over a row the user had only tagged.
  const onCycleShotKind = useCallback(
    (shot: Shot, direction: 1 | -1, rowIndex: number) => {
      applyGridEdits([
        { row: rowIndex, colKey: 'kind', value: nextShotKind(shot.kind, direction) },
      ]);
    },
    [applyGridEdits]
  );

  const columns = useMemo(
    () =>
      buildNewLineShotColumns({
        t,
        precision,
        readOnly: editingBlocked,
        onCycleShotKind,
      }),
    [t, precision, editingBlocked, onCycleShotKind]
  );

  const setAngleMode = useCallback(
    (family: 'azimuth' | 'pitch', mode: AzimuthMode) => {
      const avgKey = family === 'azimuth' ? AZIMUTH_AVG_KEY : PITCH_AVG_KEY;
      const legIn = `${family}_in`;
      const legOut = `${family}_out`;
      const current = deriveAngleMode(hiddenColumns, avgKey, legIn, legOut);
      if (current === mode) return;
      // Incoming columns take the outgoing ones' slot - see reorderForAngleMode.
      if (current !== 'off' && mode !== 'off') {
        const keys = ANGLE_FAMILY_KEYS[family === 'azimuth' ? 'azimuth' : 'inclination'];
        setColumnOrder((prev) =>
          reorderForAngleMode(prev, columns.map((c) => c.key), keys[current], keys[mode])
        );
      }
      setHiddenColumns((prev) => applyAngleMode(prev, mode, avgKey, legIn, legOut));
    },
    [hiddenColumns, columns]
  );

  const onEdit = useCallback(
    (rowIndex: number, colKey: string, value: unknown) =>
      applyGridEdits([{ row: rowIndex, colKey, value }]),
    [applyGridEdits]
  );

  const onBatchEdit = applyGridEdits;

  // A required cell cleared back to "missing": drop the field so it reads as
  // absent to draftMissing/completeDraftData rather than keeping a stale value.
  const onClearMissing = useCallback(
    (rowIndex: number, colKey: string) =>
      applyGridEdits([{ row: rowIndex, colKey, value: undefined }]),
    [applyGridEdits]
  );

  // Columns clipped past the last one: a paste must not silently land short.
  // Text a column refuses is kept in its cell instead (`refusedText`).
  const onPasteReport = usePasteReportToast(TOAST_KEYS.NEW_LINE_PASTE);
  const refusedText = useCallback(
    (_row: Shot, rowIndex: number, colKey: string) => drafts[rowIndex]?.refused?.[colKey],
    [drafts]
  );

  const onInsertRows = useCallback(
    (beforeIndex: number, count: number) => {
      if (editingBlocked) return;
      setDrafts((prev) => insertBlankRows(prev, beforeIndex, count, nextKey));
    },
    [editingBlocked, nextKey]
  );

  const onDeleteRows = useCallback(
    (fromRow: number, toRow: number) => {
      if (editingBlocked) return;
      setDrafts((prev) => deleteRows(prev, fromRow, toRow, nextKey));
    },
    [editingBlocked, nextKey]
  );

  const onMoveRows = useCallback(
    (fromStart: number, fromEnd: number, toIndex: number) => {
      if (editingBlocked) return;
      setDrafts((prev) => moveRows(prev, fromStart, fromEnd, toIndex, nextKey));
    },
    [editingBlocked, nextKey]
  );

  // --- Missing-cell marking and the Create gate -----------------------------
  const azimuthMode = useMemo(() => deriveAzimuthMode(hiddenColumns), [hiddenColumns]);
  const inclinationMode = useMemo(
    () => deriveAngleMode(hiddenColumns, PITCH_AVG_KEY, 'pitch_in', 'pitch_out'),
    [hiddenColumns]
  );
  // Validated per DRAFT like `rows` above, so a keystroke re-checks the row it
  // changed rather than the whole grid. The cache is thrown away whenever the
  // column layout it was computed against changes.
  const missingCache = useMemo(
    () => new WeakMap<ShotDraft, ReturnType<typeof draftMissing>>(),
    [hiddenColumns, azimuthMode]
  );
  const missingByRow = useMemo(
    () =>
      drafts.map((d) => {
        const cached = missingCache.get(d);
        if (cached) return cached;
        const missing = draftMissing(d, hiddenColumns, azimuthMode);
        missingCache.set(d, missing);
        return missing;
      }),
    [drafts, missingCache, hiddenColumns, azimuthMode]
  );
  const cellClassName = useCallback(
    (_row: Shot, rowIndex: number, colKey: string) =>
      missingByRow[rowIndex]?.cells.has(colKey) ? 'sg-cell-missing' : undefined,
    [missingByRow]
  );

  // A required field whose column is hidden would block Create with nothing on
  // screen to point at: the blocker names the row, but the cell that would go
  // red is off-screen and there is no way to find it. `draftMissing` reports
  // those separately from the visible ones precisely so a host can act, so pull
  // the column back into view. This is a real unhide and persists like any
  // other - a temporary one would be undone by the layout restore on reopen,
  // putting the user straight back into the dead end.
  useEffect(() => {
    const reveal = new Set<string>();
    for (const { hiddenProblems } of missingByRow) {
      for (const problem of hiddenProblems) {
        for (const key of MISSING_PROBLEM_COLUMNS[problem] ?? []) {
          if (hiddenColumns.has(key)) reveal.add(key);
        }
      }
    }
    if (reveal.size === 0) return;
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      for (const key of reveal) next.delete(key);
      return next;
    });
  }, [missingByRow, hiddenColumns]);

  // One blank row for the grid to parse and validate pasted-in rows against,
  // before this host has created them. Only read, never written.
  const growRows = useMemo(
    () => ({ growRowTemplate: () => materializeDraft(blankRow(-1)) }),
    []
  );

  const submit = useMemo(() => summarizeSubmit(drafts), [drafts]);
  // The first cell holding text its column refused, in words, and the way there.
  const refused = useMemo(() => refusedCells(drafts), [drafts]);
  const firstRefused = refused[0];
  const refusal = useMemo(() => {
    const column = columns.find((c) => c.key === firstRefused?.colKey);
    if (!firstRefused || !column) return null;
    const words = t('newSection.refused', {
      row: firstRefused.row + 1,
      column: bareHeader(column.header),
      text: quoted(firstRefused.text),
      reason: refusalOf(column, rows[firstRefused.row]!, firstRefused.text, numberLocale, gridLabels),
    });
    return refused.length > 1 ? `${words} ${t('newSection.refusedMore', { count: refused.length - 1 })}` : words;
  }, [refused, firstRefused, columns, rows, numberLocale, gridLabels, t]);
  const [scrollTo, setScrollTo] = useState<GridScrollRequest | null>(null);
  const goToRefused = () => {
    if (!firstRefused) return;
    const { row, colKey } = firstRefused;
    // The column may have been hidden, or its angle switched, since.
    if (hiddenColumns.has(colKey)) {
      const family = (['azimuth', 'pitch'] as const).find((f) => colKey.startsWith(f));
      if (colKey === AZIMUTH_AVG_KEY) setAngleMode('azimuth', 'avg');
      else if (colKey === PITCH_AVG_KEY) setAngleMode('pitch', 'avg');
      else if (family) setAngleMode(family, 'inout');
      else toggleCols([colKey]);
    }
    setScrollTo((prev) => ({ row, colKey, focus: true, nonce: (prev?.nonce ?? 0) + 1 }));
  };
  // The first shot that will be created: blank rows are not (collectShots).
  const firstDepthIn = drafts.find((d) => !isBlankDraft(d))?.data.depth_in ?? undefined;
  const submitAllowed = canSubmit(submit) && !editingBlocked && nameError === null && start !== null && !busy;
  const lineRefusal = submitError && !isLineNameRefusal(submitError) ? submitError : null;
  const blocker = editingBlocked
    // Reopened over a lost write lock: that is why, not the mode.
    ? lineRefusal ?? t('newSection.readOnly')
    : refusal ?? (submit.incompleteRows.length > 0
      ? t('newSection.incomplete', {
          count: submit.incompleteRows.length,
          rows: submit.incompleteRows.join(', '),
        })
      : submit.completeCount === 0
        ? t('newSection.empty')
        : start === null
          ? t('newSection.start.missing')
          : lineRefusal ?? '');

  // The whole form, for when it has to come back (map start pick, Escape on
  // the map, a refusal). Includes original dirty-tracking baselines so editing
  // only the name or people still counts as dirty after a round-trip.
  const captureFormState = (
    nextStart: LineStart | null = start,
    nextGeneration: number = openGeneration,
  ): SavedFormState => ({
    name,
    initialName,
    people,
    initialPeople,
    date,
    color,
    drafts,
    nextKey: keyCounterRef.current,
    caveSectionId,
    start: nextStart,
    initialStart,
    startGeneration: nextGeneration,
  });

  // The placement step is on Survey's map: the way back goes to where the
  // form was opened, its shots and drafts with it.
  const reopenWith = (formState: SavedFormState, nextSubmitError?: string) => {
    if (!useProjectStore.getState().project) return;
    if (fromData) useUIStore.getState().setAppMode('data');
    openDialog('import', {
      savedFormState: formState,
      ...(nextSubmitError ? { submitError: nextSubmitError } : {}),
    });
  };

  // Pick a start station or point on the map right now, even with zero shots
  // or incomplete rows (bypasses submit validation), then reopen this form.
  const handlePickStartOnMap = (restoreStart: LineStart | null = start) => {
    if (editingBlocked || busy) return;
    const priorFormState = captureFormState(restoreStart, openGeneration);
    const pickLineData: LineData = {
      name: name.trim() || t('newSection.title'),
      surveyor: null,
      date: null,
      color,
      direction: null,
      quality: 1.0,
      shots: [],
    };
    trackDialogComplete('import');
    closeDialog();
    startPlacementMode(
      pickLineData,
      0,
      ({ snappedToStation, position }) => {
        const {
          project: liveProject,
          surveyData: liveSurveyData,
          projectOpenGeneration: liveGen,
        } = useProjectStore.getState();
        if (!liveProject) return;
        let pickedStart: LineStart;
        if (snappedToStation) {
          const liveIndex =
            liveSurveyData && liveSurveyData.stationCount > 0
              ? stationIndexOf(liveSurveyData, liveProject.lines)
              : null;
          const entry = liveIndex ? stationByRef(liveIndex, snappedToStation) : undefined;
          if (!entry) {
            const msg = t('newSection.start.stationGone');
            showToast(msg, TOAST_KEYS.COMMAND_FAILED, 'error');
            reopenWith(priorFormState, msg);
            return;
          }
          pickedStart = { kind: 'station', stationId: entry.id };
        } else {
          pickedStart = { kind: 'point', position: { x: position.x, y: position.y } };
        }
        reopenWith({
          ...priorFormState,
          start: pickedStart,
          startGeneration: liveGen,
        });
      },
      () => reopenWith(priorFormState),
      undefined,
      'pick-start',
    );
  };

  const handleSubmit = () => {
    if (!submitAllowed) return;
    // The people and date go on every shot (a line holds none of its own).
    const credit =
      people.surveyors.length > 0 || people.explorers.length > 0 || date !== ''
        ? { surveyors: people.surveyors, explorers: people.explorers, date: date || null }
        : null;
    const lineData: LineData = {
      name: name.trim(),
      surveyor: null,
      date: null,
      color,
      direction: null,
      quality: 1.0,
      shots: collectShots(drafts).map((shot): ShotData => (credit ? { ...shot, credit } : shot)),
    };
    setLastUsedCredit(people);

    const formState = captureFormState();
    const reopen = (nextSubmitError?: string) => reopenWith(formState, nextSubmitError);
    /** 'refused' when nothing was created: the form is back, or stays, with why.
     *  Null when it was created in a project that is no longer open. */
    const create = async (spot: NewLineSpot, refuse: (why: string) => void): Promise<LineId | 'refused' | null> => {
      const outcome = await createNewLine(lineData, caveSectionId, spot);
      if ('lineId' in outcome) return outcome.lineId;
      if ('projectChanged' in outcome) return null;
      if (outcome.lockLost) {
        // The write lock is gone: SpeleoDB's prompt first, then this form.
        if (fromData) useUIStore.getState().setAppMode('data');
        openDivergencePrompt({
          dialog: 'import',
          data: { savedFormState: formState },
          refusal: { submitError: LOCK_LOST_NOTICE() },
          survivesReload: true,
        });
      } else {
        refuse(outcome.refused);
      }
      return 'refused';
    };

    if (start.kind === 'map') {
      trackDialogComplete('import');
      closeDialog();
      startPlacementMode(
        lineData,
        0, // align station 0 to cursor
        async ({ snappedToStation, position }) => {
          const lineId = await create(snappedToStation ? { join: snappedToStation } : { at: position }, reopen);
          // In Survey the line is already where the user clicked.
          if (typeof lineId === 'number' && fromData) showNewLine(lineId, 'data');
        },
        () => reopen(),
        undefined,
        'new-line',
      );
      return;
    }

    const station = start.kind === 'station' && stations ? stationById(stations, start.stationId) : undefined;
    const spot: NewLineSpot = station
      ? { join: station.ref }
      : start.kind === 'point'
        ? { at: start.position }
        : { at: unjoinedStart(useUIStore.getState().getMapViewportCenter(), surveyData) };
    setBusy(true);
    setSubmitError(null);
    // Another dialog may take the slot meanwhile (a quit prompt): then there is
    // no form to say why in, or to close.
    const refuse = (why: string) => {
      if (mounted.current) setSubmitError(why);
      else showToast(why, TOAST_KEYS.COMMAND_FAILED, 'error');
    };
    void create(spot, refuse).then((lineId) => {
      setBusy(false);
      if (lineId === 'refused') return;
      if (mounted.current) {
        trackDialogComplete('import');
        closeDialog();
      }
      if (lineId !== null) showNewLine(lineId, fromData ? 'data' : 'survey');
    });
  };
  // Ctrl+Enter creates from anywhere in the form: Tab moves between cells in
  // the shots table, so the keyboard has no other way out of it to the button.
  // What is still being typed is taken in first, as clicking the button would:
  // a cell as plain Enter commits it, which keeps the editor open on a value
  // the column refuses (then nothing is created); any other field by leaving it.
  const submitRef = useRef(handleSubmit);
  submitRef.current = handleSubmit;
  const submitFromKeyboard = (e: ReactKeyboardEvent) => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey) || e.nativeEvent.isComposing) return;
    e.preventDefault();
    // Not the grid's too: there Ctrl+Enter is a line break (Alt+Enter still is).
    e.stopPropagation();
    if (e.repeat) return;
    const field = document.activeElement;
    const cellOpen = () => gridBoxRef.current?.querySelector('textarea') ?? null;
    const cell = cellOpen();
    if (cell && cell === field) {
      cell.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    } else if (field instanceof HTMLInputElement) {
      field.blur();
      field.focus({ preventScroll: true });
    }
    // A frame later, once what was taken in has rendered.
    requestAnimationFrame(() => {
      if (cellOpen() === null) submitRef.current();
    });
  };

  // Track if form has been modified. Any row carrying data counts, including an
  // incomplete one - discarding it still loses typing. Judged by value, the same
  // rule the grid and the Create gate use: a cleared optional leaves its key
  // behind, so counting keys offered to discard an empty grid.
  // The prefilled people are not a change; a name still being typed is.
  const peopleChanged = (['surveyors', 'explorers'] as const).some(
    (role) => people[role].map(personKey).join('\n') !== initialPeople[role].map(personKey).join('\n')
  );
  const startChanged =
    (start?.kind === 'station' || start?.kind === 'point') && !lineStartEqual(start, initialStart);
  const isDirty =
    name !== initialName ||
    peopleChanged ||
    peopleTyping ||
    date !== '' ||
    startChanged ||
    drafts.some((d) => !isBlankDraft(d));
  const peopleProps = listPeopleProps(
    people,
    (role, next) => setPeople((prev) => ({ ...prev, [role]: next(prev[role]) })),
    setPeopleTyping
  );

  return (
    <DialogWrapper
      title={t('newSection.title')}
      // Not while the line is being created: it could no longer be stopped.
      onClose={() => { if (!busy) closeDialog(); }}
      onKeyDown={submitFromKeyboard}
      size={expanded ? 'fullscreen' : '2xl'}
      overflow={expanded ? 'hidden' : 'auto'}
      isDirty={isDirty}
      data-testid="import-line-dialog"
    >
      <div className={`flex flex-col gap-4 ${expanded ? 'h-full' : ''}`} onKeyDownCapture={submitFromKeyboard}>
        {/* Metadata */}
        <div className="shrink-0 space-y-3">
          <div className="grid grid-cols-2 gap-4">
            <div>
              <label className="block text-sm text-text-secondary mb-1" htmlFor="new-line-name">
                {t('newSection.labels.name')}
              </label>
              <input
                id="new-line-name"
                type="text"
                value={name}
                onChange={(e) => {
                  setName(e.target.value);
                  setSubmitError(null);
                }}
                className="w-full"
                placeholder={t('newSection.placeholders.name')}
                aria-invalid={nameError !== null}
                {...(nameError ? { 'aria-describedby': 'new-line-name-error' } : {})}
                data-testid="line-name-input"
              />
              {nameError && (
                <p id="new-line-name-error" className="mt-1 text-sm text-error" data-testid="line-name-error">
                  {nameError}
                </p>
              )}
            </div>
            <div className="flex gap-4">
              <div className="min-w-0 flex-1">
                <label className="block text-sm text-text-secondary mb-1">
                  {t('credit.dateLabel')}
                </label>
                <OptionalDateInput
                  value={date}
                  onChange={setDate}
                  onClear={() => setDate('')}
                  label={t('credit.dateLabel')}
                  inputClassName="w-full"
                  testId="import-line-date-input"
                />
              </div>
              <div className="w-24 shrink-0">
                <label className="block text-sm text-text-secondary mb-1">
                  {t('newSection.labels.color')}
                </label>
                <input
                  type="color"
                  value={color}
                  onChange={(e) => setColor(e.target.value)}
                  className="w-full h-9"
                  data-testid="import-line-color-input"
                />
              </div>
            </div>
          </div>
          <div className={`grid gap-4 ${wideStart ? '' : 'grid-cols-2'}`}>
            <NewLineSectionSelect value={caveSectionId} onChange={setCaveSectionId} disabled={editingBlocked} />
            <LineStartField
              value={start}
              onChange={(next) => {
                setStart(next);
                setSubmitError(null);
              }}
              onPickOnMap={handlePickStartOnMap}
              stations={stations}
              depthIn={firstDepthIn}
              wide={wideStart}
              disabled={editingBlocked}
            />
          </div>
          <CreditPeopleFields
            {...peopleProps}
            layout="columns"
            disabled={editingBlocked}
            testIdPrefix="import-line"
          />
        </div>

        {/* Shots grid, under the dialog's own chrome rather than the grid's
            built-in toolbar - so the column control matches the data table's eye
            menu, and Expand can sit beside it. */}
        <div
          className={`flex flex-col overflow-hidden rounded border border-border ${
            expanded ? 'min-h-0 flex-1' : ''
          }`}
          data-testid="import-line-grid"
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border px-2 py-1">
            <span className="text-sm font-medium">{t('newSection.shots')}</span>
            <div className="flex items-center gap-2">
              {/* No warnings / line-id / shot-id rows: this line does not
                  exist yet, so the grid has none of those columns to toggle. */}
              <ShotColumnsMenu
                hidden={hiddenColumns}
                onToggle={toggleCols}
                testIdPrefix="new-line-"
                buttonTestId="new-line-columns-menu"
                dropdownTestId="new-line-columns-dropdown"
                angleModes={{
                  azimuth: { mode: azimuthMode, onPick: (m) => setAngleMode('azimuth', m) },
                  inclination: {
                    mode: inclinationMode,
                    onPick: (m) => setAngleMode('pitch', m),
                  },
                }}
              />
              <button
                type="button"
                onClick={() => setExpanded((v) => !v)}
                className="text-text-secondary hover:text-text"
                title={expanded ? t('newSection.collapse') : t('newSection.expand')}
                aria-label={expanded ? t('newSection.collapse') : t('newSection.expand')}
                data-testid="import-line-expand"
              >
                {expanded ? <ShrinkIcon size={14} /> : <ExpandIcon size={14} />}
              </button>
            </div>
          </div>
          <div
            ref={gridBoxRef}
            // Shorter in a short window, so the buttons and what they will do
            // stay on screen under it.
            className={expanded ? 'min-h-0 flex-1 overflow-hidden' : 'h-[clamp(140px,calc(90vh-420px),300px)] overflow-hidden'}
          >
          <SpreadsheetGrid<Shot>
            columns={columns}
            rows={rows}
            rowKey={(r) => r.id}
            locale={numberLocale}
            height={gridHeight}
            onEdit={onEdit}
            onBatchEdit={onBatchEdit}
            onClearMissing={onClearMissing}
            onPasteReport={onPasteReport}
            refusedText={refusedText}
            scrollTo={scrollTo}
            cellClassName={cellClassName}
            labels={gridLabels}
            testIdPrefix="new-line"
            hiddenColumns={hiddenColumnList}
            columnOrder={columnOrder}
            onColumnOrderChange={setColumnOrder}
            columnWidths={columnWidths}
            onColumnWidthsChange={setColumnWidths}
            // Every row here is provisional, so a paste may run past the last
            // one: applyEdits grows the list to fit rather than clipping a
            // spreadsheet block to the single blank row the dialog opens with.
            // The template is what those not-yet-created rows are parsed and
            // validated against, so a pasted block obeys the same column rules
            // wherever in it a given line happens to fall.
            //
            // All the row affordances are withheld together when editing is
            // blocked: offering a Delete entry or a gutter drag that silently
            // does nothing is worse than not offering it at all.
            {...(editingBlocked
              ? {}
              : { pasteGrowsRows: growRows, onInsertRows, onDeleteRows, onMoveRows })}
          />
          </div>
        </div>

        {/* Actions */}
        <div className="flex shrink-0 items-center justify-between gap-4 border-t border-border pt-4">
          <div className="min-w-0 space-y-1">
            <LineStartNote start={start} stations={stations} depthIn={firstDepthIn} wide={wideStart} returnsToData={fromData} />
            <p className="min-w-0 break-words text-sm text-error" data-testid="import-line-blocker">
              {blocker}
              {refusal !== null && !editingBlocked && (
                <>
                  {' '}
                  <button type="button" className="whitespace-nowrap underline" onClick={goToRefused} data-testid="import-line-go-to-cell">
                    {t('newSection.goToCell')}
                  </button>
                </>
              )}
            </p>
          </div>
          <div className="flex shrink-0 gap-2">
            <Button onClick={closeDialog} disabled={busy} data-testid="import-line-cancel">
              {t('common.actions.cancel')}
            </Button>
            <Button
              variant="primary"
              onClick={handleSubmit}
              disabled={!submitAllowed}
              title={nameError ?? (blocker || t('newSection.createShortcut', { shortcut: formatShortcut('Ctrl+Enter') }))}
              data-testid="import-line-create"
            >
              {t(busy ? 'newSection.creating' : start?.kind === 'map' ? 'newSection.placeOnMap' : 'newSection.create')}
            </Button>
          </div>
        </div>
      </div>
    </DialogWrapper>
  );
}
