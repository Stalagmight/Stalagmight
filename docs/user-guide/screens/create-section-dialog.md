---
title: New line dialog
description: "The New line dialog: enter a line's name, surveyors, explorers, survey date and color, then its shots with length, azimuth and depths."
order: 4
---

# New line dialog

Creates a line from shots you type or paste in. Opened by **Add line** in
the [survey view](survey-view.md) and the [data view](data-view.md), and by
**Add Line to Section...** when you right-click a section.

![New line dialog](../images/create-section-dialog.png)

1. **Close**: nothing created.
2. **Line Name**: starts as the next free `Line 1`, `Line 2`, ... Required,
   and no other line of the project may have it.
6. **Shots**: one row per shot.
7. **Choose visible columns**, including the extra columns hidden by default:
   LRUD, and azimuth and inclination per end of the shot.
8. Enlarge the table.

The picture shows an older layout (callouts 3 to 5). The fields between the
name and the shots are now:

- **Survey date**: when the line was surveyed. Empty by default (**No date**);
  the **Clear date** button beside a date empties it again.
- **Color**: the line's color on the map.
- **Section**: shown once the project has
  [sections](../workflows/grouping-lines-into-sections.md). The line goes
  straight into the section picked here; **No section** by default, or the
  section you chose **Add Line to Section...** on.
- **Starts at**: where the line's first station goes. See
  [Where the line starts](#where-the-line-starts).
- **Surveyors** and **Explorers**: lists of people. Type a name and press
  **Enter** (or `;`) to add it. Suggestions come from the project, from names
  you entered before and, for a SpeleoDB project, from its collaborators.

The surveyors, explorers and survey date go on every shot you enter here.

![Shots table, scrolled down](../images/create-section-shots.png)

9. **Len**: shot length.
10. **Az**: azimuth.
11. **Depth In**: depth at the start of the shot.
12. **Depth Out**: depth at the end of the shot.
13. **J/R**: shot kind. Blank is permanent line, `J` is a jump, `R` is a
    reference. Click the cell to change it. See
    [shot kinds](../concepts/sections-shots-stations.md).
14. **Comment**
15. **Cancel**: same as 1.
16. **Create Line** (or **Ctrl+Enter**): creates the line. It reads **Place on
    map...** when **Starts at** is **Place line on map after entering shots...**.

## Where the line starts

The first line of a project has nothing to join, so **Starts at** is already
**Map center**. For any later line, **Starts at** begins empty in both Survey
and Data. Choose one of:

- **Pick start on map now...** (or click the crosshair button beside **Starts
  at**): jumps straight to the map, even before you enter any shots. Click an
  existing station to join it, or click open space to record that map point, and
  the dialog reopens with your start filled in and your drafts kept. Press
  **Esc** or right-click to return without changing the start.
- **A station**, which the new line joins. Type its name (`12`), its line
  (`Traverse 23`), both (`23:12` or `Traverse 23 / 12`) or its Station ID
  (`#512`), then pick it with the arrow keys and **Enter**, or click it. Each
  station in the list shows its depth, and **same depth** marks those at your
  first **Depth In**.
- **Not joined - near the map center**: the line stands on its own, close to the
  middle of the map. Move or merge it later.
- **Place line on map after entering shots...**: enter your shots first, then
  position the finished line preview in [placement mode](placement-mode.md).

When you pick a station, the dialog compares its depth with your first **Depth
In**. A difference does not stop you, since two dives can read different depths,
but more than 0.5 m is worth a second look: it may be the wrong station.

When you started from the data view, you end up there again, on the first station
of the new line. If a filter would hide the line, it shows anyway and a chip above
the table says which filter; **Hide** lets the filter apply.

## Details

- Extra columns in 7, hidden by default:

  ![Choose visible columns menu](../images/columns-menu.png)

  - **LRUD**: passage size, as `L`, `R`, `U`, `D`.
  - **Azimuth**: `Avg` (default) is one value per shot. `In+Out` gives
    `Az In` and `Az Out`, for surveyors who read the azimuth at both ends.
  - **Inclination**: same choices, `Off` by default. It can be typed in, but is
    mainly filled by MNemo imports.
- **Create Line** needs at least one complete shot. A half-filled row has to
  be completed or deleted first.
- **Create Line** is also off while **Line Name** is empty or already the
  name of another line. The reason shows under the field, and on the button
  when you hover it.
- The stations of the new line are named `0`, `1`, `2`, ... from its first
  station. Rename them later in the
  [Edit Station dialog](edit-station-dialog.md). See
  [Names and Station IDs](../concepts/sections-shots-stations.md#names-and-station-ids).
- Creating a line is one step to undo, wherever it starts.
- **Ctrl+Enter** also takes in the cell you are still typing in. For a line break in
  a comment, use **Alt+Enter**.
- Shift+click on a **J/R** cell steps backwards.
- People and date are optional. Color starts as the next unused line color.
- Surveyors and explorers start with the people of the last line you
  created or imported with the MNemo import since the app started.
- The length unit is shown in the column header.
- You can paste rows copied from a spreadsheet into the table. A value that
  cannot be used stays in its cell in red. The message at the bottom names it,
  and **Go to cell** takes you there; **Create Line** waits until it is fixed.
- A shot length must be greater than 0. For two stations tied together, type
  0.001.
- In a read-only view the dialog says a line cannot be created.
