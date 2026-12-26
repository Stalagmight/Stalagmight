# Astra - Data workspace hands-on review, PR #734 at 688c7033c

**A - Workable for a first survey, with friction.** I could build and connect two lines. Entry was quick once I found the dialog. Creating, extending and renaming all required knowing what to do in Survey.

**B - Easy for finding and correcting data, harder for structural changes.** I located a specific shot in 2,050 rows without scrolling and verified the correction after a map trip. The line tree and active cell sometimes pointed to different lines.

## Ratings

1 blocked, 2 difficult, 3 workable with friction, 4 easy, 5 excellent.

| Category | A | B | Observations |
|---|---:|---:|---|
| Discoverability/onboarding | 3 | 4 | A tells me to Add line but offers a competing Import link. B exposes Find, row types and counts immediately. |
| Entry and keyboard efficiency | 3 | 3 | A supports Tab and multirow paste. B supports Ctrl+End. Both require map placement and a separate endpoint menu to extend. |
| Editing and bulk changes | 3 | 4 | A rejects zero with little guidance. B applied both pasted measurements. Both support direct notes and require a detour for names. |
| Sections and line management | 4 | 3 | Create-and-assign and move are straightforward. B required reorienting the tree before deleting a distant line. |
| Junctions and map context | 4 | 4 | Clickable partners, explicit ownership choices and a named return destination in both. Finding Detach took an edit. |
| Search and navigation | 4 | 4 | A found the note and linked row. B reached the exact match, retained the query and offered a sort reset. Sorting took a context menu. |
| Deletion safety and undo | 3 | 3 | Both let me cancel and preview the target. Clear vs delete is ambiguous. Mock undo prevents a reliable desktop recovery score. |
| Legibility and layout | 3 | 3 | Stable gutters and line context, dim shot IDs and cramped split view in both. |

## Task evidence

| Task | A - empty | B - populated |
|---|---|---|
| Start | [Data](Astart.png) from Survey, zero lines. Opened then canceled Add line. Sidebar folder created [North](Asection.png). | [Data](Bstart.png) with 10 sections, 50 lines, 20 shots each, verified 1,000 shots and 1,050 stations. |
| Enter lines | [Typed](Amanual.png) 12, 45, 0, 1 using Tab and Enter. [Pasted two rows](Apaste.png), zero skipped. Entered 5 instead. Create Line left count at zero until [placement](Afirst.png). Returned manually. Repeated for Side, 2 lines and 4 shots. | [Pasted](Bpaste.png) 3 m and 5 m rows for Spur, placed it, then added Fork. [Ctrl+End](Blast.png) reached the last station, 52 lines and 1,003 shots. |
| Edit and navigate | Length 11.2, Tab to azimuth 77, typed sill in [station comment](Agrid.png). Double-clicking gutter and typing did not rename. Alt+S, Edit, Save, Back to Data showed [Ridge](Arenamed.png). Ctrl+F sill selected 1:1. | [Find beacon](Bfind.png) showed 1 of 1. Pasted [16.5 and 291](Bedit.png) into 49:14. Show on map, close, Alt+S, [Back to Data](Bback.png) preserved row and query, focused comment instead of length. Similarly edited [Point and East](Bstation.png) via Survey and Data. |
| Filter and sort | Untested beyond search. | [With comments](Bfilter.png) left 1 of 2,050. Clicking Length selected column. Right-click, Sort ascending, [Ctrl+Home](Bhome.png) reached zero. Back to survey order restored [interleaving](Brestored.png). |
| Extend | No insert on [row menu](Ashot.png). Fresh run, Alt+S on last station, right-click endpoint, [Add Shot After](Acontext.png), Create Shot. [Pool grew from 2 to 3](AafterAppend.png), 8 m added. Interior insertion unresolved. | Fresh run after detach, Ctrl+End, Alt+S, right-click endpoint, Add Shot After. [Spur grew from 3 to 12 m](Bappend.png), 1,002 shots overall. |
| Share and separate | Placement at same origin joined Main and Side. Owner comment appeared on both. Clicked partner, changed from Side with [explicit scope](Achoice.png), both showed child. Re-edited, [Detach](Adetach.png), confirmed. [Side reverted to blank](Adetached.png), pending text was not applied. | Center clicks missed. Fresh run, placed Spur directly on Tunnel 1 station 1. [Merges and closures](Bmerge.png) isolated 5 rows. Edited owner, followed chip and approved partner change. [Both showed branch](Bboth.png). Detach confirmed, [zero matches](Bdetach.png), Clear all recovered. Separate merge of two already existing lines untested. |
| Delete shots | [Middle shot](Adelete.png) Delete, Cancel retained 4. Shift Geometry reduced to 3. Ctrl+Z restored 4 plus previous shared state. Zero deletion blocked because [typing 0](Azero.png) and paste both rejected it. | [Zero shot](Bzero.png) Cancel retained 1,000. Shift Geometry removed zero, 999. Ctrl+Z restored 1,000 including zero. Ordinary shot 3 repeated 999 then 1,000. Undo also reverted unrelated changes. |
| Organize and delete | Assigned Main to North then created [South](Amove.png) from its badge. Deleted empty North immediately. [Delete Side](AdeleteLine.png) confirmed 1 shot, 6 m. Undo restored Side and North. | Created [Annex](Bsection.png) from Tunnel 1, moved it to Zone 1. Tree remained on [Tunnel 1](Btail.png) while grid selected Fork. Alt+S and Back aligned them. Deleted Fork and empty Annex, [51 lines, 9 sections](Bdeleted.png). |

## Ranked friction and fixes

1. **High - extending a line is hard to discover.** Offer Add shot after on the last Data row and Edit station on station rows. Reuse the Survey dialogs. Label Create Line with the upcoming placement step and return to the created line.
2. **High - deletion shortcut conflicts with the menu.** [The menu](Ashot.png) labels Clear row with Del, while Delete on the gutter opened Delete Shot. Show the effective shortcut for each selection type and identify what survives clearing.
3. **Medium - the tree can point to a different line.** After Ctrl+End, the selected tree line was 1 and the active station was 52:1. Provide Reveal active line and line actions directly on grid headers.
4. **Medium - invalid zero feedback.** Explain the positive length requirement beside the rejected value, including row and column in paste feedback. Explain how existing zero ties can be managed.
5. **Medium - hidden edit scope.** Surface Detach on the partner chip. Explain that detaching returns the original comment and drops the pending edit, or offer to apply it.
6. **Low - readable width.** At 1024x768 [A](Asmall.png) and [B](Bsmall.png) retained actions but clipped Depth Out and hid comments horizontally. Offer compact columns and improve shot-label contrast. At 1440x900 the sticky line corner also clipped the beginning of Length in [B](Bfind.png).

## Scope

Chromium with mocked IPC, synthetic data only. Main viewport 1440x900. Repeated setup for endpoint and placement checks. Mock preview supplies generic relationships. Mock delete handlers mutate arrays without recording corresponding snapshots, so undo stepped into earlier history, including losing Zone 9 and the correction. Verify recovery with native IPC. Overlapping mock geometry and green basemap limit spatial conclusions. No persistence, native performance or real project claims.

[Main A](A.webm) and [B](B.webm), [additional A](Aextra.webm) and [B](Bextra.webm). [Review script](ux-astra-local.spec.ts) with [A](A.txt), [B](B.txt), [extra A](Aextra.txt) and [extra B](Bextra.txt) action transcripts. The saved script uses a relative output directory and EXTRA=1 to choose additional runs. These are exploratory sessions with pauses and missed targets, not regression assertions.
