/**
 * The bar over the table while a paste is staged: how many rows it has, the
 * places the extra ones can go (keys 1, 2, 3), what the chosen one does in
 * words, and Apply / Cancel. The table under it shows the same thing in place.
 *
 * The keys work in the table (`stagedPasteKeys.ts`), and wherever else in Data
 * the keyboard was left (a toolbar button, nowhere) as long as nothing there
 * wants them. A mouse press on the bar leaves the keyboard in the table.
 */
import { useEffect, useLayoutEffect, useRef, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useProse } from '../../hooks/useProse';
import { proseToPlain } from '../../utils/prose';
import { Button } from '../common/Button';
import { DisabledReason } from '../common/DisabledReason';
import { Prose } from '../common/Prose';
import { useDataWorkspaceStore } from './store';
import type { DataModelCtx } from './types';
import { PASTE_MODES, type PasteMode, type Stage, type StageCell, type StagedPaste } from './model/stagedPaste';
import { modeOfKey } from './stagedPasteKeys';
import type { StagedPasteControl } from './useStagedPaste';

/** Lines named one by one before "and N more". */
const NAMED_LINES = 3;

function Key({ children }: { children: ReactNode }) {
  return <kbd className="dw-paste-key">{children}</kbd>;
}

const HAS_OWN_KEYS = '[role="menu"], [role="dialog"], [role="alertdialog"], [role="listbox"], [data-dropdown-open]';

/** Whether the keys belong to what has the keyboard: the table (it handles them
 *  itself), a field, another part of the app, or an open menu or dialog. */
function ownsKeys(target: Element): boolean {
  if (target.closest('[role="grid"], input, textarea, select, [contenteditable="true"]')) return true;
  if (target !== document.body && !target.closest('[data-testid="data-workspace"]')) return true;
  return document.querySelector(HAS_OWN_KEYS) !== null;
}

const keepFocus = (e: { preventDefault: () => void }) => e.preventDefault();

export function DataPasteBar({ control, ctx }: { control: StagedPasteControl; ctx: DataModelCtx }) {
  const { paste, stage } = control;
  const sentences = useStageSentences(paste, stage);
  return (
    <>
      {/* Always mounted, so a screen reader hears it when it fills. */}
      <span className="sr-only" role="status" data-testid="data-paste-announce">
        {sentences.map(({ text }) => proseToPlain(text)).join(' ')}
      </span>
      {paste && stage && <Bar control={control} paste={paste} stage={stage} ctx={ctx} sentences={sentences} />}
    </>
  );
}

interface Sentence {
  text: string;
  tone?: 'warning' | 'error';
}

