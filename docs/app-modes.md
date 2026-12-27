# Workspace modes and the read-only contract

An open project is in exactly one of four workspace modes, held in
`uiStore.appMode`:

- `survey` - the map with the Sections, Details and docked data-table panels. **Editable.**
- `data` - one full-window table of every line's stations and shots, with an
  optional map pane beside it. **Editable.**
- `plan` - dive and gas planning over the read-only closure map. **Read-only.**
- `export` - the WYSIWYG map export. **Read-only.**

The `ModeCarousel` in the toolbar switches between Survey, Data and Plan. Export is
not on the carousel: the project menu's Export item and Ctrl+E enter it
(`enterExport`, which remembers the mode it came from in `exportReturnMode`), and
the **Close export** button leaves it (`closeExport`, back to that mode). Clicking a
carousel button while Export is open (none is pressed then) also leaves it. Both
paths end in `setAppMode`, so everything below applies to Export unchanged.

While an export is being written (`exportStore.exporting`) Export cannot be left
or disturbed. `setAppMode` refuses to leave it, which covers `closeExport`,
`exitGasPlan` and every caller of either. The colour-overlay writers do nothing,
and every keyboard shortcut is inert (Escape only closes a dialog that is already
open). The project menu disables New, Open, Save As, Save and Close, Import,
Import from MNemo and Close Project. `routeOpenedFile` refuses a dropped or picked
file with a toast. A project load still lands in Survey: `applyDisplaySettings`
writes `appMode` itself.

