/**
 * #391: the post-import receipt shown after a foreign-format import so the
 * user sees what landed without having to open the data table.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ImportReceipt } from '../../../types/ipc/ImportReceipt';

const closeDialog = vi.fn();

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) => {
      if (!opts) return key;
      return `${key}:${JSON.stringify(opts)}`;
    },
  }),
}));

const dialogData: { receipt?: ImportReceipt | undefined } = {};

vi.mock('../../../store/uiStore', () => ({
  useUIStore: (sel: (s: unknown) => unknown) => sel({ closeDialog, dialogData }),
}));

vi.mock('../../../utils/telemetry', () => ({ trackDialogComplete: vi.fn() }));

vi.mock('../DialogWrapper', () => ({
  DialogWrapper: ({ children, title }: { children: React.ReactNode; title: string }) => (
    <div>
      <div data-testid="dialog-title">{title}</div>
      {children}
    </div>
  ),
}));

vi.mock('../../common/Button', () => ({
  Button: ({ children, ...rest }: React.ComponentProps<'button'>) => (
    <button {...rest}>{children}</button>
  ),
}));

import { trackDialogComplete } from '../../../utils/telemetry';
import ImportReceiptDialog from '../ImportReceiptDialog';

const baseReceipt = (overrides: Partial<ImportReceipt> = {}): ImportReceipt => ({
  source_format: 'Ariane',
  file_name: 'cave.tml',
  lines_found: 3,
  lines_imported: 3,
  shot_count: 42,
  closures_requested: 0,
  closures_created: 0,
  unit_conversion: null,
  warnings: [],
  info: [],
  zero_datum_created: null,
  ...overrides,
});

describe('ImportReceiptDialog', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dialogData.receipt = undefined;
  });

  it('renders nothing when there is no receipt', () => {
    const { container } = render(<ImportReceiptDialog />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the line/shot counts', () => {
    dialogData.receipt = baseReceipt();
    render(<ImportReceiptDialog />);
    const summary = screen.getByTestId('import-receipt-summary').textContent ?? '';
    expect(summary).toContain('"count":3');
    expect(summary).toContain('"count":42');
  });

  it('shows the loops segment only when closures were requested', () => {
    dialogData.receipt = baseReceipt();
    const { rerender } = render(<ImportReceiptDialog />);
    expect(screen.getByTestId('import-receipt-summary').textContent).not.toContain('loops');

    dialogData.receipt = baseReceipt({ closures_requested: 2, closures_created: 2 });
    rerender(<ImportReceiptDialog />);
    expect(screen.getByTestId('import-receipt-summary').textContent).toContain(
      'dialogs.importReceipt.loops',
    );
  });

  it('shows the unit conversion line only when present, as the exact backend sentence', () => {
    dialogData.receipt = baseReceipt();
    const { rerender } = render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-unit-conversion')).not.toBeInTheDocument();

    dialogData.receipt = baseReceipt({ unit_conversion: 'Lengths converted from feet to meters' });
    rerender(<ImportReceiptDialog />);
    expect(screen.getByTestId('import-receipt-unit-conversion').textContent).toBe(
      'Lengths converted from feet to meters',
    );
  });

  it('shows the zero-datum-created line only when present, naming the line (F12c)', () => {
    dialogData.receipt = baseReceipt();
    const { rerender } = render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-zero-datum-created')).not.toBeInTheDocument();

    dialogData.receipt = baseReceipt({ zero_datum_created: 'GPS Anchor' });
    rerender(<ImportReceiptDialog />);
    expect(screen.getByTestId('import-receipt-zero-datum-created').textContent).toContain('GPS Anchor');
  });

  it('says how many GPS fixes were restored, in the open and only when some were (#765)', () => {
    dialogData.receipt = baseReceipt();
    const { rerender } = render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-gps-fixes')).not.toBeInTheDocument();

    dialogData.receipt = baseReceipt({ gps_fixes_restored: 3 });
    rerender(<ImportReceiptDialog />);
    const text = screen.getByTestId('import-receipt-gps-fixes').textContent;
    expect(text).toContain('dialogs.importReceipt.gpsFixesRestored');
    expect(text).toContain('3');
  });

  it('keeps informational notes out of the summary and renders zero-note receipts without a notes section', () => {
    dialogData.receipt = baseReceipt({ info: [] });
    const { rerender } = render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-notes-section')).not.toBeInTheDocument();
    expect(screen.queryByTestId('import-receipt-notes-toggle')).not.toBeInTheDocument();

    // Backward-compatible legacy receipt without the `info` field at all.
    const withoutInfo = { ...baseReceipt() } as ImportReceipt;
    delete (withoutInfo as Partial<ImportReceipt>).info;
    dialogData.receipt = withoutInfo;
    rerender(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-notes-section')).not.toBeInTheDocument();
  });

  it('renders a single info note collapsed below the summary and expands it as its own list item', () => {
    dialogData.receipt = baseReceipt({ info: ['3 lines are not connected to a zero datum'] });
    render(<ImportReceiptDialog />);

    // Summary must carry counts only - never inline info prose.
    expect(screen.getByTestId('import-receipt-summary').textContent).not.toContain(
      '3 lines are not connected to a zero datum',
    );

    const toggle = screen.getByTestId('import-receipt-notes-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(toggle.textContent).toContain('"count":1');
    expect(screen.queryByTestId('import-receipt-notes')).not.toBeInTheDocument();

    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByTestId('import-receipt-notes-panel');
    expect(toggle.getAttribute('aria-controls')).toBe(panel.id);
    const list = screen.getByTestId('import-receipt-notes');
    const items = list.querySelectorAll('li');
    expect(items).toHaveLength(1);
    expect(items[0]?.textContent).toBe('3 lines are not connected to a zero datum');
  });

  it('places collapsible notes below line problems and warnings, independent of warning details in both directions', () => {
    const notes = Array.from({ length: 27 }, (_, i) => `Loop note ${i + 1}`);
    dialogData.receipt = baseReceipt({
      line_problems: ['Line "Zero" was not imported: Shot Zero: 1 -> 2 has zero length'],
      warnings: ['w1', 'w2', 'w3', 'w4'],
      info: notes,
    });
    render(<ImportReceiptDialog />);

    const summary = screen.getByTestId('import-receipt-summary');
    const problems = screen.getByTestId('import-receipt-line-problems');
    const warnings = screen.getByTestId('import-receipt-warnings');
    const notesSection = screen.getByTestId('import-receipt-notes-section');
    const toggle = screen.getByTestId('import-receipt-notes-toggle');

    // Counts stay free of notes; order is summary -> line problems -> warnings -> notes.
    expect(summary.textContent).not.toContain('Loop note');
    expect(summary.compareDocumentPosition(problems) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(problems.compareDocumentPosition(warnings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(warnings.compareDocumentPosition(notesSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Direction 1: expanding notes leaves extra warnings collapsed.
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle.textContent).toContain('"count":27');
    fireEvent.click(toggle);
    const list = screen.getByTestId('import-receipt-notes');
    expect(list.querySelectorAll('li')).toHaveLength(27);
    expect(list.querySelectorAll('li')[0]?.textContent).toBe('Loop note 1');
    expect(list.querySelectorAll('li')[26]?.textContent).toBe('Loop note 27');
    expect(screen.queryByTestId('import-receipt-warnings-more')).not.toBeInTheDocument();

    // Collapse notes, then Direction 2: expanding warnings keeps notes collapsed.
    fireEvent.click(toggle);
    expect(screen.queryByTestId('import-receipt-notes')).not.toBeInTheDocument();
    fireEvent.click(screen.getByTestId('import-receipt-details'));
    const warningsMore = screen.getByTestId('import-receipt-warnings-more');
    expect(warningsMore).toBeInTheDocument();
    expect(warningsMore.compareDocumentPosition(notesSection) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByTestId('import-receipt-notes')).not.toBeInTheDocument();
  });

  it('renders 50 notes individually inside a scrollable container and toggles via keyboard', async () => {
    const user = userEvent.setup();
    const fiftyNotes = Array.from({ length: 50 }, (_, i) => `Note ${i + 1}: station archived`);
    dialogData.receipt = baseReceipt({
      warnings: ['Skipped 1 invalid line'],
      info: fiftyNotes,
    });
    render(<ImportReceiptDialog />);

    const toggle = screen.getByTestId('import-receipt-notes-toggle');
    expect(toggle.textContent).toContain('"count":50');
    toggle.focus();
    expect(toggle).toHaveFocus();

    await user.keyboard('{Enter}');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByTestId('import-receipt-notes-panel');
    expect(panel.className).toContain('overflow-y-auto');
    expect(panel.className).toContain('max-h-56');
    const list = screen.getByTestId('import-receipt-notes');
    expect(list.querySelectorAll('li')).toHaveLength(50);

    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(toggle).not.toHaveAttribute('aria-controls');
    expect(screen.queryByTestId('import-receipt-notes')).not.toBeInTheDocument();
  });

  it('counts backend overflow sentinels accurately and renders overflow outside the bullet list', () => {
    const fiftyNotes = Array.from({ length: 50 }, (_, i) => `Loop note ${i + 1}`);
    dialogData.receipt = baseReceipt({
      warnings: ['Skipped 1 line'],
      info: [...fiftyNotes, '... and 11 more notes'],
    });
    render(<ImportReceiptDialog />);

    const toggle = screen.getByTestId('import-receipt-notes-toggle');
    expect(toggle.textContent).toContain('"count":61');

    fireEvent.click(toggle);
    const list = screen.getByTestId('import-receipt-notes');
    expect(list.querySelectorAll('li')).toHaveLength(50);
    const overflow = screen.getByTestId('import-receipt-notes-overflow');
    expect(overflow.textContent).toContain('"count":11');
  });

  it('renders hostile HTML and interpolation-like note text literally without parsing HTML', () => {
    dialogData.receipt = baseReceipt({
      warnings: ['w1'],
      info: ['<img src=x onerror=alert(1)>', 'Literal {{count}} token'],
    });
    render(<ImportReceiptDialog />);

    fireEvent.click(screen.getByTestId('import-receipt-notes-toggle'));
    const list = screen.getByTestId('import-receipt-notes');
    expect(list.querySelector('img')).toBeNull();
    const items = list.querySelectorAll('li');
    expect(items).toHaveLength(2);
    expect(items[0]?.textContent).toBe('<img src=x onerror=alert(1)>');
    expect(items[1]?.textContent).toBe('Literal {{count}} token');
  });

  it('resets expanded warning and note state when a new receipt replaces the open one', () => {
    dialogData.receipt = baseReceipt({
      warnings: ['w1', 'w2', 'w3', 'w4'],
      info: ['Note A'],
    });
    const { rerender } = render(<ImportReceiptDialog />);

    fireEvent.click(screen.getByTestId('import-receipt-details'));
    fireEvent.click(screen.getByTestId('import-receipt-notes-toggle'));
    expect(screen.getByTestId('import-receipt-warnings-more')).toBeInTheDocument();
    expect(screen.getByTestId('import-receipt-notes')).toBeInTheDocument();

    dialogData.receipt = baseReceipt({
      warnings: ['x1', 'x2', 'x3', 'x4'],
      info: ['Note B'],
    });
    rerender(<ImportReceiptDialog />);

    expect(screen.queryByTestId('import-receipt-warnings-more')).not.toBeInTheDocument();
    expect(screen.queryByTestId('import-receipt-notes')).not.toBeInTheDocument();
    expect(screen.getByTestId('import-receipt-notes-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('does NOT derive a "not imported" warning from lines_found/lines_imported', () => {
    dialogData.receipt = baseReceipt({ lines_found: 5, lines_imported: 3, warnings: [] });
    render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-warnings')).not.toBeInTheDocument();
  });

  // #814: the lines an import lost or could not connect are what the user
  // most needs to read, so every one shows, above the warnings, even when the
  // warnings themselves fold behind Details.
  it('shows every line problem above the warnings, never folded', () => {
    dialogData.receipt = baseReceipt({
      warnings: ['w1', 'w2', 'w3', 'w4', 'w5'],
      line_problems: ['Line "A" was not imported: Shot A: 1 \u2192 2 has zero length', 'p2', 'p3', 'p4'],
    });
    render(<ImportReceiptDialog />);

    const problems = screen.getByTestId('import-receipt-line-problems');
    expect(problems.querySelectorAll('li')).toHaveLength(4);
    expect(problems.textContent).toContain('Line "A" was not imported: Shot A: 1 \u2192 2 has zero length');
    const warnings = screen.getByTestId('import-receipt-warnings');
    expect(
      problems.compareDocumentPosition(warnings) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it('renders no line-problems block for a receipt without the field', () => {
    dialogData.receipt = baseReceipt({ warnings: ['w1'] });
    render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-line-problems')).toBeNull();
  });

  it('hides "View details" when there are no extra warnings to expand', () => {
    dialogData.receipt = baseReceipt({ warnings: ['one'] });
    render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-details')).not.toBeInTheDocument();
  });

  it('toggles the rest of the warnings behind "View details", and its label flips to "Hide details"', () => {
    dialogData.receipt = baseReceipt({
      warnings: ['w1', 'w2', 'w3', 'w4', 'w5'],
    });
    render(<ImportReceiptDialog />);
    expect(screen.queryByTestId('import-receipt-warnings-more')).not.toBeInTheDocument();
    const detailsButton = screen.getByTestId('import-receipt-details');
    expect(detailsButton.textContent).toBe('dialogs.importReceipt.viewDetails');
    fireEvent.click(detailsButton);
    expect(screen.getByTestId('import-receipt-warnings-more').textContent).toContain('w5');
    expect(detailsButton.textContent).toBe('dialogs.importReceipt.hideDetails');
    fireEvent.click(detailsButton);
    expect(screen.queryByTestId('import-receipt-warnings-more')).not.toBeInTheDocument();
    expect(detailsButton.textContent).toBe('dialogs.importReceipt.viewDetails');
  });

  it('continuing tracks completion and closes', () => {
    dialogData.receipt = baseReceipt();
    render(<ImportReceiptDialog />);
    fireEvent.click(screen.getByTestId('import-receipt-continue'));
    expect(trackDialogComplete).toHaveBeenCalledWith('import-receipt');
    expect(closeDialog).toHaveBeenCalled();
  });
});
