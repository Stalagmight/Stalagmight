---
title: Placement mode
description: "Placement mode: drop a new line on the map with one click, snap it to an existing station to merge, or press Esc to go back and change details."
order: 5
---

# Placement mode

After **Place on map...** in the [New line dialog](create-section-dialog.md), the
new line follows the pointer. Click the map to drop it there. The [DMP import](dmp-import.md#step-5-place-the-rest-by-hand)
uses the same mode for lines it could not connect.

**Pick start on map now...** (or the crosshair button beside **Starts at** in the
[New line dialog](create-section-dialog.md)) uses the same map picker before you
finish entering shots: click a station or open space to fill **Starts at** and
return to the dialog with your drafts kept.

It does not need to be accurate: the line can be moved later, or anchored to
a [zero datum](../concepts/zero-datums-and-gps-fixes.md).

![Placement mode](../images/placement-mode.png)

1. The line's first station, under the pointer. It lands where you click.
2. **Esc** goes back to the dialog that started placement, with everything you
   entered. For a hand-entered line that is the
   [New line dialog](create-section-dialog.md), and the banner says so.
3. Zoom. The scroll wheel zooms too.

## Moving the map while placing

A plain drag does not pan here, because a press is what drops the line. To
move the map, hold Ctrl and drag, or drag with the middle mouse button.

## Details

- Pointing at an existing station snaps the line to it, and the banner names the
  station (**click to join Main Line: 12**). Clicking then merges the two.
- A line you started in the [data view](data-view.md) takes you back there once it
  is placed.
- A right-click does the same as **Esc**. On a touch screen, a **Cancel**
  button does it.
- The toolbar is disabled until the line is placed.
