/**
 * The bar above the table while a new shot is being typed: which shot it is and
 * where it goes, what it still needs, and its two ways out with their keys. It
 * follows the draft the cursor is on, and otherwise leads back to one that was
 * left unfinished (also from a sorted table, which cannot show it).
 */
import { useContext, useMemo, type ReactNode } from 'react';
import { useTranslation } from 'react-i18next';
import { useEditingBlockedNotice } from '../../hooks/useEditingBlocked';
import { useProse } from '../../hooks/useProse';
import { Prose } from '../common/Prose';
import { PlusIcon } from '../common/icons';
import { DataModelContext } from './DataModelContext';
import { useDataWorkspaceStore } from './store';
import { discardDraft, entryColumns, finishDraft, focusDraft } from './draftActions';
import { decimalsOf, fmt } from './model/ctx';
import { draftRowOf, isBlank, missingColumns, showsCarriedDepth } from './model/drafts';
import { SHOT_ARROW } from '../../utils/formatters';

function BarButton({ testId, label, hint, primary, disabled, title, onClick }: {
  testId: string;
  label: string;
  /** The key that does the same, when it does here. */
  hint?: string | undefined;
  primary?: boolean;
  disabled?: boolean;
  title?: string | undefined;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      className={`dw-draft-button ${primary ? 'dw-draft-button-primary' : ''}`}
      disabled={disabled}
      title={title}
      onClick={onClick}
      data-testid={testId}
    >
      {hint && <kbd>{hint}</kbd>}
      {label}
    </button>
  );
}

export function DataDraftBar(): ReactNode {
  const any = useDataWorkspaceStore((s) => s.drafts.some((d) => !d.saving));
  return any ? <OpenDraftBar /> : null;
}

function OpenDraftBar(): ReactNode {
  const { t } = useTranslation();
  const prose = useProse();
  const model = useContext(DataModelContext);
  const drafts = useDataWorkspaceStore((s) => s.drafts);
  const activeRowKey = useDataWorkspaceStore((s) => s.activeRowKey);
  const sorted = useDataWorkspaceStore((s) => s.sort !== null);
  const setSort = useDataWorkspaceStore((s) => s.setSort);
  const blocked = useEditingBlockedNotice();
  const open = useMemo(() => drafts.filter((d) => !d.saving), [drafts]);
  const active = open.find((d) => d.key === activeRowKey);
  const draft = active ?? open[open.length - 1];
  const row = useMemo(
    () => (model && draft ? draftRowOf(model.ctx, drafts, draft.key) : null),
    [model, drafts, draft],
  );
  if (!model || !draft || !row) return null;

  const { ctx } = model;
  const metres = (v: number) => `${fmt(ctx, v, decimalsOf(ctx).depth)} m`;
  const blank = isBlank(draft);
  const missing = missingColumns(row, entryColumns());
  const atEnd = draft.place.kind === 'end';
  const here = active !== undefined && !sorted;
  const goTo = () => {
    if (sorted) setSort(null);
    focusDraft(draft.key);
  };
  const facts = (
    <>
      {!blank && missing.length > 0 && (
        <span className="dw-draft-fact">
          {t('dataWorkspace.draft.needs', { columns: missing.map((key) => t(`dataWorkspace.headers.${key}`)).join(', ') })}
        </span>
      )}
      {showsCarriedDepth(row) && (
        <span className="dw-draft-fact dw-draft-depth">
          {t('dataWorkspace.draft.carried', { depth: metres(row.carriedDepth!), station: row.from })}
        </span>
      )}
      {row.nextDepth !== null && (
        <span className="dw-draft-fact dw-draft-depth">{t('dataWorkspace.draft.nextStarts', { depth: metres(row.nextDepth) })}</span>
      )}
    </>
  );

  return (
    <div className="dw-draft-bar" role="status" data-testid="data-draft-bar">
      <span className="dw-draft-bar-icon" aria-hidden="true">
        <PlusIcon size={14} />
      </span>
      <span className="dw-draft-bar-text sh-ppill-clip" data-testid="data-draft-bar-text">
        <strong>
          {t(here ? 'dataWorkspace.draft.title' : 'dataWorkspace.draft.unfinished', { count: open.length })}
        </strong>
        <span className="dw-draft-name">{` ${row.from} ${SHOT_ARROW} ${row.to}`}</span>
        <span className="dw-draft-line">
          {' '}
          <Prose text={t('dataWorkspace.draft.onLine', { line: prose.line(row.lineId) })} />
        </span>
        {here && facts}
      </span>
      <span className="ml-auto flex shrink-0 items-center gap-1.5">
        {!here ? (
          <BarButton primary testId="data-draft-go-to" label={t('dataWorkspace.draft.goTo')} onClick={goTo} />
        ) : !blank && (
          <BarButton
            primary
            testId="data-draft-save"
            hint={t('dataWorkspace.shortcuts.save')}
            label={t(atEnd ? 'dataWorkspace.draft.saveNext' : 'dataWorkspace.draft.save')}
            disabled={blocked !== null}
            title={blocked ?? undefined}
            onClick={() => finishDraft(ctx, draft.key)}
          />
        )}
        {/* With nothing typed Enter gives the row up too: at the end of a line
            that is how an entry ends. */}
        <BarButton
          testId="data-draft-discard"
          hint={here ? t(blank && atEnd ? 'dataWorkspace.shortcuts.save' : 'dataWorkspace.shortcuts.discard') : undefined}
          label={t(!blank ? 'dataWorkspace.draft.discard' : atEnd ? 'dataWorkspace.draft.done' : 'dataWorkspace.draft.close')}
          onClick={() => discardDraft(draft.key)}
        />
      </span>
    </div>
  );
}
