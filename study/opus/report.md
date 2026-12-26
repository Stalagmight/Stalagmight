# Data workspace UX review - PR #734 at 688c7033c

Two scenarios driven through the running app with Playwright (Chromium, mocked IPC, synthetic data only), 1440x900 plus a 1024x768 check. I read the source only to explain what I saw.

## Verdict

| | Verdict |
|---|---|
| **A. Empty project** | **Workable, with friction.** Everything asked for can be done, but Data is a good editor and not yet a good place to start. The first line ends in Survey with no way back offered, and Data's own grid cannot add a shot. |
| **B. Populated project** | **Strong for finding and reviewing, not yet safe for bulk entry.** Find, filters, section moves, replace-all and merging hold up at 1,000 shots. Fix the two paste problems (F1, F2) before people rely on it for data entry. |

## Scores

1 blocked, 2 difficult, 3 workable with friction, 4 easy, 5 excellent.

| Category | A | B | Why |
|---|---|---|---|
| 1 Discoverability / onboarding | 3 | 3 | Data and Add line are obvious. A: placement moves you to Survey and leaves you there. B: adding a shot to a line is hidden in Sections > Edit Line. |
| 2 Entry and keyboard efficiency | 3 | 2 | A: Tab entry and multi-row paste work, but Enter does not start the next row and a zero is refused without a reason. B: a paste at the end of a line overwrites the next line. |
| 3 Editing and bulk changes | 3 | 2 | Cell edits are quick. A: Clear row shows blanks that were never saved. B: replace-all is excellent, but a paste with bad values keeps the old ones in place. |
| 4 Sections and line management | 4 | 4 | The section tag on each line header is the best control here. Bulk move works. B: a new line is not shown after it is added. |
| 5 Junctions and map context | 3 | 3 | Merge, shared edit and detach all work inside Data, with clear dialogs. "Show on map" misses its target the first time, every time. |
| 6 Search and navigation | 4 | 3 | A: navigation only (search not exercised): Back to Data returns to the exact row. B: find is very good; sort and filter-then-fix lose the row you want. |
| 7 Deletion safety and undo | 3 | 3 | Every delete asks and Cancel is clean. Focus starts on the destructive button and the choices are not explained. Undo of shot and line deletes could not be judged. |
| 8 Legibility and layout | 3 | 4 | Clear hierarchy, and 1024x768 holds up. Both open with the Length column cut off; in A that is the first thing you see after entering your first line. |

## Friction, most severe first

### Critical

**F1. A paste that runs past the end of a line overwrites the next line, silently.** Pasting 4 lengths at shot 12:19 (second to last) changed 12:19 and 12:20, then skipped the line header and replaced 13:1 and 13:2 (12 and 7 became 3.3 and 4.4). No message. Data has no "add row", so pasting new shots at the end of a line is exactly what a user will try.
Evidence: [screenshot](screens/B14-paste-overwrites-next-line.png), [clip](video/clip-B-paste-overflow.webm), step B14.
*Fix:* stop a paste at the line boundary. Offer "Add 2 shots to Passage 12", or at least report "2 rows did not fit in Passage 12".

### High

**F2. A rejected value in a paste leaves the old value, so a row mixes two surveys.** Pasting five rows with one length of 0 and one depth of "abc" left the old 6.0 and 3.5 among the new numbers. The toast says "2 skipped (read-only or invalid)" but not which cells, and nothing is marked.
Evidence: [screenshot](screens/B13b-paste-keeps-old-values.png), step B13.
*Fix:* mark the skipped cells until they are edited, name them in the toast ("12:3 Len, 12:4 Depth Out") and add a "Go to" action.

**F3. "Show on map" opens the map with the target off screen.** 4 of 4 tries with the pane closed. The station lands at x = 581 in a pane 480 wide. A second click centres it.
Evidence: [first](screens/B08-show-on-map-target-offscreen.png), [second click](screens/B08b-second-click-centres.png), [clip](video/clip-A-show-on-map-and-merge.webm), steps A28 and B08.
*Fix:* `showOnMap` in `useDataNavigation.ts` centres before the pane has its final size. The follow path already waits (`PANE_OPEN_SETTLE_MS`); do the same here.

