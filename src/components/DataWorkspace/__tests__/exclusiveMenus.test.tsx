/**
 * One menu at a time across the whole Data workspace: the toolbar's menus, a
 * line's Section picker, a column's header menu, the grid's row menu, and the
 * app toolbar's own (Display, the app menu, the undo history).
 */
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getVirtualItems: () => Array.from({ length: count }, (_, index) => ({ index, key: index, start: 33 + index * 33, size: 33 })),
    getTotalSize: () => count * 33,
    scrollToIndex: vi.fn(),
  }),
}));
vi.mock('../../../utils/ipc', () => ({ invokeIpc: vi.fn(() => Promise.resolve(undefined)) }));

import '../../../i18n';
import Toolbar from '../../SingleSystemView/Toolbar';
import { DataWorkspace } from '../DataWorkspace';
import { useDataWorkspaceStore } from '../store';
import { resetDataWorkspaceViewPersistenceForTests } from '../useDataWorkspaceViewPersistence';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig, type Config } from '../../../types/config';
import { makeData, makeProject } from './dataFixtures';

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    unobserve() {}
    disconnect() {}
  });
  Element.prototype.scrollIntoView = vi.fn();
  resetDataWorkspaceViewPersistenceForTests();
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    project: makeProject(),
    surveyData: makeData(),
    surveyDataAdjusted: null,
    warnings: [],
    frozenShots: [],
    canUndo: true,
    getUndoStack: vi.fn(async () => [
      { index: 0, description: 'Update shot', timestamp: '2026-06-01T09:55:00Z', commandType: 'update_shot', previewData: { changes: [], additionalChanges: 0 } },
    ]),
  } as never);
  useUIStore.setState({ toasts: [], geometryMode: 'measured', selection: null, multiSelection: [], appMode: 'data', activeDialog: null, screenOccupants: 0, showGrid: true });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  useDataWorkspaceStore.setState({ ...useDataWorkspaceStore.getInitialState(), showLineHeaders: true, mapPaneOpen: true });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const grid = () => screen.getByRole('grid');
const at = (id: string) => screen.getByTestId(id);
/** With the app's own toolbar above, and the map pane that brings its Display menu. */
const show = () =>
  render(
    <>
      <Toolbar
        menuItems={[{ id: 'menu-row', label: 'Row', onClick: vi.fn() }]}
        onImport={vi.fn()}
        onUndo={vi.fn()}
        onRedo={vi.fn()}
        canUndo
        canRedo
        placementModeActive={false}
        dataTableFullScreen={false}
      />
      <DataWorkspace />
    </>,
  );

/** A whole press. As in WebKit on a Mac, it gives a button no focus. */
const press = (el: HTMLElement) => {
  fireEvent.mouseDown(el);
  fireEvent.mouseUp(el);
  fireEvent.click(el);
};
const rightPress = (el: HTMLElement) => {
  fireEvent.mouseDown(el, { button: 2 });
  fireEvent.contextMenu(el);
};
/** A key on a button arrives as a click alone: the page sees no press. */
const key = (el: HTMLElement) => fireEvent.click(el);

const BUTTONS = {
  'data-columns-menu': 'data-columns-button',
  'data-section-menu': 'data-line-section-1',
  'display-menu': 'display-menu-button',
  'app-menu': 'app-menu-trigger',
  'toolbar-undo-button-dropdown': 'undo-chevron',
};
type Open = () => unknown;
const buttons = (use: (el: HTMLElement) => unknown): Record<string, Open> =>
  Object.fromEntries(Object.entries(BUTTONS).map(([menu, button]) => [menu, () => use(at(button))]));
const OPEN: Record<'mouse' | 'keyboard', Record<string, Open>> = {
  mouse: {
    ...buttons(press),
    'data-lines-menu': () => press(at('data-lines-button')),
    'data-header-menu': () => rightPress(at('data-grid-header-length')),
    'data-grid-context-menu': () => rightPress(at('data-grid-cell-1-length')),
  },
  keyboard: {
    ...buttons(key),
    'data-lines-menu': () => fireEvent.keyDown(grid(), { key: 'l', code: 'KeyL', altKey: true }),
    'data-header-menu': () => fireEvent.contextMenu(at('data-grid-header-length')),
    'data-grid-context-menu': () => fireEvent.keyDown(grid(), { key: 'F10', shiftKey: true }),
  },
};
const MENUS = Object.keys(OPEN.mouse);
const openMenus = () => MENUS.filter((id) => screen.queryByTestId(id) !== null);
/** Undo reads its list before it opens. */
const open = async (how: 'mouse' | 'keyboard', menu: string) => {
  await act(async () => void OPEN[how][menu]!());
  expect(openMenus()).toEqual([menu]);
};

