import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import '../../../../i18n';

vi.mock('../../../../hooks/useEditingBlocked', () => ({
  isEditingBlockedNow: () => false,
  useEditingBlocked: () => false,
}));

import { UNGROUPED_GROUP_ID as UNASSIGNED } from '../../../../store/sectionsViewSlice';
import { useProjectStore } from '../../../../store/projectStore';
import { useUIStore } from '../../../../store/uiStore';
import { linesOnly } from '../../model/lineScope';
import { makeProject, SECTIONS, type LineSeed } from '../../model/__tests__/fixtures';
import { useDataWorkspaceStore } from '../../store';
import { Harness, makeModel, resetStore } from './harness';

/** Upper level: Main, Side. Lower level: Sump 7. Unassigned: Loose. */
const LINES: LineSeed[] = [
  { id: 1, name: 'Main', section: 7, shots: [{ length: 10 }, { length: 35 }] },
  { id: 2, name: 'Side', section: 7, shots: [{ length: 12 }] },
  { id: 3, name: 'Sump 7', section: 8, shots: [{ length: 8 }] },
  { id: 4, name: 'Loose', shots: [{ length: 9 }] },
];

const store = () => useDataWorkspaceStore.getState();
const scope = () => store().filters.scope;
const model = (lines = LINES, sections = SECTIONS) => makeModel({ project: makeProject(lines, sections) }, lines);
const search = () => screen.getByTestId('data-lines-search');
const type = (value: string) => fireEvent.change(search(), { target: { value } });
const press = (key: string) => fireEvent.keyDown(search(), { key });
const rowKeys = () => screen.getByTestId('harness-rows').textContent!.split(' ').filter((k) => k.startsWith('sec:'));
/** The row the keyboard's cursor is on. */
const cursor = () => {
  const id = search().getAttribute('aria-activedescendant');
  return id === null ? null : (document.getElementById(id)?.getAttribute('aria-label') ?? document.getElementById(id)?.textContent);
};

function open(m = model()) {
  const view = render(<Harness model={m} />);
  fireEvent.click(screen.getByTestId('data-lines-button'));
  return view;
}

beforeEach(() => {
  resetStore();
  // jsdom has no layout, and no scrollIntoView.
  Element.prototype.scrollIntoView = vi.fn();
  useUIStore.setState({ appMode: 'data', activeDialog: null, selectionAnnouncement: '', placementMode: null });
});

