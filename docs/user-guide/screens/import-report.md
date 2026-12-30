---
title: Import report
description: "The report shown after an import from another format: what was imported, where the zero datum went, and anything that did not come in as it was."
order: 12
---

# Import report

Shown after an import from another format: what was imported, and anything that
did not come in as it was.

![Import report](../images/import-receipt.png)

1. **Close**
2. Lines, shots and loops imported, and how many lines are not connected
   to a [zero datum](../concepts/zero-datums-and-gps-fixes.md) when some are
   not.
3. Where the zero datum was set. When the import set several, one per
   GPS-tagged entrance, the report names the first and adds how many more.
   Below it, how many GPS fixes of an Ariane file were set on their stations.
4. Warnings. Here two lines had no shots left and were not imported.
5. **Continue to map**

## Details

- It only opens when there is something to read: a warning, a line left
  out or not connected, nothing imported, a unit conversion, or a zero datum
  set by the import. Otherwise a short
  notification appears instead.
- When the file held a line that could not be imported, or that was
  imported without its connection, zero datum or position, the report lists
  each one and why, above the warnings. These entries are never folded away.
  The rest of the file is imported: one line that cannot be imported does not
  stop the import unless no line can be. A line left unconnected can
  also be found later in the [Warnings panel](warnings-panel.md), in a project
  with a zero datum. The [MNemo import wizard](dmp-import.md) works
  differently: there, a line that cannot be imported stops that step, the
  step is undone, and the wizard says why.
- The first three warnings are shown. More fold behind **View details**.
- Everything listed has already happened. Closing the report changes nothing.
- An Ariane file exported by Stalagmight holds its GPS fixes too. A warning
  says how many were not restored, and why. The usual reason is
  **Place at the origin**: a fix would move the survey away from it.
- Problems in the survey data itself are in the
  [Warnings panel](warnings-panel.md).
