---
title: Loop closures and adjustment
description: "How Stalagmight keeps raw survey shots untouched while Closures Computed View distributes loop misclosure and bends the cave through GPS fixes."
order: 5
feature: editing
tags: [closures, loops, adjustment, geometry, gps]
related:
  - zero-datums-and-gps-fixes.md
  - sections-shots-stations.md
  - workspace-modes-and-read-only.md
---

# Loop closures and adjustment

Every real cave survey accumulates small compass, tape and depth errors. When
a passage loops back onto an earlier tie-off - or reaches a second entrance
with a [GPS fix](zero-datums-and-gps-fixes.md) - those small errors show up
as a gap between two stations that are physically the same spot. Stalagmight
adjusts that gap non-destructively so your measured readings are never
overwritten.

![How Closures Computed View adjusts a loop while keeping spurs intact](../images/closure-adjustment.svg)

## Raw Data View vs Closures Computed View

Stalagmight always keeps your recorded shots intact as the source of truth.
Adjustment is a **display and analysis mode**, never a destructive rewrite:

- **Raw Data View** draws every shot exactly as measured from each piece's
  placement datum. All editing happens here.
- **Closures Computed View** computes adjusted station coordinates on top of
  the raw shots, closing eligible loop closures and bending the survey through
  any [GPS fixes](zero-datums-and-gps-fixes.md). It is read-only so you never
  accidentally compound new measurements onto already-adjusted coordinates.

Because the adjusted positions are recalculated cleanly from the raw survey
whenever you add, edit or remove a closure, removing a bad closure immediately
restores the true unadjusted geometry without leaving stretched shots behind.
**Closures Computed View** becomes available in the **Display** menu as soon
as the project has at least one eligible loop closure or GPS fix.

Headline statistics (total survey length, penetration distance and depth) are
always calculated from the measured geometry. **Plan** mode and **Map Image**
exports automatically display the Closures Computed View whenever adjustments
exist, while Ariane exports write your raw measurements together with your
closures and zero datums so Ariane can run its own adjustment.

## How misclosure and error percentage are measured

Stalagmight recalculates each closure's figures live from your raw shots:

- **Misclosure distance** is the 3-D distance between the two ends' raw
  positions (also split into horizontal and vertical components in the closure
  dialog).
- **Path length** is the shortest path **along shots** between the two
  stations (merged junctions are free; other loop closures are not counted as
  shortcuts, so multi-loop caves report the true surveyed loop length). When a
  closure ties two separate pieces that each have their own zero datum, the
  summed shot length of the first piece is used.
- **Error percentage** is misclosure distance divided by path length. In the
  closure dialog, under 1% is green, under 3% is yellow, under 5% is orange
  and 5% or higher is red.

## How the adjustment distributes error

When you switch to **Closures Computed View**, Stalagmight runs a weighted
least-squares solve across every connected component that contains an eligible
loop closure or GPS fix:

- **Weighted by shot uncertainty:** Longer shots and shots with larger compass
  or length uncertainty absorb slightly more of the horizontal adjustment than
  tight, short shots.
- **Spurs stay rigid:** Dead-end side passages and spurs that do not form part
  of a closed loop or carry a GPS fix are never stretched; they translate
  rigidly with the junction they leave from.
- **Anchors stay fixed:** Each piece's placement datum stays on its GPS
  position. A hard GPS fix (**Accuracy (m)** = `0`) pulls the survey directly
  to its GPS coordinate, while a soft GPS fix (**Accuracy (m)** > `0`) lets
  the survey share the discrepancy according to its stated uncertainty.
- **Depths:** Stations keep their raw measured depths, except that the two
  ends of an adjusted loop closure share their mean depth.

## When a closure becomes a merge or is removed

A loop closure exists only for a genuine loop. If a later topology edit - such
as deleting a shot with **Split into two lines**, detaching a line or removing
a zero datum - leaves a closure as the *only* connection between two
otherwise separate pieces, Stalagmight promotes that closure into a normal
station merge and moves the free piece onto it (a closure between two
independently placed zero-datum pieces stays a closure).

Conversely, if a merge or combine collapses a closure's two ends onto the same
station, or leaves a closure spanning the two ends of a single shot,
Stalagmight removes that invalid closure and notifies you so one **Undo** can
restore everything together.
