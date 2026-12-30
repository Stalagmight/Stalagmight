---
title: Display menu
description: "The Display menu controls what the survey map shows: color modes, grid and satellite, map elements, comments and labels, and the adjusted view."
order: 15
---

# Display menu

What the map shows. Opened by **Display** in the top right of the
[survey view](survey-view.md). Highlighted options are on.

![Display menu](../images/display-menu.png)

1. **Color**, one at a time:
   - **Line**: each line in its own color.
   - **Depth**: color by depth.
   - **Distance**: color by distance along the cave from the entrances: the
     zero datums marked
     [Entrance](../concepts/zero-datums-and-gps-fixes.md#entrance). Click a
     station to measure from there instead.
   - **Survey Issues**: each shot by how far its readings disagree: by default
     green where they agree, yellow at the warning level, and red at the maximum
     level or for an error. A legend shows the scale, and the cog inside it
     changes the palette, the levels of each error and which errors count. See
     [Errors and warnings](../concepts/errors-and-warnings.md).
2. **Overlays**: **Grid** and **Satellite** imagery.
3. **Map elements**: **Stations**, **Shots**, **Jumps**, **References** and
   **Zero datum** stations.
4. **Comments & labels**: **Line names**, **Station IDs**, **Station
   names**, **Station comments**, **Shot comments**, **Shot data** and **Errors**
   labels. **Errors** labels each shot with how far its readings disagree, for
   example `Δaz 23.4° Δinc 4.0° Δi/d -10.0° ΔL +0.4m`, and each loop closure with
   its error, for example `Loop 2.1% 0.84m`. The abbreviation key starts
   collapsed. Select **?** next to the cog to show or hide it. In color modes
   other than **Survey Issues**, look for these controls on the **Error labels**
   card. Turning off **Errors** labels closes the key.
5. **Geometry**:
   - **Raw Data View**: the survey as measured.
   - **Closures Computed View**: corrected by the
     [loop closures](../workflows/closing-a-loop.md) and bent through any
     [GPS fixes](../concepts/zero-datums-and-gps-fixes.md). Read-only.

## Details

- **Grid** adds a **Grid spacing** setting.
- **Station IDs** and **Station names** label the stations in two ways, and
  only one can be on: turning one on turns the other off. **Station IDs**
  shows each station's Station ID, the number unique in the project.
  **Station names** shows each station's name, unique within its line, such
  as the MNemo station number from a `.dmp` import. Merged stations get one
  label, the main line's (see
  [Labels at merged stations](../concepts/sections-shots-stations.md#labels-at-merged-stations)).
  See
  [Names and Station IDs](../concepts/sections-shots-stations.md#names-and-station-ids).
- **Closures Computed View** is unavailable when there are no loop closures
  and no GPS fixes to adjust. Edit in the **Raw Data View**.
- **Distance** measures from entrances by default. With no zero datum marked
  **Entrance**, nothing is colored until you click a station with **Select** to
  measure from it.
- **Errors** labels: a value that rounds to zero is left out, and so is one
  whose warning you ignored. ΔL appears only on shots steeper than 15°; on a
  flatter shot a small inclination error would change it by metres. Where labels
  overlap, the worst error is shown. Shot labels hide with **Shots**, loop
  closure labels with **Stations**.
- The **Survey Issues** cog: pick a palette (**Default** is green, yellow,
  red), whether a shot takes the color of its **Worst error** or the
  **Average** of its errors, and switch errors on or off. Each error has a
  **Min**, **Warn** and **Max** level over a histogram of the survey's values:
  at Min or below a shot reads as agreeing, Warn is the middle of the palette,
  Max its end. A switched-off error also leaves the Errors labels and the
  legend. These only change the map; which shots get a warning is still set by
  the thresholds in **Local settings**. The levels reset when you open another
  project; the rest is remembered.
- While the [Warnings tab](warnings-panel.md) is open, **Survey Issues** and
  **Errors** are on and marked as automatic. Changes you make then last until
  you leave the tab, and are not saved. Leaving the tab brings your own choices
  back.
- The choices are remembered between sessions, except **Distance** and
  **Survey Issues** coloring.