**F4. Data's grid cannot add or insert a shot.** The row menu has Delete but no Insert. The ways round it are Sections > right-click the line > Edit Line (stays in Data, works well, not signposted), or Open in Survey, which leaves the table closed so you still have to open it.
Evidence: [row menu](screens/A14-row-menu-no-insert.png), [Edit Line](screens/A34-edit-line-adds-shot.png), [Survey handoff](screens/A17-open-in-survey.png), steps A14 to A19, A34, B15.
*Fix:* add "Insert shot before / after" to the shot row menu and "Add shots..." to the line header. Opening the existing Edit Line dialog at that row would be enough for now.

**F5. Clearing a required cell shows a blank that was never saved.** After Clear row, or Delete on a length, the cells turn red and empty while the project keeps the values and the totals do not change. Escape does not bring them back. Ctrl+Z does not either: it undid my previous edit, a note on another shot. Leaving Data and returning shows the values again.
Evidence: [screenshot](screens/A16-clear-row-phantom-blank.png), step A16.
*Fix:* say "Length is required - still 8.0" and restore the value on Escape or when leaving the cell. For whole shot rows, drop "Clear row" or clear only the optional fields.

**F6. Sorting can land on a screen of empty rows.** With a station row active, sorting by length (descending) jumps about 1,450 rows down to that station. No shot is on screen, so the sort looks broken.
Evidence: [screenshot](screens/B05-sort-lands-on-blank-rows.png), [clip](video/clip-B-sort.webm), step B05.
*Fix:* go to the top after a sort, and leave out rows the sorted column does not apply to.

**F7. Moving up by keyboard hides the active row under the header.** Ctrl+Home on the sorted list put the 320 m shot, the one I was looking for, behind the column header. Arrow Up past the top edge does the same anywhere.
Evidence: [sorted](screens/B06-top-row-under-header.png), [arrow up](screens/B07-arrow-up-hidden-row.png), steps B06 and B07.
*Fix:* in `SpreadsheetGrid.tsx` the virtualizer sets `scrollMargin` but no `scrollPaddingStart`; set it to the header height. The shared grid on the release branch has the same setting, so the PR did not introduce this.

### Medium

**F8. A corrected shot vanishes under an active filter.** Filter "Length > 50", change 320 to 12, and the screen becomes "No rows match the current filters". You cannot check the fix or its neighbours. [Screenshot](screens/B04-corrected-row-vanishes.png), B04.
*Fix:* keep edited rows visible until the filter changes, with an "edited, no longer matches" mark.

**F9. Adding a line loses your place.** The app switches to Survey to place the line and stays there, without the "Back to Data" chip that Open in Survey gives. Back in Data the new line is neither selected nor on screen. "Esc for more placement options" only reopens the same dialog, which shows no such options. [Placement](screens/A07-placement-in-survey.png), [return](screens/B16-return-after-add-line.png), A07, A08, B16.
*Fix:* return to Data on the new line after placement, and correct the hint.

**F10. The Length column is cut off on arrival.** Data starts in the Comment column and scrolls 24 px sideways to fit it, so the header reads "n (m)". [A](screens/A09-data-first-view.png), [B](screens/B01-data-first-view.png), A09, B01.
*Fix:* start on the first shot's Length, or do not scroll sideways on entry.

**F11. A zero length is refused without a reason.** Typing 0 gives a red box and no text; pasting 0 says "missing required values". The app already has the message "Length must be greater than 0", but the grid does not show it. The accepted 0.001 then reads "0.0" in Add line and in Survey's table, and "0.001" in Data. [Typed](screens/A06-typed-zero-rejected.png), [pasted](screens/A05-paste-zero-length.png), A05, A06.
*Fix:* show the validation text at the cell, and use Data's number format in all three tables.

