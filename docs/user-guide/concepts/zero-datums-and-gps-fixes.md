---
title: Zero datums and GPS fixes
description: "How Stalagmight handles one or several GPS points in a cave survey: placement datums, GPS fixes, accuracy, entrance markers, far-fix warnings and role changes."
order: 2
tags: [zero-datum, gps, closures, planning, export]
related:
  - sections-shots-stations.md
  - loop-closures-and-adjustment.md
  - errors-and-warnings.md
---

# Zero datums and GPS fixes

A **zero datum** ties a survey station to a real-world GPS position. Many
caves have more than one GPS point - for example, a second entrance or a
radiolocation fix inside the passage. Stalagmight supports multiple zero
datums in the same project and automatically assigns each one a role based on
the order in which they were set.

![Placement datum and GPS fix roles](../images/zero-datum-roles.svg)

## Placement datums and GPS fixes

Every connected piece of a survey (lines joined by shots and merges) has at
most one **placement datum**: the first zero datum set on that piece. It fixes
the piece in the world - that station sits exactly on its GPS position, and
every other station on the piece is positioned relative to it from the
measured shots. Separate pieces that are not merged to each other each have
their own placement datum.

Every later zero datum on the same connected piece is a **GPS fix**. In the
**Raw Data View**, a GPS fix moves nothing: the survey stays exactly as
measured from the placement datum, and the fix is drawn on the map as a hollow
ring. When you switch to the **Closures Computed View** (or to **Plan** or
**Export**), Stalagmight bends the survey smoothly so it passes through the
GPS fix alongside any [loop closures](loop-closures-and-adjustment.md).

A GPS fix on its own is enough to enable the **Closures Computed View** in the
**Display** menu, even when the survey has no loop closures.

| View or export | What a GPS fix does |
|---|---|
| Raw Data View | Moves nothing; the station stays where the measured shots place it. |
| Closures Computed View | Bends the adjusted survey through the fix's GPS, together with loop closures. |
| Plan and map image export | Uses the adjusted geometry, so routes and exported maps reflect the fix. |
| Ariane export | Writes every zero datum as a START at its GPS; Ariane pins each START exactly. |

Both **Details** and the **Edit Station** dialog tell you whether a zero datum
is acting as a placement datum or a GPS fix.

## Accuracy

**Accuracy (m)** applies only to GPS fixes, from `0` to `1000` meters.

At the default of `0`, the GPS fix acts as a hard pin: the adjusted survey
passes directly through the GPS coordinate. Entering a larger value tells
Stalagmight to trust the GPS reading less and let the survey carry more of the
discrepancy - useful for a phone or smartwatch fix under canopy or a
radiolocation point with a known horizontal uncertainty.

## Entrance

A zero datum marked **Entrance** represents a physical way into the cave.
Stalagmight starts two features from entrances:

- **Distance** coloring in the Display menu measures cave penetration from
  every entrance.
- **Plan** mode starts a dive from all entrances when you choose
  **Start from entrance**. See
  [Gas reach and reserves](gas-reach-and-reserves.md).

A placement datum is always an entrance. A GPS fix starts ticked as an
entrance when placed on the first or last station of a line, and unticked in
the middle of a line (such as a radiolocation point), and you can toggle it in
**Edit Station**.

## The far GPS fix warning

If a GPS fix sits farther from its surveyed position than ordinary survey
error explains, Stalagmight warns you. The expected tolerance is **15 m plus
2% of the survey length** along the shots back to that piece's placement datum
(for example, up to 43 m over 1400 m of survey). This limit is fixed rather
than a project threshold.

The warning appears in four places: in **Edit Station** as soon as you enter
the coordinates (you can still save), in the station's **Details**, in the
**Warnings** panel with **Go to station**, **Edit zero datum** and
**Ignore (keep value, don't warn again)**, and as a notice above the map in
the Closures Computed View. Ignoring the warning holds only for that GPS
reading; editing the coordinates brings the warning back if the gap is still
large.

## How roles change when you edit

Because roles follow connectivity, certain edits change which zero datum
places a piece:

- **Removing a placement datum** promotes the next zero datum on that piece
  (in the order they were set) to placement datum and moves the piece onto its
  GPS.
- **Unmerging or deleting part of a piece** splits it into separate pieces,
  each placed by its own earliest zero datum.
- **Merging two placed pieces** moves the piece whose zero datum was set later
  to meet the earlier one, turning the moved piece's datum into a GPS fix. The
  merge dialog reports which piece moves and by how much.
- **Editing coordinates** moves a placement datum's piece to the new GPS
  (leaving other independently placed pieces on their own GPS), whereas
  editing a GPS fix moves nothing in the Raw Data View. Changing only
  **Accuracy (m)** or **Entrance** never moves anything.

## Export and version compatibility

When exporting to Ariane, every zero datum - placement datum and GPS fix
alike, including non-entrance fixes - is written as an Ariane START at its
GPS. Ariane pins every START exactly and ignores **Accuracy (m)**; Stalagmight
notes this after the export when any fix had an accuracy above zero.

Older versions of Stalagmight cannot modify or resave a project written by
this version (earlier builds open it read-only or refuse older formats), so
GPS fixes and accuracies cannot be dropped by accident. When opening a project
from an older version where a merge had previously pulled apart two
independently placed pieces, Stalagmight converts that stretched merge into a
loop closure so each piece keeps its placement; merge the stations again if
you want to join the pieces and make the later datum a GPS fix.