describe('Lines menu: Sections', () => {
  it('opens on the Sections and Unassigned, their lines closed', () => {
    open();
    expect(screen.getByTestId('data-lines-group-name-7')).toHaveTextContent('Upper level');
    expect(screen.getByTestId('data-lines-group-count-7')).toHaveTextContent('2 lines');
    expect(screen.getByTestId('data-lines-group-name-unassigned')).toHaveTextContent('Unassigned');
    expect(screen.getByTestId('data-lines-group-count-unassigned')).toHaveTextContent('1 line');
    expect(screen.queryByTestId('data-lines-item-1')).toBeNull();
    fireEvent.click(screen.getByTestId('data-lines-expand-7'));
    expect(screen.getByTestId('data-lines-item-1')).toBeChecked();
    fireEvent.click(screen.getByTestId('data-lines-expand-7'));
    expect(screen.queryByTestId('data-lines-item-1')).toBeNull();
  });

  it('type a Section name, Enter: only its lines, named on the button and the chip', () => {
    open();
    type('upper');
    expect(cursor()).toBe('Upper level, 2 lines');
    expect(within(screen.getByTestId('data-lines-group-name-7')).getByText('Upper').tagName).toBe('MARK');
    press('Enter');
    expect(scope()).toEqual({ groupIds: [7], lineIds: [], heldLineIds: [1, 2] });
    expect(rowKeys()).toEqual(['sec:1', 'sec:2']);
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
    expect(screen.getByTestId('data-lines-button')).toHaveTextContent('Upper level');
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Upper level (2 lines)');
    expect(useUIStore.getState().selectionAnnouncement).toBe('The table shows Upper level (2 lines)');
    fireEvent.click(screen.getByTestId('data-chip-lines-remove'));
    expect(scope()).toBeNull();
    expect(rowKeys()).toHaveLength(4);
  });

  it('Enter on a matching line shows that line without its siblings', () => {
    open();
    type('Side');
    expect(cursor()).toBe('Side');
    press('Enter');
    expect(scope()).toEqual(linesOnly([2]));
    expect(rowKeys()).toEqual(['sec:2']);
  });

  it('filters to the unassigned lines', () => {
    open();
    type('unassigned');
    press('Enter');
    expect(scope()?.groupIds).toEqual([UNASSIGNED]);
    expect(rowKeys()).toEqual(['sec:4']);
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Unassigned (1 line)');
  });

  it('a search lists the named Sections first, then the lines that match elsewhere', () => {
    open(model(LINES, [{ ...SECTIONS[0]!, name: 'Level 7' }, SECTIONS[1]!]));
    type('7');
    expect(screen.getAllByRole('treeitem').map((r) => r.getAttribute('aria-label')).slice(1)).toEqual([
      'Level 7, 2 lines', 'Main', 'Side', 'Lower level, 1 line', 'Sump 7',
    ]);
    expect(screen.getByTestId('data-lines-group-count-8')).toHaveTextContent('1 match in 1 line');
    type('zzz');
    expect(screen.getByTestId('data-lines-tree')).toHaveTextContent('No sections or lines match');
  });

  it('checkboxes: a Section on and off, a line out of it (mixed), and back', () => {
    open();
    fireEvent.click(screen.getByTestId('data-lines-group-7'));
    expect(rowKeys()).toEqual(['sec:3', 'sec:4']);
    expect(screen.getByTestId('data-lines-count')).toHaveTextContent('2 of 4 shown');
    expect(screen.getByTestId('data-lines-group-row-7')).toHaveAttribute('aria-checked', 'false');
    fireEvent.click(screen.getByTestId('data-lines-group-7'));
    expect(scope()).toBeNull();
    fireEvent.click(screen.getByTestId('data-lines-expand-7'));
    fireEvent.click(screen.getByTestId('data-lines-item-2'));
    expect(rowKeys()).toEqual(['sec:1', 'sec:3', 'sec:4']);
    expect(screen.getByTestId('data-lines-group-row-7')).toHaveAttribute('aria-checked', 'mixed');
    expect((screen.getByTestId('data-lines-group-7') as HTMLInputElement).indeterminate).toBe(true);
    fireEvent.click(screen.getByTestId('data-lines-item-2'));
    expect(scope()).toBeNull();
  });

  it('"Only" on a Section or a line keeps the menu open', () => {
    open();
    fireEvent.click(screen.getByTestId('data-lines-group-only-8'));
    expect(rowKeys()).toEqual(['sec:3']);
    fireEvent.click(screen.getByTestId('data-lines-expand-7'));
    fireEvent.click(screen.getByTestId('data-lines-only-2'));
    expect(rowKeys()).toEqual(['sec:2']);
    expect(screen.getByTestId('data-lines-button')).toHaveTextContent('Lines 1/4');
  });

  it('a Section with only some lines on opens by itself, so they show', () => {
    store().setFilters({ scope: linesOnly([2]) });
    open();
    expect(screen.getByTestId('data-lines-item-2')).toBeChecked();
    expect(screen.getByTestId('data-lines-item-1')).not.toBeChecked();
    expect(screen.queryByTestId('data-lines-item-3')).toBeNull();
  });

  it('names the Sections, then the single lines', () => {
    render(<Harness model={model()} />);
    act(() => store().setFilters({ scope: { groupIds: [7, 8], lineIds: [], heldLineIds: [] } }));
    // Two of three groups: shorter to name them.
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Upper level, Lower level (3 lines)');
    act(() => store().setFilters({ scope: { groupIds: [8], lineIds: [1], heldLineIds: [] } }));
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Lower level, Main (2 lines)');
  });

  it('spells out two names, then counts', () => {
    const lines = ['A', 'B', 'C', 'D', 'E', 'F'].map((name, i) => ({ id: i + 1, name, ...(i < 1 ? { section: 7 } : {}), shots: [{ length: 1 }] }));
    render(<Harness model={model(lines)} />);
    act(() => store().setFilters({ scope: { groupIds: [7], lineIds: [2, 3, 4], heldLineIds: [] } }));
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Upper level, B +2 (4 lines)');
    act(() => store().setFilters({ scope: linesOnly([2, 3, 4]) }));
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Lines: B, C +1');
  });

  it('"All but" for one Section or line off in a longer list', () => {
    const more = [...SECTIONS, { id: 9, name: 'Far end', color: '#0000ff' }];
    render(<Harness model={model(LINES, more)} />);
    act(() => store().setFilters({ scope: { groupIds: [7, 9, UNASSIGNED], lineIds: [], heldLineIds: [] } }));
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('All but Lower level (3 lines)');
    // One line of a Section off reads the same.
    act(() => store().setFilters({ scope: { groupIds: [8, 9, UNASSIGNED], lineIds: [1], heldLineIds: [] } }));
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('All but Side (3 lines)');
  });

  it('long names give way in the middle on the button and the chip, the count stays', () => {
    const name = (end: string) => `The very long passage behind the second sump, branch ${end}`;
    render(<Harness model={model(LINES, [{ ...SECTIONS[0]!, name: name('A') }, { ...SECTIONS[1]!, name: name('B') }])} />);
    act(() => store().setFilters({ scope: { groupIds: [8], lineIds: [], heldLineIds: [] } }));
    expect(screen.getByTestId('data-chip-lines').textContent).toMatch(/….*branch B \(1 line\)$/);
    expect(within(screen.getByTestId('data-chip-lines')).getByTitle(`${name('B')} (1 line)`)).toBeInTheDocument();
    expect(screen.getByTestId('data-lines-button').textContent).toMatch(/….*B$/);
  });
});

