---
title: Lines, shots and stations
description: "How Stalagmight models a cave survey: stations, shot kinds, LRUD, lines, sections, names and Station IDs, merged junctions, loop closures and zero datums."
order: 1
tags: [survey, stations, lines, shots, naming]
related:
  - zero-datums-and-gps-fixes.md
  - errors-and-warnings.md
  - loop-closures-and-adjustment.md
---

# Lines, shots and stations

Stalagmight models data based on common cave survey conventions:
stations tied along cave line, straight shots between consecutive stations,
and lines that join where passages meet. Understanding how those pieces fit
together explains how Stalagmight names stations, calculates survey length,
and keeps junctions clear when lines merge or close loops.

## The building blocks

A **station** is a tie-off or survey point. Every station has a **name** such
as `17`, `4a` or `A3` (unique within its line) and an immutable **Station ID**
(a number unique across the entire project). Editable station names let you
mark unique or recognizable points in the cave, making it easier to stay
oriented in a large survey, while Station IDs continue to identify each
station reliably even as its name or comment changes over the course of the
survey.

A **shot** is the straight leg between two stations. It is named from its two
endpoint station names, shown as `4 -> 5` (or `Main Line: 4 -> 5` when the
line needs stating), so a shot's name updates automatically whenever either
station is renamed. Every shot has one of three kinds, chosen in the **J/R**
column when entering or editing data:

- **Permanent** (blank): a shot along permanent cave line.
- **Jump** (`J`): temporary line laid to connect permanent lines or tie the
  main line to the surface.
- **Reference** (`R`): a shot retaken along passage that was already surveyed
  so two lines can be tied together without ambiguity. On an MNemo import,
  Stalagmight matches reference shots to suggest where lines join. Reference
  shots are left out of total survey length so the same passage is never
  counted twice.

Optional **LRUD** readings record the left, right, up and down distances from
the station to the cave walls to capture passage dimensions.

A **line** is a sequence of shots surveyed together along one stretch of cave,
with its own unique name, color, surveyors, explorers and date. A **section**
is a named, colored folder of lines representing a region of the cave (such as
"Upper level" or "Downstream sump"). Each line belongs to at most one section;
sections organize the **Sections** panel and let you hide regions on the map
without altering any measurements or statistics.

## How separate lines become one cave

Lines meet in two ways, depending on whether they are already connected:

- **Merging stations** joins two unconnected lines at one shared station,
  turning separate pieces into one connected cave. One common station is kept
  and shown on every line passing through the junction; the other is archived
  together with its name and comment, and **Detach Line from Station** brings
  it back.
- **Loop closures** tie together two stations whose lines are already
  connected through another path. A loop closure draws as a dashed line and
  leaves the measured shots untouched in the Raw Data View; switching to the
  Closures Computed View (or to **Plan** or **Export**) spreads the misclosure
  around the loop. See
  [Loop closures and adjustment](loop-closures-and-adjustment.md).

To place the cave at its real-world coordinates, you assign a
[zero datum](zero-datums-and-gps-fixes.md) to a station. The first zero datum
on a connected piece places that piece on its GPS position; any later zero
datum on the same piece becomes a **GPS fix** that bends the Closures Computed
View without moving raw measurements.

## Names and Station IDs

Stalagmight lets you name unique or identifiable points in the survey using
the station names, while relying on Station IDs underneath so renames or
comment edits never lose track of a station.

| Item | Shown as | Unique within |
|---|---|---|
| Line | `Main Line` | The project |
| Station | `17`, or `Main Line / 17` with its line | Its line |
| Shot | `4 -> 5`, or `Main Line: 4 -> 5` (from its two station names) | Its line |
| Station ID | `512` | The project |

Two different lines can each have a station `3`, so wherever context does not
make the line obvious, Stalagmight prefixes the line name (`Main Line / 3`).
A station keeps its name when you add, delete or reverse shots around it, and
when you split or combine its line (except where combining two lines with
matching numbers adds letters to prevent clashes).

You can rename a station in the **Edit Station** dialog, in the **Stations**
tab of the bottom **Data** panel in
[Survey mode](workspace-modes-and-read-only.md), or directly in **Data** mode.
A station name cannot be empty or duplicate another station on the same line.
A station's **Station ID** is assigned when the station is created, never
changes on rename, and cannot be edited.

Every line requires a name that is unique in the project. **Add line**
suggests the next free placeholder `Line 1`, `Line 2`, and so on. Importing
or adding another project automatically renames clashing lines as `Main (2)`,
`Main (3)`. It is good practice to name lines as soon as possible so a
growing survey stays manageable.

### How new stations are named

When Stalagmight creates stations for you, it names them from their
neighbors so existing station names stay intact:

- **At the end of a line** (**Add Shot After**): takes the previous station
  name plus one (`5` -> `6`, `A3` -> `A4`), skipping names already in use.
- **In the middle of a line** (**Insert Station...**, inserting a row in a
  shot table, or **Split Line Here** along a shot): adds the first free letter
  after the preceding station (`2` -> `2a`, `2b`; `4 -> 5` gets `4a`). Names
  without digits take a hyphen first (`Junction` -> `Junction-a`).
- **At the start of a line** (**Add Shot Before**): picks the next unused
  number on that line (before `0..6` comes `7`; before `A0..A3` comes `A4`).
- **New and imported lines**: hand-entered lines number from `0`, `1`, `2`,
  and so on. Imports keep the names from the source file (MNemo imports keep
  MNemo station numbers) and append a letter if a name repeats within the same
  line (`5` -> `5a`, `Sump` -> `Sump-a`).

A station borrowed from another line through a merge or hidden behind a loop
closure does not occupy its name on the borrowing line, so that line remains
free to have a station of its own with the same name.

### Labels at merged stations and loop ends

A merged station is one common station shared across every line that meets
there: the station the merge kept, with its name and Station ID. If a side
line is merged onto station `Junction` of `Main` and `Junction` is kept, the
side line also displays `Junction` in `Main`'s color (as a colored pill with a
small raised dot in `Main`'s color at full highlighting, or `Junction (Main)`
in plain text and lower highlighting levels). Hovering the pill explains that
it belongs to `Main`, and a shot leaving it blends smoothly from `Main`'s
color at the junction into the side line's color.

The side line's original station is not deleted; it is archived under
**Archived here** in **Details**, freeing its name on the side line. Running
**Detach Line from Station** restores that archived station with its original
name, Station ID and comment. On the map, **Station IDs** and **Station
names** draw the kept station once rather than stacking overlapping labels.

A loop closure can display its two ends the same way when you choose to keep
one end's name in the closure dialog. The hidden end keeps its own measured
position on the map but carries no map label; in lists and tables it displays
the kept station's name (as a pill with "Loop end" on hover, or
`3 (loop end on Main)` in plain text and lower highlighting levels), and
**Details** lists both the station it is shown as and its own position.
Removing the closure restores its original label immediately.
