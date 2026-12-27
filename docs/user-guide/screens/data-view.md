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

Choose **+ Add line** to enter a line. Say which station it starts at in the
[New line dialog](create-section-dialog.md#where-the-line-starts) and you never
leave the table: it opens on the new line. In a project without lines, **Add
line** and **Import file...** are in the middle of the table.
For an existing line, use **Open in Survey** to add shots or change connections.

To remove a shot, select its row label and press **Delete**. Review the
confirmation before committing. Removing the only shot removes the line.

Press **Delete** on an optional field (left, right, up, down, the inclination,
a comment) to clear it. A shot must have a length, an azimuth and depths, and a
station a name, so **Delete** on one of these opens the cell for a new value.
The cell turns red and still shows the old value in grey:

- Type the new value and press **Enter** to replace it. That is one step for
  **Undo**.
- **Enter** with nothing typed, **Esc**, an arrow key or **Ctrl+Z** keeps the old
  value.

To clear the optional fields of a whole shot, right-click its row label. The menu
names what it clears and what it keeps, for example **Clear L, R, U, D, Comment**
with "Keeps Length, Azimuth, Depth in, Depth out" below it.

### Add a shot you missed

1. Go to the shot before the gap and press **Insert**, or **Alt+Down** on a
   keyboard without that key. **Alt+Up** opens the new shot before it instead.
   Both are also in the right-click menu.
2. Type the readings, with **Tab** between them. **Depth In** already holds the
   depth the shot above ends at, in grey italics: **Tab** past it to keep it, or
   type over it. The cells marked `req` are needed.
3. Press **Enter**. The shot is saved as one step for **Undo**, and the cursor
   stays on it.

**Enter** in a row that is not complete goes to the next reading it needs.
**Insert** in a complete row saves it and opens another one right after it.
**Escape** gives the row up; a row you typed nothing in goes away when you leave
it.

The new shot shows the names its stations will get: a station added inside a
line takes the name before it and a letter (`7a`), so the stations after it keep
their notebook names. The bar above the table says where the shot goes, what it
still needs and, inside a line, the depth the next shot starts at. If you leave a
row unfinished, the bar stays and leads back to it, also after a visit to another
view. An unfinished row is not part of the project, so closing the project asks
before it is dropped.

### Copy a page of the notebook

Press **Enter** after typing a reading of the last shot of a line, or choose
**Add shots at end** in the line's menu. Each **Enter** then saves the shot and
opens the next one. **Enter** on an empty row ends the line.

In the rest of the table **Enter** goes to the next row that has the column you
are in, so from a length to the next length, and after a run of **Tab** presses
back to the column the run began in. It never goes on into the next line. The
arrow keys still move one cell at a time.

### Work on a whole line

Right-click a line's header row, or use the button at its end, to add shots, open
**Edit Line**, move the line to a section or delete it. On the keyboard, the menu
key or **Shift+F10** opens the menu of the row you are on.

### Remove and paste

To delete a shot, select its row label (or press **Shift+Space** on its row)
and press **Delete**. Select several rows to delete the shots between them, or
a line's header row to delete the line. A dialog shows what each way of
deleting does before anything changes; see
[Deleting a shot and splitting](../workflows/combining-and-splitting-sections.md#deleting-a-shot-and-splitting).
Deleting the only shot deletes the line.

On cells, **Delete** clears optional fields instead. Required readings stay
visible. The right-click menu puts what **Delete** will do first, and says why
when something can't be deleted: a station, for example, goes with a shot next
to it.

Paste readings at the first cell they belong to. Lengths and whole shots with
comments land on consecutive shots, skipping the station rows between them.
Small positive lengths that would round to zero show extra digits.

### When a paste is longer than its line

If a paste has more rows than are left on the line, nothing is written yet. The
table shows what would change, the old value struck through beside the new one,
with a line under the last row that belongs to the line. A bar above the table
says how many rows do not fit. Choose where they go:

| Key | Choice | What happens |
|-----|--------|--------------|
| **1** | **Fit** | Only the rows that fit are written. The rest are left out. |
| **2** | **Append shots** | The rest become new shots at the end of the line, shown as draft rows. |
| **3** | **Spill** | The rest replace readings on the next rows of the table, on other lines. The bar names those lines and how many rows change on each. |

Then press **Enter** to apply, or **Esc** to cancel. A cancelled paste changes
nothing. An applied one is a single step for **Undo**.

- A new shot needs a length, an azimuth and both depths. Cells still missing
  one say **req**. **Enter** goes to the next one: type the reading and press
  **Enter** again. You can also paste a block of readings into the draft rows.
- To correct any other pasted value first, press **F2** on it or double-click it.
- Did the paste start on the wrong row? Click the right cell and paste again.
  That replaces the paste that is waiting.
- **Append shots** needs the survey order and all shots of the line from that row
  on, so it is not available in a sorted table or when a filter hides some.
- **Undo** while a paste is waiting takes back the paste, not your last edit.
- **Replace** waits until the paste is applied or cancelled.
- Columns the paste writes into are shown while it waits, also ones you hid.
- Sorting, filtering or collapsing lines drops a waiting paste, because it was
  placed on the rows you saw. Switching to Survey and back keeps it.

### When a pasted value cannot be used

A value that matches what its cell shows changes nothing, so rows can go to a
spreadsheet and back without losing the digits the table rounds away. To store
the rounded value, type it.

A paste that fits on its line is written at once if every value is valid.
Otherwise the table shows a **paste preview** before changing any readings.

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
- Edit a cell as in the data table of the Survey view. **Delete** on several
  selected cells clears the optional ones and keeps the readings a shot must have.

## Fitting the window

- In a narrow table, such as beside the map, **Len**, **Az**, **Depth In** and
  **Depth Out** take less room so that all four stay in view. In the smallest
  window the first three do. A heading or a reading is never cut for it, and a
  column you have resized keeps your width.
- When the columns are wider than the table, a scroll bar under the rows moves
  them sideways. **End** goes to the last column (**Comment**, unless you moved
  it) and **Home** back to the first.
- Data opens on the first shot's length. When you leave and come back, you are
  on the same cell, with the table scrolled as you left it.
- What the table could not do, such as a paste it refused, is said in a row
  above the counts, and goes away after a few seconds or when you close it.
  Counts and selection totals stay readable below it, on two lines when they
  need them.

## Finding and changing data

- **Find** and **Replace** search the table. Replace one match at a time or all
  at once; matches are highlighted. Find also looks at the row names, the
  Station IDs (`#5`), the line names, the links and the issue texts, which
  Replace leaves alone.
- Search only the rows and columns you see, or all of them: hidden matches are
  then shown for as long as you need them.
- Filter by row type, by line, by quick filters (issues, comments, links and
  more) or by your own conditions. Active filters show as chips you can remove.
  The row you are on stays in view when it is still listed; otherwise the list
  starts at its top.
- A row you edit stays where it is, even when its new value no longer matches
  the filter. Filter for lengths over 50 m and correct a 320 m typo to 12 m: the
  shot and its two stations stay, marked with a dashed edge and "was 320.0", so
  you can check the new value or undo it. The chip **1 edited shot no longer
  matches** counts these rows; **Reapply filter** hides them.
- Show or hide columns, and line header rows. The station name, Station ID and
  station depth columns are hidden at first.
- Drag a column header to move a column. The shot columns stay together: other
  columns, such as Comment or the station columns, go before or after them.
- Click the arrow in a column header to sort by that column: ascending, then
  descending, then back. Right-click the header to choose directly. The table
  opens on the first row of the sort; rows without a value come last.
- While sorted, a bar says the survey order and the link rail are off; **Back to
  survey order** restores them and keeps you on your row. A row you edit keeps
  its place too, with its old value beside its name, until you choose **Reapply
  sort**.

## Working on one section

**Lines** in the toolbar (`Alt+L`) shows only the
[sections](../workflows/grouping-lines-into-sections.md) or lines you pick.

- Type part of a section's name and press **Enter** to show only that section.
  The button and a chip name it; click the **×** on the chip to see every line
  again.
- Or check and uncheck sections in the list. The arrow in front of a section
  opens its lines, to pick them one by one. **Only** shows just that section or
  line.
- **Unassigned** holds the lines in no section. Show only those to sort them into
  sections with the tag at the right of each line's header: a line you move out
  stays in the table, with an eye on its rows, until you click **Hide** on the
  "moved out" chip or change the filter.
- **+ Add line** starts the new line in the section you are showing.
- In the menu, `Up` and `Down` move through the list, `Right` opens a section,
  `Left` closes it and `Space` checks it.

The **Sections** panel follows the table: the line you are on is marked **in
table** and kept in view, whether you got there with the keyboard, with Find or
with a click. Several lines selected in the panel stay selected.

## The map

- Open the **map pane** to see the map beside the table. It opens on the row you
  are on and follows it. Turn **Follow** off to look around the map on your own.
- **Show on map** (the pin on a row, its menu, or Alt+M) opens the pane if needed
  and zooms to that station or shot, or to the whole line from a line's header.
- Drag the divider, or focus it and use the arrow keys, to resize the pane;
  double-click it to reset its width. If what you have selected is on the map, it
  stays there.
- The map tools and the [Display menu](display-menu.md) appear in the top bar
  while the map pane is open.
- **Open in Survey** switches to the Survey view at that station or shot. A
  **Back to Data** chip there takes you back to the same cell, in the list you
  left.
- In the Survey view, **Open in Data** on the data table opens this view
  filtered to that line, at the same row.

## Details

- The Closures Computed View, or a SpeleoDB project you are not editing, makes
  the table read-only, as it does the map. Switch back to the Raw Data View in
  the Display menu to edit.
- Switching between Survey and Data keeps your Display settings and the view
  you were on.
- **Export** opens from the menu (or Ctrl+E); **Close export** returns here.