function Bar({
  control,
  paste,
  stage,
  ctx,
  sentences,
}: {
  control: StagedPasteControl;
  paste: StagedPaste;
  stage: Stage;
  ctx: DataModelCtx;
  sentences: readonly Sentence[];
}) {
  const { t } = useTranslation();
  const ref = useRef<HTMLDivElement>(null);
  // Closed with the keyboard in the bar: back to the table.
  useLayoutEffect(() => {
    const bar = ref.current;
    return () => {
      if (!bar?.contains(document.activeElement)) return;
      const grid = bar.closest('[data-testid="data-workspace"]')?.querySelector<HTMLElement>('[role="grid"]');
      queueMicrotask(() => grid?.focus({ preventScroll: true }));
    };
  }, []);

  const { cancel, proceed, commitEditor } = control;
  // Mouse presses keep grid focus, so blur cannot commit a pending correction.
  const choose = (mode: PasteMode) => {
    if (commitEditor.current?.() !== false) control.choose(mode);
  };
  const goOn = () => {
    if (commitEditor.current?.() === false) return;
    const next = proceed();
    if (!next) return;
    const { rowKey, colKey, state } = next;
    useDataWorkspaceStore.getState().requestFocus({ rowKey, colKey, takeFocus: true, edit: state !== 'locked' });
  };
  const goOnRef = useRef(goOn);
  goOnRef.current = goOn;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey || e.repeat || !(e.target instanceof Element) || ownsKeys(e.target)) return;
      const mode = modeOfKey(e);
      if (mode) choose(mode);
      else if (e.key === 'Escape') cancel();
      // On a button Enter presses the button.
      else if (e.key === 'Enter' && e.target === document.body) goOnRef.current();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [choose, cancel]);

  const lineName = (id: number) => ctx.lineNames.get(id) ?? '';
  const spillLines = [...new Set(paste.spill.map((p) => Number(p.rowKey.split(':')[1])))];
  // The row count stays in view when a long line name does not.
  const labels: Record<PasteMode, [string, string?]> = {
    fit: [t('dataWorkspace.staged.fit', { line: lineName(paste.lineId) }), `(${paste.fit.length})`],
    append: [t('dataWorkspace.staged.append', { count: paste.append.reduce((n, p) => Math.max(n, p.step), 0) })],
    spill: [
      spillLines.length === 1
        ? t('dataWorkspace.staged.spill', { line: lineName(spillLines[0]!) })
        : t('dataWorkspace.staged.spillMany', { count: spillLines.length }),
      `(${paste.spill.length})`,
    ],
  };
  const fixable = stage.problems.filter((p) => p.state !== 'locked').length;
  const stuck = stage.problems.length > 0 && fixable === 0;

  return (
    <div ref={ref} className="dw-paste-bar" role="group" aria-label={t('dataWorkspace.staged.title', { count: paste.lines.length })} data-testid="data-paste-bar">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="mr-1 shrink-0 font-semibold" data-testid="data-paste-title">
          {t('dataWorkspace.staged.title', { count: paste.lines.length })}
        </span>
        {PASTE_MODES.map((mode, i) => {
          const block = paste.blocked[mode];
          const button = (
            <button
              type="button"
              className="dw-paste-mode"
              aria-pressed={stage.mode === mode}
              aria-disabled={block !== null || undefined}
              title={block ? undefined : labels[mode].join(' ')}
              onMouseDown={keepFocus}
              onClick={() => choose(mode)}
              data-testid={`data-paste-${mode}`}
            >
              <Key>{i + 1}</Key>
              <span className="truncate">{block ? t(`dataWorkspace.staged.unavailable.${mode}`) : labels[mode][0]}</span>
              {!block && labels[mode][1] && <span className="shrink-0">{` ${labels[mode][1]}`}</span>}
            </button>
          );
          return block ? (
            <DisabledReason
              key={mode}
              placement="below"
              reason={t(`dataWorkspace.staged.blocked.${block}`, { line: lineName(paste.lineId) })}
              testId={`data-paste-${mode}-reason`}
            >
              {button}
            </DisabledReason>
          ) : (
            <span key={mode} className="contents">
              {button}
            </span>
          );
        })}
        <span className="ml-auto flex shrink-0 items-center gap-2">
          <Button
            variant="primary"
            size="sm"
            className="dw-paste-action"
            disabled={stage.mode === null || stuck || paste.applying}
            onMouseDown={keepFocus}
            onClick={goOn}
            data-testid="data-paste-apply"
          >
            <Key>Enter</Key>
            {fixable > 0 ? t('dataWorkspace.staged.next') : t('dataWorkspace.staged.apply')}
          </Button>
          <Button
            variant="secondary"
            size="sm"
            className="dw-paste-action"
            disabled={paste.applying}
            onMouseDown={keepFocus}
            onClick={cancel}
            data-testid="data-paste-cancel"
          >
            <Key>Esc</Key>
            {t('dataWorkspace.staged.cancel')}
          </Button>
        </span>
      </div>
      <div className="dw-paste-detail" data-testid="data-paste-detail">
        {sentences.map(({ text, tone }) => (
          <span key={text} className={tone === 'error' ? 'text-error' : tone === 'warning' ? 'text-warning-text' : undefined}>
            <Prose text={text} />
          </span>
        ))}
      </div>
    </div>
  );
}

