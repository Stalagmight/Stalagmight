/**
 * The strip over a table that holds a paste (#917): what it is, where it goes,
 * how much is left to fix, and the ways out. A second line offers the change
 * just made for the cells written the same way.
 *
 * It sits inside the grid's own height, above the header, so every host gets it
 * without laying it out. Its keys (F8, F9, Ctrl+Enter, Esc) are handled by
 * `usePastePreview` for the whole grid.
 */
import type { ReactNode, Ref } from 'react';
import { Button } from '../Button';
import { AlertCircleIcon, InfoIcon } from '../icons';
import { bareHeader } from './gridPastePlan';
import type { GridLabels } from './gridLabels';
import type { PastePreviewApi } from './usePastePreview';

const Key = ({ children }: { children: string }) => <kbd className="sg-kbd">{children}</kbd>;

export interface GridPasteStripProps {
  stripRef: Ref<HTMLDivElement>;
  labels: GridLabels;
  paste: PastePreviewApi;
  /** Where the values go, in the host's words. */
  where: ReactNode;
  headerOf: (colKey: string) => string;
  testIdPrefix: string;
}

export function GridPasteStrip({ stripRef, labels, paste, where, headerOf, testIdPrefix }: GridPasteStripProps) {
  const l = labels.held;
  const toFix = paste.problems.length;
  const alert = toFix > 0 || paste.blocked !== null;
  const why = paste.blocked ?? (toFix > 0 ? l.fixFirst(toFix) : undefined);
  const { offered } = paste;
  return (
    <div
      ref={stripRef}
      className="sg-paste-strip"
      role="group"
      aria-label={l.title}
      data-testid={`${testIdPrefix}-paste-strip`}
      data-to-fix={toFix}
    >
      <div className={`sg-paste-line${paste.nudged > 0 ? ` sg-paste-nudge-${paste.nudged % 2}` : ''}`}>
        <span className={alert ? 'text-error' : 'text-accent'}>{alert ? <AlertCircleIcon size={14} /> : <InfoIcon size={14} />}</span>
        <span className="sg-paste-text" role="status" data-testid={`${testIdPrefix}-paste-summary`}>
          <strong>{paste.nudged > 0 ? l.finishFirst : l.title}</strong> {where && <>{where}: </>}
          {l.values(paste.count)}
          {paste.blocked !== null ? (
            <>. <span className="text-error">{paste.blocked}</span></>
          ) : toFix > 0 ? (
            <>, <span className="whitespace-nowrap text-error">{l.toFix(toFix)}</span>.</>
          ) : paste.count > 0 ? (
            <>, {l.ready}.</>
          ) : '.'}
          {paste.gone > 0 && <> {l.gone(paste.gone)}</>}
        </span>
        <span className="sg-paste-actions">
          <Button size="sm" disabled={toFix === 0} onClick={() => paste.next(1)} data-testid={`${testIdPrefix}-paste-next`}>
            {l.next} <Key>F8</Key>
          </Button>
          <Button
            ref={paste.pasteButton}
            size="sm"
            variant="primary"
            className="sg-paste-apply"
            disabled={!paste.ready}
            title={why}
            // Holding the Enter that fixed the last cell must not also paste.
            onKeyDown={(e) => {
              if (e.key === 'Enter' && e.repeat) e.preventDefault();
            }}
            onClick={() => void paste.commit()}
            data-testid={`${testIdPrefix}-paste-apply`}
          >
            {paste.writes === 0 && toFix === 0 ? l.nothingLeft : l.apply(paste.count)}
          </Button>
          <Button size="sm" disabled={paste.busy} onClick={paste.cancel} data-testid={`${testIdPrefix}-paste-cancel`}>
            {l.cancel} <Key>Esc</Key>
          </Button>
        </span>
      </div>
      {offered && (
        <div className="sg-paste-offer" role="status" data-testid={`${testIdPrefix}-paste-offer`}>
          <span>
            {offered.habit.kind !== 'keep' && <>{l.changed(offered.from, offered.to)} </>}
            {l.alike(offered.habit, offered.list.length, bareHeader(headerOf(offered.colKey ?? '')))}
          </span>
          <Button size="sm" onClick={paste.takeOffer} data-testid={`${testIdPrefix}-paste-offer-apply`}>
            {l.changeAll(offered.habit, offered.list.length)} <Key>F9</Key>
          </Button>
        </div>
      )}
    </div>
  );
}
