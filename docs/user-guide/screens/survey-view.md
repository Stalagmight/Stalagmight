---
title: Survey view
description: "The main Stalagmight window: top bar, tools, Sections and Details panels, the data table and the map, with what every button and control does."
order: 3
---

# Survey view

The main window of an open project: the map, with **Sections** (the list of
lines, grouped into sections) on the left, **Details** on the right and **Data**
at the bottom.

![Survey view](../images/survey-view.png)

**Top bar**

1. **Menu**: see [the menu](#the-menu) below.
2. **Import**: add data from a `.dmp` file from an MNemo, or pick a `.stalx`
   project to open it or add its data to the current project in one undoable
   step. See [DMP import](dmp-import.md).
3. **Undo** (`Ctrl+Z`)
4. **Redo** (`Ctrl+Y` or `Ctrl+Shift+Z`)
5. **Survey** / **Data** / **Plan**: edit the survey on the map, edit all its
   data in one table (see the [Data view](data-view.md)), or plan a dive.
   **Export** opens from the menu (`Ctrl+E`). See
   [Plan and Export modes](#plan-and-export-modes).

**Tools**

6. **Select** (`S`)
7. **Merge** (`M`): merge two stations to connect lines. See
   [Merging stations](../workflows/merging-stations.md).
8. **Comment** (`C`): comment on a station or shot. See
   [Adding comments](../workflows/adding-comments.md).
9. **Move**: **Move segment** (`V`), **Move shot** (`G`) or **Move station**
   (`T`).
10. **Measure** (`R`): measure on the map.
11. **Display**: what the map shows. See the [Display menu](display-menu.md).

**Panels and map**

12. **Add line**: enter a new line by hand in the
    [New line dialog](create-section-dialog.md).
13. **Add line** (**Import data** in the picture): same as 12.
14. Pin or hide the left panel.
15. **Fit to view**: zoom to the whole survey (`F`).
16. Zoom in / out (`=` or `+` / `-`).
17. Pin or hide the **Details** panel.
18. **Data**: tables of lines and raw shot data.
19. **Details**: project statistics or the selected item. **Warnings**: problems
    found in the data, see the [Warnings panel](warnings-panel.md).

The **Sections** panel also has **New Section**, left of **Add line** (not in
the picture). Once the project has a section, the panel lists each section
(color, name, number of lines and length, an eye to hide it on the map) with its
lines under it, then the **Unassigned** lines. Drag lines onto a section, or
right-click one for **Move to Section**. See
[Grouping lines into sections](../workflows/grouping-lines-into-sections.md).

The left panel now has two tabs, **Sections** and **SpeleoDB**, where the
picture shows only the **Sections** heading. **SpeleoDB** shows a SpeleoDB
project's status and actions; for a local project it offers **Convert to a
SpeleoDB project**.

## Plan and Export modes

- **Plan**: plan a dive on the survey, with gas, route and stage drops. See
  [Planning a dive](../workflows/planning-a-dive.md).
- **Export**: make a map image or file of the survey. Open it from **Menu** >
  **Export** (`Ctrl+E`); **Close export**, `Ctrl+E` or `Escape` returns to the
  mode you came from. See [Exporting](../workflows/exporting.md).
- Both are read-only. **Import**, **Undo**, **Redo** and the editing tools are
  hidden there; **Select** and **Measure** stay. **Display** is not in Export.

## The menu

- **New project** (`Ctrl+N`), **Open / Import** (`Ctrl+O`).
- **Save** (`Ctrl+S`), **Save As** (`Ctrl+Shift+S`; **Save a Copy** for a
  SpeleoDB project), **Save and Close**.
- **Import** (`Ctrl+I`), **Import from MNemo...** (an MNemo connected by USB),
  **Export** (`Ctrl+E`).
- **Local settings**, **Project Details** (project statistics in **Details**).
- **Settings**, **Debug**, **Close Project**, **Quit** (`Ctrl+Q`).

## Details

- The small arrow on 8 and 9 picks a variant: **Move comment** (`Shift+C`), or
  **Move segment** / **Move shot** / **Move station**.
- **Details** for a station shows its **Name**, its **Station ID** and its
  **Line**; **Edit** at the bottom opens the
  [Edit Station dialog](edit-station-dialog.md). A shot is shown by its two
  stations, `4 → 5`. See
  [Names and Station IDs](../concepts/sections-shots-stations.md#names-and-station-ids).
- **Data** has a **Shots** and a **Stations** view of the selected line.
  Each row starts with the shot (`4 → 5`) or the station name; double-click it
  to find it on the map. The **Stations** view has a **Station ID** column,
  and a **Name** column, hidden at first, where you can rename a station: show
  it with **Choose visible columns** (the eye icon). The **Line** and **Shot**
  columns of the **Shots** view, also hidden at first, show the line's name
  and `from → to`.
- Hover over **Undo** or **Redo**, or click its small arrow, to list recent
  steps; click one to undo or redo back to it.
- The scroll wheel zooms the map under every tool. Dragging pans the map under
  most tools, except in two modes: **Zoom** draws a zoom box, and
  [placement mode](placement-mode.md) drops the line on press (hold `Ctrl` and
  drag, or drag with the middle mouse button, to pan while placing). **Pan** and
  **Zoom** tools can be added to the toolbar with **Show navigation tools** in
  Settings.
- In the Closures Computed View, or on a SpeleoDB project you are not editing,
  the editing tools and **Import** are disabled.
- An unpinned panel slides out when you hover its edge. `Ctrl+1`, `Ctrl+2` and
  `Ctrl+3` show or hide the left panel, **Details** and **Data**.
- Status bar: number of lines and shots, total length, and save state. It reads
  **Old format: converted when you save** for a project from an earlier version
  that has not been saved yet, and **Read-only** for a project that uses
  features from a newer version of Stalagmight.
- Projects opened **Read-only** can be viewed, measured, and exported, but not
  edited or saved: **Save**, **Save As**, **Save and Close**, **Import**, and
  **Import from MNemo...** are off and say why when you point at or click them
  (**Save and Close**: use **Close Project**). The toolbar's **Import**,
  **Undo**, and **Redo** say why the same way. Some projects from a newer
  version cannot be opened at all until you update Stalagmight.
- A project without data opens the map on the default location from Settings.
- Satellite imagery by Esri (the default) or Mapbox, or by a provider you add: pick it in **Settings > Map > Imagery provider**, then **Save**. The provider's settings show below the list; **Add provider…** adds Esri or Mapbox with your own key, or any tile service by its URL. Each provider also shows how long its tiles are kept. When no provider can be used, the map says **Satellite imagery unavailable**; hover it for the reason, and click it to open those settings.
- Shortcuts can be changed in Settings. On macOS, use `Cmd` for `Ctrl`.
