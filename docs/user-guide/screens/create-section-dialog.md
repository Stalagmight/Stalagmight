---
title: Import / Create Line dialog
description: "The Import / Create Line dialog: enter a line's name, surveyors, explorers, survey date and color, then its shots with length, azimuth and depths."
order: 4
---

# Import / Create Line dialog

Creates a line from shots you type or paste in. Opened by **Add line** in
the [survey view](survey-view.md).

![Import / Create Line dialog](../images/create-section-dialog.png)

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
  straight into the section picked here; **No section** by default.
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
16. **Create Line**: creates the line, then you place it on the map in
    [placement mode](placement-mode.md).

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
- After **Create Line**, placing the line on an existing station merges
  the two.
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