**F12. The delete-shot choice is hard to read and easy to confirm by accident.** "Split Line" and "Shift Geometry" are not explained, and focus starts on the red Shift Geometry button, so Delete then Enter deletes. A zero-length shot gets the same question. [Ordinary](screens/A21-delete-shot.png), [zero-length](screens/B11-zero-length-delete.png), A21, B11.
*Fix:* one line under each choice ("Later stations move back by 8.0 m"), and focus on Cancel. For a zero-length shot, offer a plain Delete.

### Low

- **F13. Sections are missing from search and filtering.** Finding "Upper gallery" gives no results, and the Lines picker is a flat list of 50. [Screenshot](screens/B13-lines-picker-no-sections.png). *Fix:* group the picker by section, with a checkbox per section.
- **F14. Merge and detach are only on the map.** The grid's station menu has neither. *Fix:* add "Merge with..." and "Detach line..." there.
- **F15. The line header has a cell menu** (Cut row, Clear row, Delete row) instead of Edit, Move to section and Delete line. *Fix:* reuse the Sections panel menu.
- **F16. Station names are hidden by default**, and their checkbox is below the fold in Columns. [Screenshot](screens/A11-columns-name-hidden.png).
- **F17. Enter after Tab stays in the last column** in Add line, so each row needs a click or several arrow keys. *Fix:* go back to the first column of the next row, as spreadsheets do.
- **F18. Shift+click in Sections adds one line instead of a range** (1 then 3 selects two lines, not three).

## What works well

- **Section tags on line headers.** Type to filter, move or create a section without the mouse, with one undo. [Screenshot](screens/A26-section-picker.png)
- **Merging at scale.** With the merge tool active I could still search the grid for a far-off station; the map moved to it, ready to click. [Screenshot](screens/B17-merge-with-grid-search.png)
- **Shared stations are honest.** Editing from the joined line asks whether to change both lines or detach. The detach dialog says what each side keeps. [Edit](screens/A30-shared-edit-confirm.png), [detach](screens/A33-detach.png)
- **Find and replace.** Finds IDs, line names, comments and links, shows a count, and confirms "Replace 100 matches in 100 cells?" before one batch. [Screenshot](screens/B12-replace-all-confirm.png)
- **Column paste understands the layout.** Inside a line, pasted lengths skip the station rows. F1 is the same behaviour going one step too far.
- **Back to Data** returned to the exact row deep in the project. [Screenshot](screens/B09-survey-handoff.png)
- **Filter "Length = 0"** finds zero-length shots at once, with their stations for context.
- **Collapse all** gives a useful outline of 50 lines. [Screenshot](screens/B23-collapsed-outline.png)
- **Speed.** First rows appeared in about 0.2 s with 2,050 rows (development server, one machine).
- **1024x768.** The toolbar wraps cleanly and the Sections panel folds away in split view. [Table](screens/B24-1024x768-table.png), [split](screens/B24b-1024x768-split.png)

## Steps and outcomes

Raw values for every step: [outcomes-A.json](outcomes-A.json), [outcomes-B.json](outcomes-B.json).

### A. Empty project

| Task | Steps | Outcome |
|---|---|---|
| Find Data, first section | A01, A02 | Done. The empty-state text names Add line but is not itself a button. New Section is an icon only. |
| First line, by hand and by paste | A03 to A08 | Done, with friction: section not preselected, F9, F11, F17 |
| Second line | A25 | Done, same trip through Survey |
| Edit a length, keyboard moves | A10 | Done. Enter steps onto the blank station row; the Shots view avoids that. |
| Station name, station and shot notes | A11, A12 | Done, after showing the Name column (F16) |
| Undo a note | A13 | Done |
| Clear a row | A16 | Misleading (F5) |
| Append and insert shots | A17 to A20, A34 | Done in Survey's table and in Edit Line, not in Data's grid (F4). After "Insert shot after", keyboard focus is lost. |
| Delete an ordinary shot: cancel, confirm | A21, A22 | Done (F12). Undo not judged, see limits. |
| Delete a zero-length shot | A23 | A true zero cannot be entered, so tested with 0.001 m. Done. |
| Delete a station row or a range | A24 | Refused with a clear message. One shot at a time only. |
| Move a line across sections, undo | A26, A27 | Done, easy |
| Show on map | A28 | Fails the first time (F3) |
| Merge | A29 | Done without leaving Data |
| Edit the shared station from both sides | A30, A31 | Done. Asks from the joined line; changes both without asking from the owning line. |
| Unmerge: cancel, confirm | A32, A33 | Done from the map only (F14) |
| Delete a line: cancel, confirm | A35 | Done. Undo not judged. |
| Delete a section, undo | A36 | Done. The menu says its lines stay. |