/** What the chosen mode does, and what is still in its way. */
function useStageSentences(paste: StagedPaste | null, stage: Stage | null): Sentence[] {
  const { t } = useTranslation();
  const prose = useProse();
  if (!paste || !stage) return [];
  const line = prose.line(paste.lineId);
  const { problems, leftOut, created, otherLines } = stage;
  const list = (ids: readonly number[], each: (id: number) => string) => {
    const named = ids.slice(0, NAMED_LINES).map(each);
    const more = ids.length - named.length;
    return more > 0 ? t('dataWorkspace.staged.andMore', { list: named.join(', '), count: more }) : named.join(', ');
  };

  const out: Sentence[] = [];
  if (stage.mode === null || stage.mode === 'fit') {
    // In a sorted table, or a selection across lines, no line has run out.
    const which = paste.blocked.append === 'sorted' || paste.blocked.append === 'fills' ? 'elsewhere' : 'over';
    out.push({ text: t(`dataWorkspace.staged.${which}${stage.mode === null ? '' : 'LeftOut'}`, { count: paste.lines.length - paste.fit.length, line }) });
    if (stage.mode === null) out.push({ text: t('dataWorkspace.staged.chooseFirst') });
  } else if (stage.mode === 'append') {
    out.push({ text: t('dataWorkspace.staged.adds', { count: created, line }) });
  } else {
    const counts = new Map(otherLines.map((l) => [l.lineId, l.count]));
    const only = otherLines.length === 1 ? otherLines[0] : undefined;
    const lines = list([...counts.keys()], (id) => t('dataWorkspace.staged.lineCount', { line: prose.line(id), count: counts.get(id) ?? 0 }));
    out.push({
      text: only
        ? t('dataWorkspace.staged.overwritesOn', { count: only.count, line: prose.line(only.lineId) })
        : t('dataWorkspace.staged.overwrites', { count: paste.spill.length, list: lines }),
      tone: 'warning',
    });
    if (paste.hiddenLines.length > 0) {
      out.push({ text: t('dataWorkspace.staged.passesOver', { list: list(paste.hiddenLines, prose.line) }), tone: 'warning' });
    }
    if (leftOut > 0) out.push({ text: t('dataWorkspace.staged.noRowLeft', { count: leftOut }) });
  }

  const missing = problems.filter((p) => p.state === 'missing').length;
  const wrong = problems.filter((p) => p.state !== 'missing');
  if (missing > 0) out.push({ text: t('dataWorkspace.staged.fillIn', { count: missing }) });
  const first = wrong[0];
  if (first) {
    out.push({ text: problemText(first, wrong.length - 1, stage, prose, t), tone: 'error' });
  }
  return out;
}

function problemText(
  cell: StageCell,
  others: number,
  stage: Stage,
  prose: ReturnType<typeof useProse>,
  t: ReturnType<typeof useTranslation>['t'],
): string {
  const row = stage.rows.find((r) => r.key === cell.rowKey);
  const name = !row
    ? ''
    : row.kind === 'append'
      ? row.slot === 'shot' ? `${row.from} → ${row.to}` : row.to
      : row.kind === 'shot'
        ? prose.shotAt(row.lineId, row.shotIndex, true)
        : row.kind === 'station'
          ? prose.station({ line_id: row.lineId, station_index: row.stationIndex }, true)
          : prose.line(row.lineId);
  return t(others > 0 ? 'dataWorkspace.staged.wrongAndMore' : 'dataWorkspace.staged.wrong', {
    count: others,
    row: name,
    column: t(`dataWorkspace.headers.${cell.colKey}`),
    reason: cell.reason ? t(cell.reason) : '',
  });
}
