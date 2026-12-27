---
title: Data view
description: "The Data workspace: every line's stations and shots in one editable table, with links, colours, find and replace, filters and a map pane."
order: 16
---

# Data view

One spreadsheet with all the survey data of the open project. Choose **Data** in
the top bar (between **Survey** and **Plan**). You edit here exactly as in the
[Survey view](survey-view.md): what you change is the same project, and **Undo**
and **Redo** work as usual.

## Enter and correct shots

Choose **+ Add line** to enter a line. Placement opens the Survey map.
For an existing line, use **Open in Survey** to add shots or change connections.

To remove a shot, select its row label and press **Delete**. Review the
confirmation before committing. Removing the only shot removes the line.
Press **Delete** on a cell to clear an optional field. Required readings stay visible.

Copy rows from a spreadsheet and paste them on the first shot. The readings go
to the shots and skip the station rows between them. Paste one line at a time:
if the paste would extend beyond the line, nothing is pasted.
Small positive lengths that would round to zero show extra digits.

### When a pasted value cannot be used

A value that matches what its cell shows changes nothing, so rows can go to a
spreadsheet and back without losing the digits the table rounds away. To store
the rounded value, type it.

If every value is fine, the paste is done at once. If one is not, nothing is
changed yet: the table shows a **paste preview**.

- The pasted values are in their cells, in the accent colour, inside a dashed
  frame. A cell to fix is red and shows what you pasted. A cell with a lock
  belongs to a frozen shot or a calculated column and cannot be changed.
- The first problem is open for editing, with the reason beside it. Type the
  right value and press **Enter** to go to the next one. **F8** goes to the next
  problem without fixing, **Shift+F8** back. You can edit any other pasted
  value too.
- **Keep** beside a cell leaves the reading the survey has.
- After a correction, the bar can offer the same change for the other cells
  written that way: *Remove "m" from all 18*. Press **F9** to take it.
- **Paste** writes all of it in one step, and one **Undo** takes it back.
  **Cancel**, or **Esc** twice from an open cell, leaves the table as it was.

**Undo** goes back one correction at a time while the preview is open. You can
sort, filter or go to another view: the preview stays, and closing the project
asks before it is lost. If you resume editing a SpeleoDB project and a newer
version is loaded, the preview closes and a message says so: paste again.

A length of 0 cannot be used. For two stations tied together, type 0.001.

Station names must contain text. When you edit a station shown from another
line or a loop end, Data asks which station to change. Applying the edit
updates the shared station everywhere it appears. To detach the line or
remove the closure instead, confirm that you want to discard the pending
edit. Choose **Back to edit** to keep it and return to the prompt.

## The table

- Each line is listed in survey order: its first station, the shot that
  leaves it, the next station, and so on to the last station, then the next
  line.
- Each line starts with a header row: its colour and name, its stations,
  shots and length, and where a branch line continues from. Click
  the arrow to collapse the line. Once the header has scrolled out of view,
  the line's colour and name stay in the top-left corner of the table.
- Rows are named as everywhere in the app. A station shows its name and, small
  and raised after it, its Station ID (`T-junction #5`); a shot shows the two
  stations it runs between (`4 → T-junction`).
- A row with a coloured pill shows a station that belongs to another line: a
  branch line starts at a station of the line it leaves, and a loop end shows
  the station it closes to. The pill has that other line's colour.
- Names are unique within a line. When the header rows cannot say which line a
  row is on, the row does: every row while the table is sorted, and the first
  row of each line with **Line headers** off.
- Beside the names, the **link rail** draws a line through the line's
  stations and shots, a ring where a station is merged with another line,
  an arrow where a loop closes, and where a branch line starts from another
  one.
- A station's links appear across the shot columns of its row (a station has
  no shot values). **Shared with** names the other lines through the same
  station, and **Closes to** the station at the other end of a loop closure,
  with the misclosure. Click one to go there. With no shot column shown, a link
  count beside the row name lists them instead.
- An error or warning icon at the end of a row name marks a survey issue; on a
  shot, click it to resolve the issue in the Survey view. A lock marks a frozen
  shot.
- Hover a row name for its details. For a station this lists the lines it is
  shared with and its closures.
- **Copy row name** in the right-click menu copies the name with its line
  (`Main Line / 5`, `Main Line: 4 → 5`). Paste it into Find to come back to the
  row.
- The map button on a row shows that station or shot on the map.
- Rows are tinted like the map: by line colour, by survey issue (errors and
  warnings), by depth, by distance or by row type.
- Edit a cell as in the data table of the Survey view. **Delete** clears the
  selected cells.

## Finding and changing data

- **Find** and **Replace** search the table. Replace one match at a time or all
  at once; matches are highlighted. Find also looks at the row names, the
  Station IDs (`#5`), the line names, the links and the issue texts, which
  Replace leaves alone.
- Search only the rows and columns you see, or all of them: hidden matches are
  then shown for as long as you need them.
- Filter by row type, by line, by quick filters (issues, comments, links and
  more) or by your own conditions. Active filters show as chips you can remove.
- Show or hide columns, and line header rows. The station name, Station ID and
  station depth columns are hidden at first.
- Drag a column header to move a column. The shot columns stay together: other
  columns, such as Comment or the station columns, go before or after them.
- Click a column header to sort. While sorted, a bar says the survey order and
  the link rail are off; **Back to survey order** restores them.

## The map

- Open the **map pane** to see the map beside the table. It follows the row you
  are on. Drag the divider, or focus it and use the arrow keys, to resize it;
  double-click it to reset its width.
- The map tools and the [Display menu](display-menu.md) appear in the top bar
  while the map pane is open.
- **Open in Survey** switches to the Survey view at that station or shot. A
  **Back to Data** chip there takes you back to the same row.
- In the Survey view, **Open in Data** on the data table opens this view
  filtered to that line, at the same row.

## Details

- The Closures Computed View, or a SpeleoDB project you are not editing, makes
  the table read-only, as it does the map. Switch back to the Raw Data View in
  the Display menu to edit.
- Switching between Survey and Data keeps your Display settings and the view
  you were on.
- **Export** opens from the menu (or Ctrl+E); **Close export** returns here.
