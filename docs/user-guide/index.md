---
title: Stalagmight user guide
description: "Core concepts behind Stalagmight: how underwater cave surveys are modelled, placed, adjusted, validated, shared through SpeleoDB and planned for gas reach."
---

# Stalagmight user guide

> [!NOTE]
> This documentation covers **Stalagmight 0.6.0**, a future version ahead of
> the current Stalagmight release.

Core concepts and rules behind Stalagmight's cave survey model, map views,
validation, loop closures, dive planning and SpeleoDB collaboration.

## Concepts

- [Lines, shots and stations](concepts/sections-shots-stations.md): how
  stations, shots, lines, sections, merged junctions and names work.
- [Zero datums and GPS fixes](concepts/zero-datums-and-gps-fixes.md):
  placement datums, GPS fixes, accuracy, entrance markers and far-fix warnings.
- [Errors and warnings](concepts/errors-and-warnings.md): hard errors vs
  tunable warnings, per-project thresholds and Survey Issues coloring.
- [SpeleoDB editing and offline copies](concepts/speleodb-editing-and-offline-copies.md):
  permissions, single-collaborator editing, downloaded local copies and
  multi-account protection.
- [Loop closures and adjustment](concepts/loop-closures-and-adjustment.md):
  Raw Data View vs Closures Computed View, misclosure and weighted
  least-squares adjustment.
- [Gas reach and reserves](concepts/gas-reach-and-reserves.md): how Plan mode
  models inbound gas cost, reserve strategies, stage drops and DPV range.
- [Inclination and north reference](concepts/inclination-and-north-reference.md):
  positive-down pitch, automatic import conversion and magnetic vs true north.
- [Workspace modes and read-only states](concepts/workspace-modes-and-read-only.md):
  Survey, Data, Plan and Export modes and every reason a project can be
  read-only.

Browse the full [Concepts index](concepts/index.md).

## Technical

- [The .stalx version 2 format](technical/stalx-v2.md): canonical line-oriented
  JSON layout, header framing, design decisions, and measured performance.

Browse the full [Technical index](technical/index.md).