[SPEC.md 6.1](SPEC.md#61-workspace-modes) describes what each mode is for; this page
is the contract the code has to keep, because getting it wrong is silent: a mutation
leaks into a read-only workspace and nothing complains until a user edits a project
they were only planning a dive on - or an editable mode is treated as read-only (or
as Survey) and a control quietly disappears from it.

## What each mode swaps

Every row is a render-time `appMode` branch in `SingleSystemView.tsx`,
`DataModeLayout.tsx`, `Toolbar.tsx`, `DisplayMenu.tsx`, `ContextMenu.tsx` or
`useKeyboardShortcuts.ts`. The map itself is the same MapLibre instance in all four.

| | Survey | Data | Plan | Export |
|---|---|---|---|---|
| Entered from | carousel | carousel, or "Open in Data" on Survey's data table | carousel | project menu, Ctrl+E |
| Sections tab | shown | hidden | hidden | hidden |
| SpeleoDB workspace | available | on request or already visible | on request or already visible | on request or already visible |
| Right dock | `DetailPanel` | not rendered | `GasPlanPanel` | `ExportPanel` |
| Bottom dock | `DataTable` | not rendered | `PlanTablesPanel` | not rendered |
| Map area | the map | `DataWorkspace` over the map, or beside a map pane | the map | `ExportPreview` overlay for the image export type |
| Import, Undo/Redo | shown | shown | hidden | hidden |
| Toolbar tools | `TOOLBAR_ITEMS` | `TOOLBAR_ITEMS` with the map pane open, none with it closed | `READ_ONLY_TOOLBAR_ITEMS` | `READ_ONLY_TOOLBAR_ITEMS` |
| Display menu | full | full with the map pane open, hidden with it closed | no Color, no Geometry group | hidden |
| Map context menu | survey menu | survey menu with the map pane open, none with it closed | route menu on a station | none |
| Map-aimed shortcuts | on | off with the pane closed or focus in the table; the Details / Data dock toggles always off | read-only | read-only |

`READ_ONLY_TOOLBAR_ITEMS` is `TOOLBAR_ITEMS` filtered through `isMutatingTool`
(dangling separators collapsed), so mutating tools are **hidden, not disabled**
and the two lists cannot drift. Data uses the full list because it is editable.

Whichever base layout the mode picks then goes through a second pass, dropping
the navigate group unless `map.controls.show_navigation_tools` is on (#409). So
Plan and Export are `select | navigate group | measure` with navigation tools on,
and `select | measure` with them off - the default. Both passes run through
`filterToolbarItems` (`Toolbar.tsx`), whose separator cleanup is what makes them
composable: each pass re-tidies the dividers the previous one stranded.

### Data's layout and its map pane

`DataModeLayout` (`src/components/SingleSystemView/DataModeLayout.tsx`) is the map
area in **every** mode, and it exists to keep one rule: `MapCanvas` is never
unmounted or remounted by a mode or map-pane change. A remount throws away the WebGL
context, the sources and the camera. Its children sit in fixed slots - the Data
workspace, the splitter, the map column - each conditional holding its index when
false, so the map column is always the same element.

- **Pane closed** (`useDataWorkspaceStore.mapPaneOpen` false): the workspace covers
  the whole area, opaque. The map keeps its full size underneath (no resize churn)
  but is `visibility: hidden` and `aria-hidden`, so nothing under the table paints
  or takes focus.
- **Pane open**: the map takes a right-hand pane of `mapPaneWidth` with
  `DataMapPaneHeader` on top, the workspace fills the rest, and a splitter sits
  between them (`data-map-pane-splitter`, an ARIA `separator`: arrows nudge 16 px,
  Shift 64 px, Home/End jump to the bounds, double-click resets to
  `MAP_PANE_DEFAULT_WIDTH`). The width is clamped to `MAP_PANE_MIN_WIDTH` .. (area
  width minus `DATA_WORKSPACE_MIN_WIDTH`) for display only - the stored width is the
  user's, and a wider window gives it back. A drag lives in local state and reaches
  the store once, on release; the keyboard writes on a 300 ms trailing debounce.
  MapLibre follows the container size itself.
- **The table fits what it is given** (#926). Under 600 px it is compact
  (`data-narrow`), and at any width `fitMeasurements` trims the default widths of
  Length, Azimuth, Depth In and Depth Out, never below what their translated
  heading, sort button and widest reading need, so the four stay whole beside the
  row names. The room is the grid's `clientWidth`: the desktop webviews' vertical
  scroll bar takes 8 px that Playwright's Chromium hides unless told not to. A width
  the user dragged is never changed. `DataScrollBar` replaces the webview's own
  horizontal bar whenever the columns overflow.
- **The active cell is on screen** (`gridView.ts`). A first entry starts in the
  leading column at the left edge; a return restores the cell and the scroll
  position (`gridReturn`, per project); a resize, the map pane or the notice row
  keeps a cell in view that was in view, and leaves one the user scrolled away from.
  An explicit target (Find, the map, a link) wins over all of it.
- **Below the rows**, in order: the scroll bar, the notice row (`DataNotices`), the
  status bar. Toasts float above them (`useToastClearance`).
- **What the pane shows**: the row the table is on. **Show on map** centres a
  station or a shot and fits a line. Opening the pane, entering Data with the pane
  open, or switching Follow on brings the active row onto the map at the current
  zoom, whether or not it is selected already; after that Follow pans to each new
  active row. With Follow off the pane opens where the map was left. No resize (the
  splitter, the window, a dock) pushes a selection that was on the map off it; the
  size of the map hidden under a closed pane does not count. The mechanism is in
  [map-renderer.md](map-renderer.md#camera-moves).
- **Entering Data** starts on the row of whatever was selected since Data was last
  shown (Open in Survey counts as selecting its row), so the table and the map
  agree. Open in Data and Back to Data name their own row, which wins.
- Closing the pane (or entering Data with it closed) drops a mutating tool back to
  Select (`Toolbar`), so reopening never resumes a half-done gesture.
- Flows that need what Data does not show switch to Survey first:
  `revealWarningsTab` (the Details panel's Warnings tab: Resolve, "Resolve now") and
  `startPlacementMode` (placing a line needs the full map). New Line started in
  Data brings the user back to Data when the placement ends, dropped or cancelled.
- In Survey the map area also hosts `BackToDataChip`, the way back after Data's
  "Open in Survey".

### Data keeps its list still while it is edited

Data's filters, the find's "Show only rows with matches" and the sort run when the
user sets them, not after each edit. A row that an edit (or an undo, or a change made
in Survey) takes out of the filter stays, and an edited row keeps its place in a sort,
until **Reapply filter** / **Reapply sort**.

- `buildDataView` (`src/components/DataWorkspace/model/view.ts`) takes the list it
  showed before (`applied`) and returns the next one; the rules are in
  `model/applied.ts`. The store keeps `applied`, so the list also outlasts a mode
  switch. It is dropped with the project's other view state (`projectReset.ts`).
- What is kept is why a row was listed, not that it was: the two stations around a
  kept shot stay because the shot does, and go when it is deleted. A row that had no
  part in the list has nothing to keep.
- Rows that start to match show at once. `editedRows` lists only what a fresh run
  would hide or move, so an undo clears the note by itself.
- A new way for values to change without an edit (as the closure-adjusted geometry,
  the decimal places and the locale do) belongs in `DataModelCtx.basis`. Otherwise the
  rows it takes out are reported as edited.
- New code that runs the filters or the sort for the user bumps `filterRun` /
  `sortRun`. `setSort` does so itself.

## The contract

```ts
isEditableMode(mode) = mode === 'survey' || mode === 'data'
isMapReadOnly(s)     = s.geometryMode === 'closureAdjusted' || !isEditableMode(s.appMode)
```

Both live in `src/store/uiStore.ts`. `isMapReadOnly` is false only in Survey or Data
on the measured geometry. The Closures Computed View makes Data's table read-only
exactly as it does Survey's map; the Display menu's Geometry group is available in
Data (with the map pane open) so the user can get back.

Both terms of `isMapReadOnly` are load-bearing, and the second is the one that keeps
being forgotten. Entering Plan or Export forces `geometryMode: 'closureAdjusted'` -
but `MapCanvas` reverts it to `'measured'` when the project has no eligible
closures, and again when an adjusted-geometry fetch fails. So on a freshly
imported project with no closures, Plan mode runs with
`geometryMode === 'measured'`, and a gate written as
`geometryMode === 'closureAdjusted'` reports "editable" in a workspace that must
not be. `DataTable`, `SectionsPanel`, `WarningResolution` and `DetailPanel` all
shipped with exactly that bug.

The opposite mistake is new with Data: a check written as `appMode === 'survey'`
treats Data as read-only (or as not-Survey) and silently removes the control there.
Ask `isEditableMode` for "may this mode edit", and keep `appMode === 'survey'` for
the things that really exist only in Survey (the Details panel, the Sections tab,
the docked data table, the Warnings-tab visit).

**There is no server backstop for this half of the predicate.** The backend's
`AppState::guard_mutation` rejects a mutation only when `edit_enabled()` is
false (a SpeleoDB project whose signed-in account holds no claim bound to the
current session, `src-tauri/crates/core/src/core/state/speleodb_edit_gate.rs`).
(A newer-format local `.stalx` opened read-only has its own separate backend
backstop, `READ_ONLY_FILE`, in `commands.rs` and `state/undo.rs`.) An ordinary
local project in Plan or Export is always editable server-side, so read-only
there rests entirely on UI gating - which is why the gating is linted.

### The one sanctioned gate

Every mutation entry point goes through `src/hooks/useEditingBlocked.ts`:
`useEditingBlocked()` inside a component, `isEditingBlockedNow()` outside React
(raw keydown handlers, plain utilities).

They compose three terms:

| Term | Store | Read-only when | Backend backstop |
|---|---|---|---|
| `isMapReadOnly` | `uiStore` | the Closures Computed View, or Plan / Export | none (above) |
| `selectSpeleoReadOnly` | `speleoStore` | a SpeleoDB project open without the write lock (fails closed while the link kind is unknown) | `guard_mutation` refuses without the lock |
| the file term (`fileReadOnlyReason !== null`) | `projectStore` | the open `.stalx` was made with a newer Stalagmight: an unknown `requires` feature or unknown survey content (file format 6.4) | every edit, undo, redo and save is refused with `READ_ONLY_FILE` |

`notifyIfFileReadOnly()` (the same module) is how a frontend-side refusal
says why when the file term blocks: the `READ_ONLY_FILE` notice, not stacked
while it is on screen (the Delete key, `onLockedEdit` of the data table and the
Data workspace, where a frozen reading says it is locked too); the
other terms have their badge or banner and stay silent there.

`useEditingBlockedReason()` / `editingBlockedReasonNow()` say which term
blocks, for copy: `'project'` for the SpeleoDB and file terms, `'view'` for the
map term (the project wins, since leaving the view would not unblock it). The
file's reason comes from `project_read_only_reason` after a load
(`projectFileStatusActions.ts`) and is cleared with the rest of the file
status (`FILE_STATUS_CLEARED`) at every reset site; the read-only banner shows
it.

Do not write the composition inline.
`useUIStore(isMapReadOnly) || useSpeleoStore(selectSpeleoReadOnly)`
is a Rules-of-Hooks violation: `||` short-circuits, so the second hook is skipped
on any render where the first term is already true, and React throws "Rendered
fewer hooks than expected" when it flips back. The hook calls every store hook
unconditionally; `src/store/__tests__/mapReadOnlyComposition.test.tsx` pins that.

### Placing a line on the map

A map placement is not a mode, but it keeps the same contract from the other
side: the view cannot turn read-only under it. `startPlacementMode` leaves Plan
and Export and switches to the Raw Data View, and the mode carousel and the
geometry switch are off until the line is in the project
([dmp-import.md](dmp-import.md#the-project-is-shut-while-the-wizard-is-away)).
The DMP wizard still checks `editingBlockedReasonNow()` before it imports a drop.

### What the lint enforces

`pnpm lint:readonly-gates` (`scripts/check-readonly-gates.mjs`, a `check`-job CI
gate, self-tested by `pnpm lint:readonly-gates:test`) scans tracked non-test
`src/` files for two things:

- **Raw `=== 'closureAdjusted'` / `!== 'closureAdjusted'` comparisons**, counted
  against an exact per-file allowlist. Exact in both directions: a count that
  drops below baseline usually means a gate was deleted rather than migrated.
  The allowlisted sites are display and coordinate-selection logic, the
  definition of `isMapReadOnly` itself, the geometry-mode radio control, and an
  import-blocked error-message selector - each carries a written reason in the
  script.
- **Direct references to `isMapReadOnly` or `selectSpeleoReadOnly`** outside the
  two store modules that define them and the helper that composes them. Three
  more files are exempt with a written reason.

Two carve-outs are deliberate and trip neither rule. Undo/redo (toolbar buttons
and keyboard shortcuts) gate on `isEditableMode(appMode)` alone, so they stay
available in the Closures Computed View of Survey and Data, and the SpeleoDB case is
left to the backend rejection. `ContextMenu`'s raw `geometryMode` check sits inside
a branch already scoped to an editable mode with a map (Survey, or Data with its
pane open), where it is equivalent.

## Mode entry and exit

`setAppMode` owns all of it. The rules, by edge:

- **Leaving Survey for any mode** exits line focus and data-table fullscreen
  (both are Survey sub-states), and points the left dock at SpeleoDB, remembering
  in `speleoOutsideSurvey` whether SpeleoDB was showing. **Returning to Survey**
  brings back `surveyLeftWorkspace`.
- **Survey <-> Data** changes nothing else. Both edit the same map, so the geometry
  mode, the display and colour flags, the docks and a pending measurement carry over
  as they are; no snapshot is taken or restored. Data hides the right and bottom
  docks by not rendering them and never touches their store flags, so Survey gets
  its own layout back.
- **Editable -> read-only** (Survey or Data -> Plan or Export) snapshots
  `prePlanGeometryMode`, `prePlanDisplay` (the display/overlay flags plus grid
  spacing), `prePlanDocks` and `preReadOnlyMode` (which editable mode it was) into
  module-level vars, then forces `closureAdjusted`, clears the colour overlays and
  the measurement, and reveals the right dock. The dock snapshot is taken *after*
  the exits above, because those may have just restored the real pre-focus dock
  state. A snapshot taken in Data is Survey's, since Data leaves the dock flags
  alone.
- **Read-only -> read-only** (Plan <-> Export) forces the same state again but
  takes no snapshot, so the editable view saved on the way in is not overwritten
  with `'closureAdjusted'`.
- **Read-only -> editable** restores all of it - into Survey or Data alike - nulls
  the vars, and clears the pending measurement (the ruler readout depends on which
  geometry is active).

`exitGasPlan()` is the "leave a read-only mode" funnel used by `setView`, the
colour-overlay actions (`setColorMode`, Shift+D's `toggleDisplay`, the distance and
issue overlays), `startPlacementMode` and a project close. It is a **no-op in any
editable mode** - otherwise picking a colour in Data's map pane would eject the user
to Survey - and from Plan or Export it returns to `preReadOnlyMode`, the editable
mode the user came from.

Everything the mode forces is written with a plain `set()`, never through
`setGeometryMode` / `toggleDetailPanel` / `toggleDataTable`. A mode-forced
change is not a user action: routing it through those would persist the forced
Closures Computed View as the remembered geometry preference, or write a
forced-open dock into the saved panel layout. For the same reason `toggleDisplay`
and `setGridSpacing` write to the saved config only in an editable mode; that,
plus the entry snapshot, is what scopes Plan's Display changes to Plan. A Display
change in Data is a Survey change and is saved.

The gas store is *not* reset on a mode switch, so a loaded plan survives a
Plan -> Export -> Plan round-trip within a session.

A **project load resets the mode**. `applyDisplaySettings` sets
`appMode: APP_MODE_DEFAULT` and clears all four snapshot vars (and the gas
store) before applying the loaded project's saved geometry. Those vars are
module-level and outlive the project that set them, so without the clear a later
`exitGasPlan()` would restore the *previous* project's geometry, display flags
and docks over the freshly loaded ones. `uiStore.planDocks.test.ts` pins it.

## Adding a mode-gated feature

- Gate every mutation entry point on `useEditingBlocked()` or
  `isEditingBlockedNow()`. Not on `geometryMode`, not on `appMode` alone.
- Decide "does this mode edit" with `isEditableMode(appMode)`, never with
  `appMode === 'survey'`, which silently drops Data. Keep `appMode === 'survey'`
  for what only Survey renders.
- Data's map can be hidden. Anything aimed at the map - a keyboard shortcut, the
  context menu, a tool gesture, map chrome - must also respect
  `useDataWorkspaceStore.mapPaneOpen` in Data (see `dataTableOwnsKeys` in
  `useKeyboardShortcuts.ts`).
- Map chrome goes inside `DataModeLayout`'s children as a `{cond && ...}` slot.
  Never move or wrap `MapCanvas` per mode: a changed tree position remounts it.
- A flow that needs the Details panel or the full map switches to Survey first, as
  `revealWarningsTab` and `startPlacementMode` do.
- Re-check at commit time for anything that outlives the switch: a dialog left
  open across a mode change. `InsertStationDialog` re-checks in its confirm
  handler for exactly that reason.
- Hiding a control by `appMode` is a UI decision, not a gate. Gate the action
  too: keyboard shortcuts, the context menu and dialogs reach it another way.
- Any state a read-only mode force-sets must be snapshotted on the editable ->
  read-only edge, restored on the way back, and cleared in `applyDisplaySettings`
  - or it leaks into the next project.
- Run `pnpm lint:readonly-gates` before pushing; a new raw `closureAdjusted`
  comparison or a direct `isMapReadOnly` import fails the CI `check` job.
- For e2e: specs switch modes by clicking `[data-testid="mode-survey"]`,
  `mode-data` or `mode-plan`, and enter Export through the project menu or Ctrl+E.
  `window.__E2E_TEST__.dataWorkspaceStore` opens and closes Data's map pane
  (`e2e-playwright/workspace-modes.spec.ts`). A new IPC command needs a case in
  `e2e-playwright/mocks/tauri-ipc.ts` (unknown commands fall through to a warning
  and `null`, which the UI reads as failure), and the mock must initialize any
  store state your new gate reads, or the control is silently dead in every spec.

## Left project workspace

Sections remains Survey-only. All projects expose SpeleoDB navigation in every
mode through the full toolbar button. Data, Plan and Export keep the left dock hidden
until requested unless SpeleoDB was selected before leaving Survey. Returning restores
the Survey tab. History, synchronization and Close Project controls and links to application Settings remain accessible in every
mode; survey and revision editing stay Survey-only. Hidden tab bodies retain their
state, and tab navigation does not acquire or release a lock.

Only Start Editing can open the remote edit gate, after acquiring the lock and
verifying live revision history: the gate is the lock claim bound to the editing
session, so editing without a held lock cannot happen. Releasing or losing the
lock shuts it, and an in-place reload keeps a session only while its claim is
bound - Take remote releases nothing, so an editing session goes on editing the
server version and a read-only one stays read-only (the frontend reconciles an
in-place reload without a project switch, which would end the session). Status
refresh can close a lost session, saying "Editing stopped" and why, but cannot
resume one. A sign-in shuts it as well, for the same account too, and another account
starts read-only with no permission or lock carried over until SpeleoDB answers it
([SpeleoDB.md](SpeleoDB.md)). Switch to Read Only Mode requires locally saved and uploaded work.
Reload Project preserves the existing mode and does not acquire a lock; pending
work requires Discard changes / Cancel, and an edit made after that question was
asked is never discarded by its answer: the question comes back (docs/SpeleoDB.md). Local settings retains validation and
elevation gates, while linked names remain immutable. Account and connection forms
exist only in application Settings. Local project editors expose only the centered conversion prompt in their SpeleoDB tab.
The creation form saves, uploads and opens a fresh remote copy; successful conversion
then exposes the managed-project workspace.
