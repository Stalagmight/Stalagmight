/** The status bar's words, and that it is built to wrap rather than cut (#926). */
import { describe, expect, it } from 'vitest';
import { createStore } from 'zustand';
import { render, screen } from '@testing-library/react';
import '../../../i18n';
import { DataStatusBar } from '../DataStatusBar';
import type { SelectionSummary } from '../selectionSummary';
import type { DataView } from '../types';
import { buildDataRows } from '../model/rows';
import { makeCtx } from './dataFixtures';

const ctx = makeCtx();
const rows = buildDataRows(ctx.data, { showLineHeaders: true });
const view = { rows, surveyOrder: true, filteredCount: rows.filter((r) => r.kind !== 'line').length } as unknown as DataView;
const selection: SelectionSummary = { cells: 9, numeric: { colKey: 'length', sum: 47.8, avg: 9.56, min: 6, max: 12.5 } } as SelectionSummary;

const selectionStore = createStore<SelectionSummary | null>(() => selection);

describe('DataStatusBar', () => {
  it('says the counts and every figure of the selection', () => {
    render(<DataStatusBar view={view} ctx={ctx} selectionStore={selectionStore} />);
    expect(screen.getByTestId('data-status-counts')).toHaveTextContent('21 rows · 12 stations · 9 shots · 3 lines');
    expect(screen.getByTestId('data-status-selection')).toHaveTextContent(
      '9 cells · Σ Length 47.80 m · Avg 9.56 m · Min 6.00 m · Max 12.50 m',
    );
  });

  it('wraps between figures: none is split or cut, and no line is a fixed height', () => {
    render(<DataStatusBar view={view} ctx={ctx} selectionStore={selectionStore} />);
    const bar = screen.getByTestId('data-status-bar');
    expect(bar).toHaveClass('flex-wrap', 'min-h-6');
    expect(bar.querySelector('.truncate')).toBeNull();
    const figures = [...screen.getByTestId('data-status-selection').querySelectorAll('span')];
    expect(figures.map((f) => f.textContent)).toContain('Max 12.50 m');
    for (const figure of figures) expect(figure).toHaveClass('whitespace-nowrap');
  });
});
