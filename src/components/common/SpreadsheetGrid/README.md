# SpreadsheetGrid

A self-contained, **library-free**, Excel-like editing grid for issue #61.

> **Clean-room provenance:** implemented from observable spreadsheet behaviour
> (Excel / Google Sheets) and commodity algorithms only. No third-party grid
> library source was read or referenced.

It backs the survey data table (`DataTable.tsx`), the raw table view
(`RawTableView.tsx`), the dialog-embedded shot table (`ShotTableEditor.tsx`,
#401), Plan mode's gas tables (`SegmentsTable.tsx` / `CylindersTable.tsx`,
#403) and the full-project Data workspace (`src/components/DataWorkspace/`).

Module map: `SpreadsheetGrid.tsx` (state, keyboard, clipboard, drags),
`GridRow.tsx` (memoized row / group band), `GridHeaderRow.tsx` (+ the
`headerCorner` content) + `GridSortButton.tsx`, `GridOverlays.tsx` (selection,
marquees, editor, drop lines), `GridSpanLayer.tsx` (`spanCells`),
`GridContextMenu.tsx`, `usePastePreview.ts` + `pastePreview.ts` +
`GridPasteStrip.tsx` (a held paste), `GridCellProblem.tsx` (the words beside a
refused value), `useGridScrollRequests.ts` (`selectedRow` / `scrollTo`), `useFirstVisibleRow.ts` (the corner's scroll index), and the pure
helpers `gridGeometry`, `gridClipboard`, `gridPastePlan` (what each pasted value
would do), `pasteHabits` ("the same change for the others"), `gridCellCopy`
(fill and cut-and-drop), `gridClear`, `gridApplicable`, `gridMarks`,
`gridAutoFit`, `gridActivate`, `gridColumnMove` (header drag-to-reorder +
`constrainColumnOrder`).

## Features

- Roving **active cell** + keyboard nav: arrows (no wrap), Tab/Shift+Tab (skips
  read-only columns, wraps rows), Enter/Shift+Enter, Home/End, Ctrl+Home/End,
  PageUp/PageDown. **Enter** goes to the next row the column applies to, and at
  the end of a run of Tabs back to the column the run began in. At the last row
  it waits: when the host then appends a row, the active cell moves there.
- **Type-to-edit** (printable key seeds the editor), **F2** / double-click to
  edit in place, **Esc** cancels, **Enter** commits + advances. A cell the user
  has scrolled away from is brought back into view when an editor opens on it,
  the host's popover (`openEditor`) included, or its `activate` runs.
- **Rectangular selection**: click, Shift+click, Shift+Arrow, mouse drag,
  Ctrl/Cmd+A. The selection rectangle is drawn as a single **overlay** computed
  from row height + column-width offsets, so it survives row virtualization
  (off-screen rows unmount).
- **Copy / cut / paste** single cells and ranges, including **paste from external
  spreadsheets** (TSV on the clipboard) with locale-aware number parsing,
  1×1-fills-selection, integer-multiple tiling, and clip-to-bounds. A cut clears
  its source on **paste** (Esc cancels it); pasting the grid's own copy moves the
  raw values, so full numeric precision survives the display formatting.
- **Fill** down (Ctrl/Cmd+D), right (Ctrl/Cmd+R), and via the drag fill-handle -
  copy-fill only (the selection block is tiled across the extension; no numeric
  auto-series, deliberate for survey data).
- **Delete/Backspace** clears the selected cells (never writes 0 into a required
  numeric column). On rows picked as rows (the gutter, Shift+Space) it deletes
  them when the host wires `onDeleteRows`, and never empties them instead. A
  drag across every column or select-all counts as rows too where the host asks
  before it deletes (`RowDelete.asks`); where it deletes at once they stay cells.
  One function (`gridDelete.ts`) decides it for the key, the menu's order and
  the shortcut the menu prints. `describeRowDelete` names the delete or refuses it
  with a reason, which the menu shows and `onRowDeleteRefused` reports.
- **Column hiding** (controlled `hiddenColumns`, read-only to the grid - hosts
  own the Columns menu) and **reordering** (controlled `columnOrder`, header
  drag).
- **Host sync props**: `selectedRow` (moves the active cell to an externally
  selected row, e.g. from the map; never loops back through
  `onActiveCellChange`), `hoveredRow` (tints a row with `sg-row-hover`),
  `rowClassName(row, i)` (extra per-row class, e.g. a frozen-row tint), and
  `onRowHover`. The active row carries `data-active="true"`.
- **Gutter customization**: `rowLabel(row, i)` renders a custom gutter label
  (e.g. a domain-id pill) instead of the 1-based row number; pair with
  `gutterWidth` when the label needs more than the default 48px. The gutter
  participates in row hover/selection like any cell.
- **Chrome embedding**: the grid renders no chrome of its own (but for the strip
  of a held paste, below) - every host folds it into its own header. Subscribe to `onSelectionChange` (selection dims +
  active cell) to render a name-box indicator there.
- **Mixed row kinds**: `GridColumn.isApplicable(row, i)` blanks a column on rows
  it does not apply to (a plain blank `sg-cell-na`, never edited, copied as '', skipped
  by Tab); `groupRowContent` turns a row into one full-width header band.
- **Header sorting** (host-owned order): `sortable` columns get a chevron button;
  `sort` draws the direction + `aria-sort`, `onSortChange` gets the next state.
- **Find highlighting** (`cellMarks`), **row tints** (`rowStyle` +
  `--sg-row-tint`), host **scroll requests** (`scrollTo`) and an index-state
  reset for re-sorted / re-filtered rows (`rowsVersion`).
- **Memoized rows** (`GridRow.tsx`): a selection, hover or edit move re-renders
  only the rows whose own state changed, not every visible row.
- **Context menu** by right click, long press, the Menu key or Shift+F10; arrows,
  Home / End and Escape work in it. The focus is back in the grid before an entry
  acts. Inserting rows puts the active cell in the first new one.

## A value a cell cannot take

`judgeCell` (`gridPastePlan.ts`) is the one rule, for typing and pasting: `ok`,
`same` (what the cell already holds: never an error, never a write), `invalid`
(with the column's reason: `validate`, `unreadable`, `fixHint`) or `locked` (not
editable and the value differs; `lockedReason`).

- **Typed**: the editor stays open with the reason beside it (`GridCellProblem`)
  until the draft changes. A press elsewhere in the grid, or a lost focus, does
  not drop it; Esc does.
- **Pasted**, by what the host passes:
  - `pastePreview` (a host whose rows ARE the data): a paste with any `invalid`
    or `locked` cell is **held**. The host stores the `PastePreview` value and
    hands it back, so it survives the grid; the grid draws it, edits it, and
    emits ONE `onBatchEdit` when it is finished. `onBatchEdit` may return a
    promise of whether it was written: `false` keeps the preview open. Rows are
    named by key and re-judged on every render, so a sort, a deleted row or a
    lock that arrives meanwhile is seen. A host whose `rowKey` says where a
    row is gives `rowId`, what it is. `growFrom` marks the first row that is
    an invitation (rows from there on are remembered by place), `describe` words
    the destination, and `blocked` says why nothing can be written now.
  - `refusedText` (a host whose rows are a FORM): the good values are applied and
    refused text comes as `CellEdit.refused` (`value` undefined), for the host to
    keep and return from `refusedText`. A later edit without `refused` settles
    the cell. The host must not submit while one is left. A paste that would
    change a locked cell is refused whole.
  - neither: good values are applied, and `onPasteReport` counts the `invalid`
    and `locked` ones apart.

All edits are **coerced** (locale-aware) and emitted via callbacks; the grid never
mutates your data. Multi-cell paste/fill/clear go through `onBatchEdit` so the
host can record them as **one undo unit**.

## Domain hooks (for integration)

Survey-specific behaviour plugs in through `GridColumn`, keeping the grid generic:

- `editable` / `isEditable(row, i)` - read-only vs editable; use `isEditable` for
  frozen rows (`isShotFrozen`) and closure-adjusted (`geometryReadOnly`) mode.
- `kind: 'number' | 'number-nullable' | 'text'` - default coercion + type-to-edit
  gating.
- `parse(raw, row)` - custom coercion (e.g. the `_azimuth_avg` delta field);
  return `undefined` to **skip** a write.
- `format(value, row)` / `render(row, i)` - display + clipboard text, and rich
  cells (badges, dropdowns, icons).

## Required cells

A column is **required** when it has no value for an empty cell: its `parse('')`
returns `undefined`, as the default parser of `kind: 'number'` does, or it says
so with `required: true` (Data's station name, whose parser passes over a blank
in a paste). What an empty cell can mean then depends on the row:

- **Stored rows** (the default) hold a reading there, so the grid never draws
  the cell empty while the record keeps its value: the user could not tell, the
  totals would still count it, and Undo would step past it to an older edit
  (#918). There is no "cleared" state to keep or to undo.
  - **Delete / Backspace on one such cell** (and the menu's **Replace ...**)
    opens the editor empty, the stored value as its placeholder. The editor is
    red (`sg-editor-issue`) and a note under it says what the keys do
    (`${prefix}-cell-editor-note`). A typed value commits through `onEdit` like
    any other. Enter, Tab, Escape, an arrow key or a click elsewhere on the
    empty editor keep the reading. So does emptying an editor opened any other
    way.
  - **Ctrl/Cmd+Z** in that editor takes back the typing, then closes it, and goes
    no further, held down or not. The toolbar's Undo closes an open editor of any
    kind, unwritten, instead of stepping the history (`cancelOpenCellEdit`); Redo
    saves it like a click anywhere else.
  - **A clear of several cells** clears the optional ones in one batch and
    leaves the required ones, which flash; `onCellsKept` tells the host to
    say so. `onLockedEdit` speaks up only when the clear did nothing at all. The
    menu entry names both beforehand (`clearMenuEntry`), and is off when nothing
    would change. A `keepInRangeClear` column (the shot kind, whose '' parses to
    "Normal") is left alone too, unless it is all that is selected.
  - **Cut and drag-move** copy the value: the source keeps it, reported the same
    way.
  - A stored row that has **no value** for a required cell is drawn
    `sg-cell-missing`.
- **Draft rows** are no record yet, so their field can go: the grid calls
  `onClearMissing` and the host drops it. Every row is a draft when the host
  passes `onClearMissing` alone; one that mixes both says which with
  `isDraftRow` (Survey's table: saved shots and draft rows). Which blank cells of
  a draft are red is the host's call (`cellClassName`).

A draft text the cell cannot hold (`parse` gives `undefined`, or `validate` an
error) keeps the editor open on Enter / Tab, red until it is fixed, with the
reason beside it. On blur, forms keep refused text in the cell and the Data
and Survey grids keep the editor open for correction.

`fieldName` and `unitSuffix` word the notes ("Length is required ... keeps
7.9 m"); without them the header stands in.

## Mixed-row / workspace props (exact semantics)

All optional; a host that passes none of them gets the grid as before. Every
per-row/per-cell callback runs during render for each VISIBLE row/cell (and the
applicability ones also once per cell in bulk paths), so keep them O(1).

- **`GridColumn.isApplicable(row, i)`** (default true). `false` = not applicable
  (N/A): the cell renders blank with class `sg-cell-na` and NO `getValue` /
  `format` / `render` / `cellClassName` / `cellMarks` call. It never takes an
  edit (type-to-edit, F2, double-click, Space/activate, `openEditor`, paste,
  fill, clear, cut-move). An EXTERNAL paste passes over a
  row where NONE of the target columns applies: that row consumes no clipboard
  line, so a column of values copied from another spreadsheet lands on
  consecutive shots rather than every other value falling into a station gap
  (`placePaste`'s `rowTakes`). A row where some target columns apply takes a line
  it can hold; a line with a value in one of its N/A columns goes on to the next
  row that can (`lineFits`), so whole shots, Length to Comment, land on the shots
  although a station takes a comment too. A line no row can hold stays, and its
  value on the N/A cell is `locked`. A 1x1
  fill and a tile cover only the selection rows that take a column, and the
  tiling multiple counts only those rows; gap rows are not reported. The grid's
  own copy is pasted 1:1, its gaps included. It copies as ''. Tab / Shift+Tab
  skip it per row (`tabTargetWhere`); arrows and clicks still land on it.
  Ctrl+Arrow and the fill-handle double-click pass OVER N/A cells (neither data
  nor a gap). An N/A source never writes: fill skips it, an internal paste skips
  it (the stash marks it `NOT_APPLICABLE`), a cut-move carries the gap along and
  aborts only when a real value would land on an unwritable cell. The locked
  look (`sg-cell-locked`) is now only for applicable-but-not-editable cells.
- **`GridColumn.sortable`** + **`sort`** + **`onSortChange(colKey, dir | null)`**:
  with `onSortChange` set, a sortable header gets a button
  (`${prefix}-sort-${colKey}`, `data-sort-dir` = asc|desc|none) AFTER the label
  span, faint until header hover / focus and full on the sorted column. Each
  click asks for the next state of asc -> desc -> none. The grid never reorders
  rows. The sorted header gets `aria-sort` and `sg-header-sorted`; without
  `onSortChange` a sorted column shows a static indicator. The button swallows
  mousedown / dblclick / keydown, so it never selects, drags or autofits the
  column. Labels: `GridLabels.sortAscending / sortDescending / sortClear`.
- **`GridColumn.headerClassName` / `headerTitle`**: extra class / `title` on
  the header cell.
- **`cellMarks(row, i, colKey)`** -> `{ ranges, current? }`: half-open
  `[start, end)` offsets into the cell's displayed text (`format(getValue())`).
  Unsorted / overlapping / out-of-range ranges are tolerated. A plain-text
  column draws `<mark class="sg-mark">` segments, the `current` range as
  `sg-mark sg-mark-current`. The cell gets `sg-cell-match` (+
  `sg-cell-match-current` when `current` is set); custom-`render` columns get
  those classes plus `sg-cell-match-outline`, a 2px inset outline in the mark
  colour (the solid current-mark colour when focused), since no `<mark>` can
  show the match inside their content.
- **`rowStyle(row, i)`**: inline style on the row element (the grid's own
  `top` / `height` / `width` win). Set `--sg-row-tint: <css colour>` to tint the
  row (the row then gets `sg-row-tinted`); `--sg-row-tint-strength` (default
  `14%`) sets how much of it is mixed in. The tint is a translucent layer over
  every cell state (normal, N/A, locked, frozen, hover) and under the find-match
  layer and the selection fill; group bands take it too.
- **`scrollTo: { row, colKey?, align?: 'auto' | 'center' | 'top' | 'none', position?, nonce, focus? }`**:
  acts once per new `nonce` (re-send the same row with a new nonce to re-fire).
  Scrolls the row into view with `align` (`top`: to the start of the grid, or
  with the row under the header when it is further down), the column too when `colKey` names a
  visible column (otherwise the active column is kept), and makes that one cell
  the active cell and the whole selection. `position: { left, top? }` scrolls
  there first (clamped by the browser), for a host that remembers where the user
  left the grid; `align: 'none'` then stays there, whether the cell shows or not. Never calls `onActiveCellChange`. An
  out-of-range row is ignored (the nonce is still consumed). DOM focus moves to
  the grid only when `focus: true`, or (default) when focus is already in the
  grid or on `<body>`; `focus: false` never moves it. A host input (find box)
  therefore keeps focus by default.
- **`rowsVersion`**: any change (`Object.is`) clears the copy/cut marquee and
  stash, aborts a fill / cell-move / row-move drag, and collapses the selection
  to the active cell. The active cell and an open editor (with its draft, caret
  and focus) follow their row by `rowKey`; when the row is gone the cell is
  clamped and the editor cancelled WITHOUT committing. Bump it whenever row
  indexes now mean different rows (sort, filter, a row stored above).
- **`entry`** (`GridEntryFlow`): how typing runs through the host's rows.
  `continues(from, to)` false stops Enter before `to` (the end of a record list).
  `onEnter(at)` is called before Enter moves the active cell, after an open
  editor committed; `at` says the cell, whether a value was just `edited`,
  whether Shift was held (`back`) and whether the cell would stay (`end`); return
  true to take the key. `onInsert(row, where)` gets Insert / Alt+Down (`after`)
  and Alt+Up (`before`), also from an open editor, which commits first.
  `isUnsaved(row)` marks a row the host holds but has not stored: Tab cycles
  inside it, its required cells can be emptied (reported through
  `onClearMissing`; no `recordPolicy.required`), and a paste begun on stored rows
  passes over it (and the other way round).
- **`GridColumn.placeholder(row, i)`**: a hint drawn in an empty cell
  (`sg-cell-hint`), never a value: it is not copied, edited or found.
- **`groupRowContent(row, i)`**: non-null / non-false content turns the row into
  one band (`${prefix}-group-${i}`, class `sg-group-band`, row class
  `sg-row-group`) spanning the scroll width, its content sticky just right of
  the gutter. The gutter still renders `rowLabel`. A click (mousedown) on the
  band selects the row exactly like a gutter click (and notifies
  `onActiveCellChange(i, firstColKey)`); interactive children must stop
  `mousedown` + `click` propagation. Every cell of the row is N/A.
  The content element is `${prefix}-group-content-${i}`.
- **`groupContentStart: 'gutter'`** + **`groupContentInset`** (px, default 0):
  the group content is rendered as a child of the row's sticky gutter instead
  of the band (`sg-group-content sg-group-content-gutter`), absolutely placed
  `groupContentInset` px from the gutter's left edge and flowing on across the
  band. Being in the gutter it rides along with it while the grid scrolls
  sideways (it stays at the inset), and it paints above the gutter's background
  and the band (z 1 inside the gutter's z-20). It has no background, so the
  gutter's selected / active / hover tints and the band-focus outline show
  through. The gutter's `rowLabel` still renders under it (draw e.g. a rail
  elbow in the inset area). Text style is the band's (12px, header colour, not
  bold), not the gutter's. Width is capped at the measured viewport minus the
  inset (it clips there, never past the visible area). A mousedown / right-click
  on it is a gutter click / right-click (it bubbles to the gutter); hovering it
  is a band hover. Interactive children stop `mousedown` + `click` propagation
  as in band mode. The band itself, its handlers, its N/A cells and the
  band-focus selection outline are unchanged. Default `'band'` = before.
- **`headerCorner(firstVisibleRow)`**: content for the frozen top-left corner
  (above the gutter), wrapped in `${prefix}-header-corner` (`sg-corner-content`:
  left-aligned, 6px side padding, one line, ellipsis) with `title` set to its
  rendered text and `data-first-visible-row`. `firstVisibleRow` = the first row
  whose top is at or below the header's bottom edge,
  `ceil(scrollTop / ROW_HEIGHT)` (a third of a pixel of tolerance), clamped to
  the rows, -1 when there are none. The corner subscribes to the scroller's
  `scroll` itself, so scrolling re-renders only the corner and only when the
  index changes; `headerCorner` is called again only for a new index or a new
  callback identity (keep it a stable `useCallback`). Without the prop the
  corner is the empty box it was.
- **`spanCells(row, i)`** -> `{ from, to, content } | undefined`: one element
  (`${prefix}-span-${i}`, class `sg-span`, `data-span-cols="c0,c1"`) over the
  visible columns from `from` to `to` inclusive in DISPLAY order: left = the
  gutter width + the x offset of the first covered column, width = the sum of
  the covered visible widths. A hidden end clamps inward to the nearest visible
  column of the run, reversed ends are swapped, an unknown key or a run with no
  visible column draws nothing. Never drawn on a group row. It is a child of the
  row (so it virtualizes and memoizes with it) at `z-index: 2`: above the cells,
  below every overlay (selection 3, marquees 3-5, editor 20) and the sticky
  gutter (20). Transparent, `pointer-events: none` and `overflow: hidden` with
  8px side padding; its interactive descendants (`a`, `button`, `input`,
  `select`, `textarea`, `summary`, `[role=button]`, `[role=link]`,
  `[tabindex]`, `[data-sg-interactive]`) get `pointer-events: auto` and must
  stop `mousedown` + `click` propagation. A click anywhere else lands on the
  cell beneath, and the covered cells keep all their semantics (N/A, edits,
  selection, Tab). Geometry follows resize / reorder / hide. Rows are memoized
  on props, so the host signals a changed result with a new `spanCells`
  identity (like every other per-row callback). Must be O(1).
- **`constrainColumnOrder(order)`**: a header drag computes the full order its
  drop would produce (hidden columns in their slots) and passes it through
  this; the answer is normalized (unknown / repeated keys dropped, missing ones
  appended) and is what `onColumnOrderChange` receives. While dragging, the
  drop line is drawn where the block actually lands in the CURRENT layout:
  before the first visible non-block column that follows the block in the
  constrained order (the far right edge when none does). When the constrained
  order equals the current one there is no drop line, the root gets
  `sg-drop-blocked` (not-allowed cursor, faded ghost) and release does nothing.
  The moved block stays selected (leftmost to rightmost of its keys in the new
  order). Without the prop the drag behaves as before (line at the pointer,
  release always reports the order).
- **`recordPolicy`**: rows come in groups (`group(row)`) a paste must not run
  across. A paste that stays in the group it starts in is written as usual. One
  that leaves it is not: `overflow(paste)` gets every clipboard line that has a
  value, the rows of the group it fits on (`inside`), the rows of other groups
  it would land on (`outside`) and the cut cells behind it, and the host
  decides. `settle()` drops the copy / cut marquee once it is written. Double-
  clicking the fill handle stops at the end of the group too.
- **`staging`**: edits the host holds back, drawn in place. `cell(row, i, key)`
  gives a `StagedCell` (old text struck through, new text, a tone), also on a
  cell its column does not apply to; `fenceAfterRow` draws a line under a row.
  Rows the host added to `rows` for the staging are named in `inserted`, so the
  selection stays on the same cells while they come and go and a cancelled
  staging leaves the copy or cut as it was (keep `rowsVersion` on the host's own
  rows). While it is set the grid offers no context menu, move or fill handle;
  `isEditable` says which cells can be corrected. Enter calls `enter(cell,
  corrected)` and opens the cell it returns within the same key press, so a
  digit typed right after it is never lost. A paste outside `inserted` calls
  `release()` first and then runs on the rows without it.
- **`GridExtraMenuItem`**: `testId` (default `${prefix}-context-extra-${i}`),
  `disabled` (rendered, not clickable), `separatorBefore`, `first` (above the
  built-in entries), `shortcut` (key hint), `danger` (error colour); duplicate
  labels are fine. On a group row the built-in cell entries are left out, so the
  host's are the whole menu. "Delete rows" always comes last.
- **PageUp / PageDown** page by the measured viewport (scroller height minus the
  header), keeping one row of overlap. Header and gutter MOVE drags arm only
  after 4 px of travel.

### Cell class contract

State colours are `background-color` only (never the `background` shorthand,
which would wipe the layers): `sg-cell-locked`, `sg-cell-missing` (red: a
required cell without a value; the open editor's `sg-editor-issue` matches it), and the row classes `sg-row-frozen`, `sg-row-hover`,
`sg-row-draft`. Overlays are `background-image` layers driven by variables,
bottom to top: `--sg-l-tint` (row tint), `--sg-l-match` (`sg-cell-match`), and
`--sg-l-sel` (`sg-cell-sel`, every selected cell but the active one). `<mark>`
elements are content, so they paint above all of it. `sg-cell-na` has no look
of its own: a not-applicable cell is an ordinary blank cell under the same
layers.

## Usage sketch (future DataTable integration)

```tsx
import { SpreadsheetGrid, type GridColumn, type CellEdit } from '@/components/common/SpreadsheetGrid';
import { useProjectStore } from '@/store/projectStore';
import { getCurrentLocale } from '@/i18n/format';

const columns: GridColumn<Shot>[] = [
  { key: 'id', header: '#', width: 56, getValue: (s) => s.id, render: (s) => <ShotIdBlob shot={s} /> },
  { key: 'length', header: 'Length', width: 90, align: 'right', editable: true, kind: 'number',
    getValue: (s) => s.length, format: (v) => formatFixed(v as number, undefined, precision) },
  { key: 'comment', header: 'Comment', width: 240, editable: true, kind: 'text',
    getValue: (s) => s.comment ?? '' },
  // … azimuth (parse: delta), depth, etc.
];

<SpreadsheetGrid
  columns={columns}
  rows={shots}
  rowKey={(s) => s.id}
  locale={getCurrentLocale()}
  onEdit={(rowIndex, colKey, value) =>
    updateShot(sectionId, shots[rowIndex].id, { [colKey]: value })}
  onBatchEdit={(edits: CellEdit[]) =>
    executeBatch(toBatchCommands(edits))}      // one undo unit
/>
```

> **Note for the integrator:** the `BatchCommand` TS union
> (`src/types/commands.ts`) needs `update_shot` and `set_station_comment`
> variants added (the Rust `Command` enum already supports them inside `Batch`)
> so `onBatchEdit` can dispatch a single-undo batch. No Rust change / IPC regen
> needed.

Every scroll to a row (keyboard, `scrollTo`, `selectedRow`) stops it clear of the
sticky header and of a horizontal scrollbar: the virtualizer's
`scrollPaddingStart` / `scrollPaddingEnd`.

## Tests

Pure logic is unit-tested (Vitest, node env):
- `__tests__/gridClipboard.test.ts` - locale parsing, TSV serialize/parse round-trips.
- `__tests__/gridPastePlan.test.ts`, `pasteHabits.test.ts` - the verdict on a
  pasted value, the plan of a paste, and which corrections repeat.
- `__tests__/gridGeometry.test.ts` - selection math, nav (incl. read-only skip),
  paste placement (fill/tile/clip, gap rows passed over), fill targets.
- `__tests__/gridPasteOverflow.test.ts` - a paste split at the end of its group,
  line fitting, the selection across inserted rows.
- `__tests__/gridMarksAndApplicable.test.ts` - mark segmentation, applicability,
  N/A-skipping Tab order, fill extent, the sort cycle.
- `__tests__/gridNavigation.test.ts` - Enter targets, Tab runs, the insert keys,
  Ctrl+Arrow, following a row by key.
- `__tests__/gridWorkspaceLayout.test.ts` - the header drop plan with and
  without a constraint, the span-run resolver, the first-visible-row index.

Component tests (jsdom, `@tanstack/react-virtual` mocked to render every row):
- `__tests__/spreadsheetGridApplicable.test.tsx` - N/A cells and group rows on
  every read and write path, plus `isEditable` gating of paste / fill / clear.
- `__tests__/spreadsheetGridPastePreview.test.tsx` - a held paste: opening,
  fixing, locked cells, offers, Undo, rows moving under it, growing rows.
- `__tests__/spreadsheetGridHostProps.test.tsx` - sort, header props, marks,
  row tints, `scrollTo`, `rowsVersion`, extra menu items, paging, memoized rows,
  the move-drag threshold.
- `__tests__/spreadsheetGridWorkspaceProps.test.tsx` - `headerCorner`,
  `spanCells`, `groupContentStart: 'gutter'`, `constrainColumnOrder`.
- `__tests__/spreadsheetGridEntryFlow.test.tsx` - Enter, Tab runs, unsaved rows,
  the insert keys, an editor that follows its row, the menu from the keyboard.
- `__tests__/spreadsheetGridRequired.test.tsx` - required cells: the replacement
  editor, its keys, undo, refused drafts, range clears, cut, draft rows.
- the other `spreadsheetGrid*.test.tsx` files - commit, open-editor, delete
  rows, long press, column widths, test ids.

Playwright covers the grid through its hosts (`grid-editing.spec.ts`,
`required-readings.spec.ts`,
`paste-preview.spec.ts`, `draft-row.spec.ts`, `column-prefs.spec.ts`, ...).
