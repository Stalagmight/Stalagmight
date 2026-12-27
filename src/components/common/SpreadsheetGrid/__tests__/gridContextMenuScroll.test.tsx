import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: index,
        start: 33 + index * 33,
        size: 33,
      })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));

import { SpreadsheetGrid } from '../SpreadsheetGrid';
import type { GridColumn } from '../types';

interface Row {
  id: number;
  length: number;
}

const COLUMNS: GridColumn<Row>[] = [
  { key: 'length', header: 'Len', getValue: (r) => r.length, editable: true, kind: 'number' },
];

describe('SpreadsheetGrid GridContextMenu scroll and resize handling', () => {
  it('stays open when scrolled internally and dismisses on window resize', () => {
    const rows: Row[] = [
      { id: 1, length: 10 },
      { id: 2, length: 20 },
    ];
    render(
      <SpreadsheetGrid
        rows={rows}
        columns={COLUMNS}
        rowKey={(r) => r.id}
        onEdit={vi.fn()}
        onDeleteRows={vi.fn()}
        height={200}
        testIdPrefix="grid"
      />,
    );

    fireEvent.contextMenu(screen.getByTestId('grid-cell-0-length'), { clientX: 80, clientY: 80 });
    const menu = screen.getByTestId('grid-context-menu');
    expect(menu).toBeInTheDocument();

    // Scrolling inside the menu itself must NOT dismiss it.
    fireEvent.scroll(menu);
    expect(screen.getByTestId('grid-context-menu')).toBeInTheDocument();

    // Resizing the window dismisses the cursor-pinned menu so it cannot strand.
    fireEvent(window, new Event('resize'));
    expect(screen.queryByTestId('grid-context-menu')).toBeNull();
  });
});