### B. Populated project

Counted after seeding: **10 sections, 50 lines, 1,000 shots (20 on every line), 1,050 station rows, 80 of them shared, 2 zero-length shots, one 320 m shot.**

| Task | Steps | Outcome |
|---|---|---|
| Open Data | B01 | Done, about 0.2 s (F10) |
| Find | B02 | Done, except section names (F13) |
| Filter for the distant shot, correct it, undo | B03, B04 | Done, but the row vanishes (F8) |
| Sort for the distant shot | B05, B06 | Difficult (F6, F7) |
| Show on map, three rows | B08 | Missed 3 of 3 the first time, centred on the second click (F3) |
| Survey and back | B09 | Done, exact row |
| Follow a link to the partner station | B10 | Done |
| Zero-length: find, cancel, delete | B11 | Done (F12) |
| Replace 100 comments | B12 | Done, sent as one batch |
| Bulk paste with bad values, fill down | B13 | Unsafe (F2). Fill down worked. |
| Paste past the end of a line | B14 | Unsafe (F1) |
| Insert a shot | B15 | Done through Edit Line |
| Add a line | B16 | Done, not shown on return (F9) |
| Merge, shared edit, detach | B17 to B19 | Done without leaving Data |
| Move three lines, undo | B20 | Done (F18) |
| Rename and delete a section, undo | B21 | Done |
| Delete a line: cancel, confirm | B22 | Done. Undo not judged. |
| 1024x768 | B24 | Good |

## Scope and limits

**Mock limits, not product faults**
- The mock keeps no undo step for deleting a shot or a line, adding a shot, or merging and detaching, so undo of those is **not judged**. It also splits a batch into one undo step per shot; the app itself sent one batch.
- The mock draws every line on the same row of points. My script lays stations out from their measurements at runtime, for display only. F3 also happened before that was in place.
- The mock always claims a deleted shot has a junction and a closure. I answered "none", so the impact list in the delete dialog was not reviewed.
- Line colours, the green map background and saving to disk come from the mock and were not judged.

**Untested:** the real desktop app and its webview, real files, read-only projects, loop closures, touch, screen readers, drag and drop between sections, the Tint menu, and undo of the operations above.

**Harness notes**
- Scenario B was seeded through the app's stores. All other changes went through the UI.
- Step A19 needed a second right-click because the first target was still scrolling. I do not count that against the app.
- While exploring by hand I saw one uncaught error, "Cannot read properties of null (reading 'length')". I could not tie it to a step, and it did not occur in the final run.
- While exploring, the Map toolbar button also opened off target when the row was already selected. That check is not in the final script.

## Files

- Script: [ux-opus-local.spec.ts](ux-opus-local.spec.ts) (goes in `e2e-playwright/`; output folder from `UX_OUT`)
- Full videos: [scenario A](video/scenario-A.webm), [scenario B](video/scenario-B.webm)
- Clips at 0.4x speed: [first line](video/clip-A-first-line.webm), [map and merge](video/clip-A-show-on-map-and-merge.webm), [sort](video/clip-B-sort.webm), [paste overflow](video/clip-B-paste-overflow.webm)
- Screenshots: `screens/`, named by step
