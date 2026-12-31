---
title: Inclination and north reference
description: "Why Stalagmight stores pitch as positive-down, how external +up formats convert once on import, and how magnetic vs true north and declination behave across combines and exports."
order: 7
tags: [inclination, pitch, declination, north, import, export]
related:
  - sections-shots-stations.md
  - errors-and-warnings.md
  - zero-datums-and-gps-fixes.md
---

# Inclination and north reference

Underwater cave surveys routinely mix instruments and file formats that use
different conventions for vertical angles and compass north. Stalagmight
normalizes vertical pitch to a single sign convention at import and keeps
track of each line's north reference so edits, validation and exports stay
predictable.

![Stalagmight inclination sign convention: positive is down](../images/inclination-sign.svg)

## Inclination is positive-down

Everywhere inside Stalagmight, stored and displayed inclination (pitch) is
**positive-down**:

- **`+` (positive):** the shot descends and depth increases (for example
  `+30°` going from 10 m to 20 m depth).
- **`0°`:** horizontal shot at constant depth.
- **`-` (negative):** the shot ascends and depth decreases.

Because underwater cave surveys already measure **Depth In** and **Depth Out**
as positive numbers increasing downward, positive-down pitch sits in the exact
same frame as depth. You can compare a shot's pitch against its depth change
directly without mentally flipping signs, and what Stalagmight displays in the
UI is the exact value stored in the project.

When a shot records both **Inclination In** and **Inclination Out**, both are
foresights in the same direction (not a reversed backsight), so validation
compares and averages them directly. Reversing a shot negates its pitch, as it
must under any sign convention.

## Automatic conversion on import and export

Dry-cave formats and most survey devices store inclination as **positive-up**
(descending shots are negative). Stalagmight flips the sign **once at the
import boundary** and nowhere else:

| Format | In-file convention | What Stalagmight does |
|---|---|---|
| MNemo `.dmp` | `+up` (`-90°` = straight down) | Converts to `+down` on import |
| Compass `.dat` / `.mak` | `+up` | Converts to `+down` on import |
| Walls `.srv` / `.wpj` | `+up` | Converts to `+down` on import |
| Ariane `.tml` / `.tmlu` | `+up` | Converts to `+down` on import and back to `+up` on Ariane export |

Because Ariane export converts back to `+up`, a `.tml` or `.tmlu` file
exported from Stalagmight round-trips back into Stalagmight with its
inclinations intact.

## North reference and magnetic declination

Each line records whether its azimuths are referenced to **magnetic north**,
**true north** or **grid north** (from Walls imports), together with its
magnetic declination or grid convergence where supplied by an import (such as
Compass, Walls or Ariane).

- **Combining lines:** When you combine two lines that use different north
  references, Stalagmight converts the joining line's bearings into the kept
  line's north reference so the combined line stays internally consistent.
- **Exporting to Ariane:** An Ariane file holds only one north reference for
  the whole file. If your lines use grid north or mix north references or
  declinations, Stalagmight rotates all exported bearings to true north for
  the Ariane file while leaving your project untouched (and notifies you after
  the export). If mixed lines include some without a recorded declination,
  bearings export as measured and Stalagmight warns that Ariane will apply its
  own declination to all lines.
