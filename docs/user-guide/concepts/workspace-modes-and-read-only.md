---
title: Workspace modes and read-only states
description: "How Stalagmight's Survey, Data, Plan and Export modes divide editing from analysis, and every reason a project or view can be read-only."
order: 8
tags: [workspace, modes, read-only, closures, speleodb]
related:
  - loop-closures-and-adjustment.md
  - speleodb-editing-and-offline-copies.md
  - gas-reach-and-reserves.md
---

# Workspace modes and read-only states

Stalagmight keeps editing separated from dive planning, adjusted-view
inspection and exporting so you can never modify a survey by accident while
preparing a dive or generating a map. Whenever an editing tool is hidden or
disabled, one of four clear rules is active.

## The four workspace modes

![Editable Survey and Data views separated from read-only Adjusted View, Plan and Export modes](../images/workspace-modes.svg)

An open project is always in one of four modes:

| Mode | Purpose | Editable? | What you see |
|---|---|---|---|
| **Survey** | Build and edit the cave on the map | Yes (in Raw Data View) | Map, **Sections / SpeleoDB** dock, **Details / Warnings** dock, compact **Data** dock, full editing toolbar |
| **Data** | Enter, paste, filter and audit shots in a spreadsheet | Yes (in Raw Data View) | Full-window table across all lines, optional live **map pane** beside it |
| **Plan** | Compute gas reach, turn pressures, stage drops and DPV range | Read-only | Adjusted map, **Gas & route planning** panel, **Cylinders / DPV / Segments / Profile** tabs |
| **Export** | Render map images and export survey files | Read-only | Live export preview and **Export** options panel |

Switch between **Survey**, **Data** and **Plan** from the top bar; enter
**Export** from **Menu > Export** and leave it with **Close export**. While an
export file is actively being written, switching modes or opening another
project waits until the export finishes.

## Why editing is hidden vs disabled

Stalagmight distinguishes between modes that are *never* for editing and
temporary read-only states inside an editable mode:

- **In Plan and Export modes**, mutating tools (**Import**, **Undo**,
  **Redo**, **Merge**, **Comment**, **Move**) are **hidden** outright so the
  toolbar stays uncluttered. **Select** and **Measure** remain available on
  the map in **Plan** mode and during survey-data exports (while **Map Image**
  export replaces the map area with the live export preview).
- **In Survey and Data modes**, editing controls stay visible but become
  **disabled** (with a reason shown on hover or in the status bar) when the
  active view or project state is read-only.

## Every reason a project can be read-only

If you want to edit a survey and the editing tools or **Save** are disabled,
check these four causes:

1. **You are in Plan or Export mode:** Switch back to **Survey** or **Data**
   in the top bar (or click **Close export**).
2. **You are viewing the Closures Computed View:** Adjustment is a
   non-destructive display mode; raw measurements are always edited in the
   **Raw Data View**. Open **Display** and switch **Geometry** back to **Raw
   Data View** (in **Data** view, click **Resume editing** in the read-only
   banner at the top, or open the **map pane** to use **Display**). See
   [Loop closures and adjustment](loop-closures-and-adjustment.md).
3. **The SpeleoDB project is not open for editing:** Only one collaborator can
   edit a SpeleoDB project at a time. A shared survey opens read-only when you
   are offline or signed out (*"Read-only copy - connect to SpeleoDB to
   edit"*), when your account has view-only access (*"Read-only - your
   SpeleoDB access does not allow editing"*), or when another collaborator (or
   another session) is currently editing it. Open the **SpeleoDB** tab to check
   status or click **Resume editing**. See
   [SpeleoDB editing and offline copies](speleodb-editing-and-offline-copies.md).
4. **The file was saved by a newer version of Stalagmight:** The status bar
   reads **Read-only**, and **Save**, **Save As**, **Import**, **Undo** and
   **Redo** stay off so older builds cannot strip newer features. You can
   still view, measure, plan dives and export; update Stalagmight to edit and
   save the project.

Viewing preferences that never alter survey geometry - such as panning,
zooming, switching map colors or palettes, and hiding sections on the map -
keep working even in read-only states.
