---
title: Errors and warnings
description: "How Stalagmight separates survey errors from warnings, which checks belong to each, how per-project thresholds work, and how Survey Issues coloring grades disagreement."
order: 3
tags: [validation, warnings, errors, display]
related:
  - zero-datums-and-gps-fixes.md
  - loop-closures-and-adjustment.md
  - sections-shots-stations.md
---

# Errors and warnings

Stalagmight continuously checks your survey data for physically impossible
readings and for disagreements between different measurements and instruments.
It splits what it finds into two severities so you can tell broken data apart
from shots that simply look noisy.

- **Error** (red badge): the reading is physically or structurally impossible -
  for example, a shot shorter than its depth change, or a loop closure
  spanning a single shot. Errors cannot be ignored; fix them before trusting
  the survey.
- **Warning** (yellow badge): values that should agree are farther apart than
  your thresholds allow - for example, azimuth in and out differing by several
  degrees. A warning may point to a typo or a shot worth retaking, and can be
  ignored if the reading is known to be genuine.

Stalagmight still draws the survey as best it can while errors are open. In
the **Warnings** tab, every shot issue identifies its line and stations (such
as `Main Line: 4 -> 5`) so you can jump straight to the shot, edit its
readings or ignore a verified warning.

## What counts as an error vs a warning

**Errors** are always active and cannot be tuned down:
- Zero or negative shot length.
- Azimuth or inclination out of valid range, negative LRUD, or a non-numeric
  value.
- Shot length shorter than the vertical depth change between its two ends.
- A [loop closure](loop-closures-and-adjustment.md) joining the two ends of a
  single shot (which would collapse that shot to zero length).

**Warnings** cover disagreements and structural loose ends:
- Shot length below the minimum or above the maximum limit, or an unusually
  large depth change on one shot.
- Azimuth in and out, or inclination in and out, disagreeing beyond threshold,
  or inclination disagreeing with the measured depth change.
- Depth readings meeting at a merged junction or aligned tie group differing
  by more than 0.5 m (a fixed rule, not a project setting).
- A [GPS fix](zero-datums-and-gps-fixes.md#the-far-gps-fix-warning) farther
  from its surveyed position than 15 m plus 2% of the survey distance to its
  placement datum (a fixed rule, not a project setting).
- A region of the survey that the Closures Computed View could not adjust.
- A disconnected piece of the survey that has no zero datum and no connection
  to a placed part (shown only in projects that already have a zero datum).

Having multiple zero datums on connected lines is not an error: the first
places the survey and the rest act as GPS fixes.

## Thresholds

The numeric limits that trigger shot warnings are stored **per project** under
**Menu > Local settings** (or in the **Details** tab). Defaults for brand-new
projects live in **Settings > Validation** and cover:

- Minimum and maximum shot length
- Maximum depth change per shot
- Azimuth in/out difference
- Pitch (inclination) in/out difference
- Inclination versus depth disagreement

Changing a threshold updates the **Warnings** list immediately without editing
any survey measurements.

![Local settings Validation tab showing per-project shot length, depth change and reading disagreement thresholds](../images/ui-local-settings-thresholds.png)

## How Survey Issues coloring grades disagreement

Switching map coloring to **Survey Issues** (or opening the **Warnings** tab,
which enables it automatically) shows *how far* over a threshold a shot is,
not just pass or fail. On the default palette, shots whose readings agree are
green, shots at the warning threshold are yellow, and shots at the maximum
level are red (by default three times the warning threshold for angle checks,
1 m / 3 m for length versus depth, and 1% / 5% for loop closures).

![Cenote Naharon colored by Survey Issues: full cave overview on the left and a zoomed-in passage with Errors labels showing per-shot azimuth, inclination, depth and length residuals on the right](../images/ui-naharon-survey-issues.png)

An error always plots at the maximum level, so red on the map can mean either
a hard error or a large disagreement between readings. Turning on **Errors**
labels in the **Display** menu prints the exact residuals on each shot (`Δaz`,
`Δinc`, `Δi/d`, `ΔL`) and loop closure (`Loop %` and distance), as shown in
the zoomed-in view above. Ignoring a warning removes that disagreement from
both the shot's color and its label.

Clicking the cog beside the **Survey Issues** legend lets you change the
palette, switch between coloring by a shot's **Worst error** or **Average**,
adjust the Min / Warn / Max visual levels, or exclude specific error types
from the map colors. Those legend controls affect only the map's colors and
**Errors** labels; which shots appear in the **Warnings** tab is always
controlled by the project's thresholds in **Local settings**.

![Survey Issues colors popover showing the palette picker, Worst error vs Average mode, per-check toggles and a log-scale residual histogram](../images/ui-survey-issues-popover.png)
