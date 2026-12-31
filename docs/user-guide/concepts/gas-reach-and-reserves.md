---
title: Gas reach and reserves
description: "How Stalagmight Plan mode models inbound gas cost, real-gas compressibility, reserve strategies, movable stage drops, jump multipliers, DPV range and where the model stops."
order: 6
feature: planning
tags: [planning, gas, stages, dpv, reserves, safety]
related:
  - zero-datums-and-gps-fixes.md
  - sections-shots-stations.md
  - workspace-modes-and-read-only.md
---

# Gas reach and reserves

**Plan** mode turns your cave survey into a live **reach field** that answers
one question: starting here, on this gas and propulsion setup, how far into
the cave can you expect to swim before you must turn? Understanding the
assumptions underneath the calculation helps you interpret turn pressures,
stage drops and DPV limits accurately.

> [!WARNING]
> Plan mode models a **single open-circuit diver** and computes **inbound gas
> reach only**. The exit swim is not simulated leg-by-leg, **no decompression
> is modelled**, and there is no gas-mix or oxygen-toxicity calculation. Plan
> mode is not a substitute for proper cave training and gas planning or
> management. All calculations are illustrative in nature and will not reflect
> actual speed of travel, flow, or other factors affecting gas consumption. No
> survey is 100% accurate, and Stalagmight is software: every software has
> bugs and will make errors. Assume all results given are inaccurate. Use at
> your own risk.

## How each leg costs gas

For every shot along the survey, Stalagmight calculates the inbound gas spent
swimming that leg from its 3-D slope length, mean depth, breathing rate and
speed:

- **Depth pressure:** Ambient pressure at the midpoint of the shot, at 1 bar
  per 10 metres of water (`1 + depth / 10`).
- **Travel time:** The shot's 3-D measured length divided by the leg's inbound
  speed (either that segment's custom speed, the survey speed or **Swim
  speed**).
- **Effective breathing rate:** Your **RMV (surface air consumption)** times
  any applicable leg multiplier.

Different [shot kinds](sections-shots-stations.md) are weighted differently:

| Connection | Included in gas plan | Cost |
|---|---|---|
| Permanent shot | Yes | Base RMV |
| Jump (`J`) | Yes | Base RMV x **Jump RMV multiplier** (default `1.5`) |
| Reference (`R`) | No (unless **Route through reference ties** is enabled in Settings) | When opted in, also takes the jump multiplier |
| Station merge / loop closure tie | Yes | Zero gas and zero swum distance (same physical point) |

Swum distance and average depth exclude zero-length merge and closure ties,
while **Max depth** checks every station along the route including tie ends.
When a parameter is invalid or conservative clamping applies, Stalagmight
always errs toward **less reach**, never more.

## Deliverable gas and reserve strategies

Cylinder volumes are always corrected for real-gas compressibility (air
Z-factor, clamped so compressibility can never credit extra gas). With
**Conservative gas** enabled (the default), an overfilled cylinder is capped
to its rated working pressure before computing usable gas.

Only enabled **Back gas** and **Stage** cylinders count toward inbound
penetration gas. **Dil-out**, **Bailout** and **Deco** tanks are excluded
everywhere, and unticking **On** removes a cylinder from budget, gauges and
stage drops without deleting it.

![Inbound penetration gas budget by reserve strategy](../images/gas-reach-reserves.svg)

| Gas strategy | Back gas used going in | Stage gas used going in | Stage drops |
|---|---|---|---|
| **All thirds** *(default)* | `1/3` of deliverable gas, less **Safety margin** | Same rule for enabled stages | None |
| **Half Minus: 1 stage** | `1/4` of deliverable gas | Stage 1 down to `(fill + Stage reserve) / 2` | 1 |
| **Half Minus: 2 stages** | `1/6` of deliverable gas | First 2 enabled stages in table order | 2 |
| **Free** | Your typed **Usable** pressure per tank | Your typed **Usable** pressure per tank | 1 per stage with usable gas |

In **Half Minus**, each stage is breathed on the way in down to its drop
pressure - halfway between full and **Stage reserve** (default `30 bar`) -
leaving the second half to breathe back down to reserve on the exit after
pickup. Stages are consumed strictly in cylinder table order.
If your rig has fewer enabled stages than the selected Half Minus strategy
needs, both the calculation and the UI fall back together to **All thirds**.

## Stage drops and moving them along the route

By default, Stalagmight places each stage drop at the first station along your
route where cumulative gas spent reaches that stage's inbound allowance (and
clamps to the turnaround if the cave is shorter than the staged gas).

When you move a stage drop on the map to match a real tie-off, the plan
recalculates around that real drop point:

- **Moved shallower (earlier):** you clip off the tank before finishing its
  inbound allowance. That surplus gas stays stranded in the dropped bottle, so
  your total inbound budget shrinks and the turnaround pulls back.
- **Moved deeper (later):** you breathe past the half-minus point into the
  stage's reserve. Reach extends, the drop marker turns **red**, and the
  **Plan** readout warns that the plan breathes into stage reserve gas
  (clamped at tank empty).

## Reach field, endpoints and way points

Starting from your chosen origin (all
[entrances](zero-datums-and-gps-fixes.md#entrance) when using **Start from
entrance**, or any station you pick), Stalagmight computes the lowest-gas path
to every connected station:

- **Gold to purple:** stations within your inbound budget.
- **Faded:** connected passage beyond your gas or scooter range.
- **Grey:** passage not connected to the start at all.

An **Endpoint** is a steering hint: if it lies past your budget, Stalagmight
stays on your chosen passage and turns early at the last reachable station on
the way there rather than jumping to another tunnel. **Way points** are hard
constraints visited in order, each paying real gas; if a way point is
unreachable or deleted during a later survey edit, the plan stalls rather than
silently skipping it. **Marked points** are visual annotations only and never
affect routing or gas.

## DPV scooter range

Stalagmight models a **primary plus mandatory backup** scooter rig only (no
single-scooter swim-out model):

- **Usable one-way range** equals the weaker scooter's `speed x burn time`,
  reduced by **Range reserve (%)**. It is not halved because the primary
  scooters in and the backup scooters out.
- **Battery drains by time on slow legs:** Riding a segment slower than the
  slower scooter's cruise speed burns range faster per metre of cave line, so
  **Scooter range used** can exceed **Distance to turnaround**.
- **Turn on scooter range:** When battery range caps a leg before gas runs
  out, the turnaround moves back to the range limit and the readout notes that
  scooter range - not gas - turns the dive.

## Where the model stops

- **Exit is not simulated leg-by-leg:** Only the inbound leg is costed against
  your penetration budget; the return gas is protected by your reserve rule.
  On the **Profile** tab's **Time** axis, inbound legs plot at their segment
  speeds and swum return legs plot at **Swim speed** (with scootered legs
  mirroring their inbound pace on the backup scooter).
- **Measured lengths vs displayed map:** Swum distances come from 3-D measured
  shot lengths so reach never changes unexpectedly when a closure adjusts
  horizontal coordinates by a few centimetres, while the map draws the route
  over the Closures Computed View.
- **No decompression, team gas sharing or CCR bailout:** Use dedicated
  decompression software (such as importing the **Profile** tab's **Export
  XML** into Subsurface) alongside your own dive planning.