describe.each(['mouse', 'keyboard'] as const)('by %s', (how) => {
  it.each(MENUS)('%s gives way to every other menu, and takes its place', async (menu) => {
    show();
    for (const other of MENUS.filter((m) => m !== menu)) {
      await open(how, menu);
      await open(how, other);
    }
  });

  it('the row menu that closes leaves the keyboard with the toolbar menu that opened', async () => {
    show();
    for (const name of ['columns', 'tint', 'filter', 'view']) {
      act(() => grid().focus());
      await open('keyboard', 'data-grid-context-menu');
      expect(at('data-grid-context-menu')).toContainElement(document.activeElement as HTMLElement);
      (how === 'mouse' ? press : key)(at(`data-${name}-button`));
      expect(screen.queryByTestId('data-grid-context-menu')).toBeNull();
      expect(at(`data-${name}-menu`)).toBeInTheDocument();
      expect(at(`data-${name}-button`)).toHaveFocus();
    }
  });
});

it('one line\'s Section picker replaces another\'s', () => {
  show();
  press(at('data-line-section-1'));
  press(at('data-line-section-2'));
  expect(screen.getAllByTestId('data-section-menu')).toHaveLength(1);
  expect(at('data-line-section-1')).toHaveAttribute('aria-expanded', 'false');
  expect(at('data-line-section-2')).toHaveAttribute('aria-expanded', 'true');
});

it.each([
  ['the row menu', 'data-grid-context-menu', () => undefined],
  ['an entry of a header menu', 'data-header-menu', () => at('data-header-menu-sort-asc').focus()],
])('Alt+L over %s goes back to the table on Escape', async (_, menu, enter) => {
  show();
  act(() => grid().focus());
  await open('keyboard', menu);
  act(enter);
  fireEvent.keyDown(document.activeElement!, { key: 'l', code: 'KeyL', altKey: true });
  expect(openMenus()).toEqual(['data-lines-menu']);
  expect(at('data-lines-search')).toHaveFocus();
  fireEvent.keyDown(at('data-lines-search'), { key: 'Escape' });
  expect(openMenus()).toEqual([]);
  expect(grid()).toHaveFocus();
});

it('Display stays under its own Grid spacing list, and Alt+L replaces both', () => {
  show();
  press(at('display-menu-button'));
  press(at('grid-spacing-select'));
  expect(at('grid-spacing-select-listbox')).toBeInTheDocument();
  expect(openMenus()).toEqual(['display-menu']);
  act(() => at('grid-spacing-select').focus());
  fireEvent.keyDown(at('grid-spacing-select'), { key: 'l', code: 'KeyL', altKey: true });
  expect(screen.queryByTestId('grid-spacing-select-listbox')).toBeNull();
  expect(openMenus()).toEqual(['data-lines-menu']);
  fireEvent.keyDown(at('data-lines-search'), { key: 'Escape' });
  expect(at('display-menu-button')).toHaveFocus();
});

it('a pointer passing over Undo leaves the open menu alone; with none open it shows the history', async () => {
  show();
  const undo = at('toolbar-undo-button').parentElement!;
  press(at('data-filter-button'));
  fireEvent.change(at('data-filter-add-value'), { target: { value: '12' } });
  const hover = async () => {
    vi.useFakeTimers();
    fireEvent.mouseEnter(undo);
    await act(async () => void (await vi.advanceTimersByTimeAsync(400)));
    vi.useRealTimers();
  };
  await hover();
  expect(openMenus()).toEqual([]);
  expect(at('data-filter-add-value')).toHaveValue('12');
  press(at('data-filter-button'));
  await hover();
  expect(openMenus()).toEqual(['toolbar-undo-button-dropdown']);
});

it('a Section picker whose row a find hides does not open again with the row', async () => {
  render(<StrictMode><DataWorkspace /></StrictMode>);
  press(at('data-line-section-1'));
  await act(async () => {});
  expect(at('data-section-menu')).toBeInTheDocument();
  const { setSearch } = useDataWorkspaceStore.getState();
  await act(async () => setSearch({ open: true, query: 'no such text', onlyMatchingRows: true }));
  expect(screen.queryByRole('grid')).toBeNull();
  expect(useDataWorkspaceStore.getState().sectionMenu).toBeNull();
  press(at('data-find-options'));
  await act(async () => void fireEvent.click(at('data-find-only-matching')));
  expect(grid()).toBeInTheDocument();
  expect(screen.queryByTestId('data-section-menu')).toBeNull();
  expect(at('data-find-options-menu')).toBeInTheDocument();
});
