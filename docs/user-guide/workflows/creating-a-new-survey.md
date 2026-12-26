---
title: Creating a new survey
description: "Create a new survey project in Stalagmight: name it, add a line by hand or import one, place it on the map and check the warnings."
order: 1
---

# Creating a new survey

1. On the [start screen](../screens/start-screen.md), click **New project**.
2. In the [New Project dialog](../screens/new-project-dialog.md), enter a name
   and click **Create Project**.
3. In the [survey view](../screens/survey-view.md), add data:
   [import a file](importing-from-mnemo.md) (for example a `.dmp` from an
   MNemo), or click **+** next to **Sections** to enter it by hand.
4. Entering by hand: in the
   [New line dialog](../screens/create-section-dialog.md), name
   the line and set its surveyors, explorers, survey date and color.
5. Enter one row per shot and click **Create Line**. The first line goes to the
   middle of the map.
6. For every later line, say in **Starts at**
   [which station it joins](../screens/create-section-dialog.md#where-the-line-starts),
   or place it on the map.
7. Optional: [set a zero datum](setting-a-zero-datum.md) to put the survey at
   its real GPS position.
8. Check the **Warnings** tab and [fix what it finds](fixing-warnings.md).

The project file is written the first time the project is saved, usually by
auto-save shortly after you add data. See
[when the file is written](../screens/new-project-dialog.md#when-the-file-is-written).

Already have the survey in another program? Use **Open / Import** on the start
screen instead.

## Step details

### 1. New project

![Start screen](../images/start-screen.png)

Click **New project** (2) or **Start a new project instead** (5). A dialog asks
for the project details.

### 2. Project details

![New Project dialog](../images/new-project-dialog.png)

- **Project Name** (2) is required. **Location (optional)** (3) is optional.
- **Create Project** (6) opens the new project. No file is written until the
  first save.
- The **Save project file immediately** checkbox (4) in the picture is no
  longer in the dialog.

### 3. Add data

![Survey view](../images/survey-view.png)

- **Import** (2): read data from a file, for example a `.dmp` from an MNemo.
- **Add line** (12, and 13, which the picture still calls **Import data**): start an empty line and enter shots by hand. See
  [Lines, shots and stations](../concepts/sections-shots-stations.md).

### 4. Line details

![New line dialog](../images/create-section-dialog.png)

- **Line Name** (2) starts as the next free `Line N`, `Line 1` in a new
  project. Keep it or type your own: every line needs a name no other line
  has.
- **Surveyors** and **Explorers** (lists of names: type a name and press
  **Enter**) and **Survey date** are optional, and go on every shot you
  enter.
- **Color** (5) is how the line shows on the map.
- The picture shows an older layout with one **Surveyor** field (3) and a
  **Date** field (4). See the
  [dialog page](../screens/create-section-dialog.md) for the current fields.

### 5. Shots

![Shots table, scrolled down](../images/create-section-shots.png)

- Per shot: **Len** (9), **Az** (10), **Depth In** (11), **Depth Out** (12).
- **J/R** (13): leave blank for permanent line. Click it for `J` (jump) or `R`
  (reference). See
  [shot kinds](../concepts/sections-shots-stations.md).
- **Create Line** (16). The stations are named `0`, `1`, `2`, ... from the
  first; see [Names and Station IDs](../concepts/sections-shots-stations.md#names-and-station-ids).
- LRUD, and azimuth or inclination at both ends of a shot, are extra columns
  under the eye icon. See the
  [dialog page](../screens/create-section-dialog.md).

### 6. Later lines

**Starts at** in the dialog takes the station the line begins at: type its name,
its line or both. To pick the spot by eye instead, choose **Choose on the
map...**, then **Place on map...**:

![Placement mode](../images/placement-mode.png)

- The first station (1) follows the pointer. Click to drop the line.
- Hold `Ctrl` and drag (or drag with the middle mouse button) to pan, and
  scroll or use zoom (3) to get to the right spot. A plain drag does not pan
  here because pressing drops the line.
- Placement does not need to be accurate. The line can be moved later or
  anchored to a [zero datum](../concepts/sections-shots-stations.md).
- **Esc** (2) goes back to the dialog with what you entered.