describe('Lines menu: keyboard', () => {
  it('Alt+L opens it from outside a field; Escape goes back there', () => {
    render(
      <>
        <button type="button">elsewhere</button>
        <Harness model={model()} />
      </>,
    );
    const from = screen.getByText('elsewhere');
    from.focus();
    fireEvent.keyDown(from, { key: 'l', code: 'KeyL', altKey: true });
    // At once: a name typed right after must not land in the table's cell.
    expect(search()).toHaveFocus();
    press('Escape');
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
    expect(from).toHaveFocus();
    // Not while typing (Option+L is a character), in another mode or under a dialog.
    fireEvent.keyDown(screen.getByTestId('data-find-input'), { key: 'l', code: 'KeyL', altKey: true });
    act(() => useUIStore.setState({ activeDialog: 'settings' }));
    fireEvent.keyDown(from, { key: 'l', code: 'KeyL', altKey: true });
    act(() => useUIStore.setState({ activeDialog: null, appMode: 'survey' }));
    fireEvent.keyDown(from, { key: 'l', code: 'KeyL', altKey: true });
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
  });

  it('Alt+L takes the place of an open menu; Escape goes back to its button', () => {
    render(<Harness model={model()} />);
    const view = screen.getByTestId('data-view-button');
    view.focus();
    fireEvent.click(view);
    fireEvent.keyDown(view, { key: 'l', code: 'KeyL', altKey: true });
    expect(screen.queryByTestId('data-view-menu')).toBeNull();
    expect(search()).toHaveFocus();
    // Pressed again it is a character of the search, and changes nothing.
    fireEvent.keyDown(search(), { key: 'l', code: 'KeyL', altKey: true });
    expect(search()).toHaveFocus();
    press('Escape');
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
    expect(view).toHaveFocus();
  });

  it.each([
    ['a checkbox', 'data-columns-button', 'data-columns-col-length'],
    ['a radio', 'data-tint-button', 'data-tint-depth'],
    ['a button', 'data-view-button', 'data-view-collapse-all'],
    ['a list inside it', 'data-filter-button', 'data-filter-add-op'],
  ])('Alt+L from %s of an open menu; Escape goes back to the button of that menu', (_, button, inside) => {
    render(<Harness model={model()} />);
    fireEvent.click(screen.getByTestId(button));
    const at = screen.getByTestId(inside);
    at.focus();
    expect(at).toHaveFocus();
    fireEvent.keyDown(at, { key: 'l', code: 'KeyL', altKey: true });
    expect(at).not.toBeInTheDocument();
    expect(search()).toHaveFocus();
    press('Escape');
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
    expect(screen.getByTestId(button)).toHaveFocus();
  });

  it('Alt+L stays a character in a text field of an open menu', () => {
    render(<Harness model={model()} />);
    fireEvent.click(screen.getByTestId('data-filter-button'));
    const value = screen.getByTestId('data-filter-add-value');
    value.focus();
    fireEvent.keyDown(value, { key: 'l', code: 'KeyL', altKey: true });
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
    expect(value).toHaveFocus();
  });

  it('Alt+L waits for a dropdown it would not close', () => {
    render(
      <>
        <div data-dropdown-open />
        <Harness model={model()} />
      </>,
    );
    fireEvent.keyDown(document.body, { key: 'l', code: 'KeyL', altKey: true });
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
  });

  it('arrows walk the rows, Right and Left open and close, Space checks', () => {
    open();
    expect(cursor()).toBeNull();
    press('Enter');
    expect(screen.getByTestId('data-lines-menu')).toBeInTheDocument();
    press('ArrowDown');
    expect(cursor()).toContain('All lines');
    press('ArrowDown');
    expect(cursor()).toBe('Upper level, 2 lines');
    press('ArrowRight');
    expect(screen.getByTestId('data-lines-group-row-7')).toHaveAttribute('aria-expanded', 'true');
    press('ArrowRight');
    expect(cursor()).toBe('Main');
    press(' ');
    expect(rowKeys()).toEqual(['sec:2', 'sec:3', 'sec:4']);
    press('ArrowLeft');
    expect(cursor()).toBe('Upper level, 2 lines');
    press(' ');
    expect(scope()).toBeNull();
    press('ArrowLeft');
    expect(screen.queryByTestId('data-lines-item-1')).toBeNull();
    press('End');
    expect(cursor()).toBe('Unassigned, 1 line');
    press('Home');
    press(' ');
    expect(rowKeys()).toEqual([]);
    press('Enter');
    expect(scope()).toBeNull();
    expect(screen.queryByTestId('data-lines-menu')).toBeNull();
  });

  it('Space is part of a typed name until the arrows are used', () => {
    open();
    type('upper');
    press(' ');
    expect(scope()).toBeNull();
    press('ArrowDown');
    press('ArrowUp');
    press(' ');
    expect(scope()?.groupIds).toEqual([8, UNASSIGNED]);
  });

  it('a row sliding under a resting pointer does not take the cursor', () => {
    open();
    const row = screen.getByTestId('data-lines-group-row-8');
    fireEvent.mouseMove(row, { clientX: 5, clientY: 5 });
    type('upper');
    fireEvent.mouseMove(screen.getByTestId('data-lines-group-row-7'), { clientX: 5, clientY: 5 });
    press('ArrowDown');
    fireEvent.mouseMove(screen.getByTestId('data-lines-group-row-7'), { clientX: 5, clientY: 5 });
    expect(cursor()).toBe('Main');
    fireEvent.mouseMove(screen.getByTestId('data-lines-group-row-7'), { clientX: 6, clientY: 5 });
    expect(cursor()).toBe('Upper level, 2 lines');
  });

  it('starts over each time it opens', () => {
    open();
    type('lower');
    fireEvent.click(screen.getByTestId('data-lines-button'));
    fireEvent.click(screen.getByTestId('data-lines-button'));
    expect(search()).toHaveValue('');
    expect(screen.getByTestId('data-lines-group-7')).toBeInTheDocument();
  });
});

