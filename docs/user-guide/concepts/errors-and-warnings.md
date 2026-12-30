---
title: Errors and warnings
description: "The difference between errors and warnings in Stalagmight, which checks are errors, and the per-project thresholds that decide when warnings appear."
order: 2
---

# Errors and warnings

In the [Warnings panel](../screens/warnings-panel.md), issues are split into
two severities:

- **Error** (red badge): the data is impossible, for example a shot shorter
  than its depth change. Always fix errors.
- **Warning** (yellow badge): values that should be close are far apart, for
  example azimuth in and out more than a few degrees apart. The shot may need
  to be retaken more carefully.

Stalagmight still draws the survey as well as it can while errors are open.
Both are listed in the Warnings panel, with
the shot named by its two stations and its line: "Shot 4 → 5 has zero
length", on `Main Line: 4 → 5`. See
[Names and Station IDs](sections-shots-stations.md#names-and-station-ids).

## Thresholds

When a warning appears is set per project in **Local settings** (project menu,
or the **Details** tab). **Settings > Validation** holds the defaults for new
projects:

- Minimum shot length, maximum shot length
- Max depth change per shot
- Azimuth in/out difference
- Pitch in/out difference
- Inclination vs depth

## Details

- Errors: zero or negative length, azimuth or inclination out of range,
  negative LRUD, a value that is not a number, length shorter than the depth
  change, a loop closure that joins the two ends of one shot.
- Warnings: length shorter or longer than the limits, a large depth change,
  azimuth in and out too far apart, inclination in and out too far apart,
  inclination that disagrees with the depth change, a
  [GPS fix](zero-datums-and-gps-fixes.md) far from where the survey puts its
  station, a part of the survey the Closures Computed View could not adjust,
  a piece of the survey that nothing places (in a project with a zero datum).
- Several zero datums on connected lines are not an error: the first one
  places the survey and the others are GPS fixes.
- Errors can only be fixed. Warnings can also be ignored.
- A GPS fix is far when its GPS position and its surveyed position are more
  than 15 m apart, plus 2% of the survey distance back to the zero datum that
  places the survey. That limit is fixed, not a project setting.

## How far over

**Survey Issues** coloring and the **Errors** labels in the
[Display menu](../screens/display-menu.md) show how far over a threshold a shot
is, not just whether it is. By default, a shot is green when its readings agree,
yellow at the warning level, and red at the maximum level (three times the
warning threshold for angle checks, 1 m / 3 m for length vs depth, and 1% / 5%
for loop closures). An error always sits at the maximum level (red on the
default palette), so the maximum color on the map can mean either an error or a
large disagreement between readings. Ignoring a warning takes that
difference out of the shot's color and label.

Use the cog inside the **Survey Issues** legend to adjust the levels, change
the palette or leave an error out of the colors. These settings only change
the map. When **Errors** labels are on, select **?** next to the cog to show
or hide the abbreviation key.