describe('a line that changes Section while the table is filtered', () => {
  const moved = LINES.map((l) => (l.id === 1 ? { ...l, section: 8 } : l.id === 4 ? { ...l, section: 7 } : l));

  it('stays when it leaves, told apart until hidden; one that joins shows at once', () => {
    const { rerender } = open();
    type('upper');
    press('Enter');
    rerender(<Harness model={model(moved)} />);
    expect(rowKeys()).toEqual(['sec:1', 'sec:2', 'sec:4']);
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Upper level (2 lines)');
    expect(screen.getByTestId('data-chip-left')).toHaveTextContent('1 line moved out, still shown');
    fireEvent.click(screen.getByTestId('data-chip-left-hide'));
    expect(rowKeys()).toEqual(['sec:2', 'sec:4']);
    expect(screen.queryByTestId('data-chip-left')).toBeNull();
    // Undone: it is a member again, and shows.
    rerender(<Harness model={model()} />);
    expect(rowKeys()).toEqual(['sec:1', 'sec:2']);
  });

  it('a new scope lets it go', () => {
    const { rerender } = open();
    type('upper');
    press('Enter');
    rerender(<Harness model={model(moved)} />);
    fireEvent.click(screen.getByTestId('data-lines-button'));
    fireEvent.click(screen.getByTestId('data-lines-group-only-7'));
    expect(rowKeys()).toEqual(['sec:2', 'sec:4']);
  });

  it('a deleted Section keeps its lines, and is named as deleted', () => {
    const { rerender } = open();
    type('upper');
    press('Enter');
    const loose = LINES.map(({ section, ...l }) => (section === 7 ? l : { ...l, ...(section === undefined ? {} : { section }) }));
    rerender(<Harness model={model(loose, [SECTIONS[1]!])} />);
    expect(screen.getByTestId('data-chip-lines')).toHaveTextContent('Deleted section (0 lines)');
    expect(screen.getByTestId('data-chip-left')).toHaveTextContent('2 lines moved out');
    expect(rowKeys()).toEqual(['sec:1', 'sec:2']);
  });

  it('the store keeps up with the project: a line that joined, then moved on, stays as well', () => {
    const at = (section: number) => makeProject(LINES.map((l) => (l.id === 3 ? { ...l, section } : l)), SECTIONS);
    act(() => useProjectStore.setState({ project: at(8) }));
    act(() => store().setFilters({ scope: { groupIds: [7], lineIds: [], heldLineIds: [1, 2] } }));
    act(() => useProjectStore.setState({ project: at(7) }));
    expect(scope()?.heldLineIds).toEqual([1, 2, 3]);
    act(() => useProjectStore.setState({ project: at(8) }));
    expect(scope()?.heldLineIds).toEqual([1, 2, 3]);
    act(() => useProjectStore.setState({ project: null }));
  });
});

describe('Add line', () => {
  it('starts the new line in the one Section shown, and nowhere otherwise', () => {
    const openDialog = vi.fn();
    useUIStore.setState({ openDialog });
    render(<Harness model={model()} />);
    fireEvent.click(screen.getByTestId('data-add-line'));
    expect(openDialog).toHaveBeenLastCalledWith('import', {});
    act(() => store().setFilters({ scope: { groupIds: [8], lineIds: [], heldLineIds: [] } }));
    fireEvent.click(screen.getByTestId('data-add-line'));
    expect(openDialog).toHaveBeenLastCalledWith('import', { caveSectionId: 8 });
    act(() => store().setFilters({ scope: { groupIds: [UNASSIGNED], lineIds: [], heldLineIds: [] } }));
    fireEvent.click(screen.getByTestId('data-add-line'));
    expect(openDialog).toHaveBeenLastCalledWith('import', {});
  });
});
