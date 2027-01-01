---
title: The .stalx version 2 format
description: "How Stalagmight's canonical, line-oriented JSON .stalx version 2 file format is structured, how the header works, key design decisions, and measured performance."
order: 1
since: 0.6.0
tags: [file-format, stalx, speleodb, json, persistence]
related:
  - ../concepts/sections-shots-stations.md
  - ../concepts/loop-closures-and-adjustment.md
  - ../concepts/speleodb-editing-and-offline-copies.md
  - ../concepts/workspace-modes-and-read-only.md
layout: file-walkthrough
walkthrough:
  filename: cenote-example.stalx
  exampleHeading: complete-example
  editsHeading: what-one-edit-changes
  perfHeading: measured-performance
  defaultNote: "Complete 53-line canonical v2 project. Scroll the guide; the file follows automatically."
  steps:
    two-zone-wire-framing:
      lines: "1-9,53"
      mobileLines: "1,9,53"
      note: "Header Zone (lines 1-9) precedes the Survey Body; line 53 (\"end\":true) closes the file."
    format-version-solver-requires:
      lines: "1"
      note: "Line 1: 28-byte magic prefix separating v2 JSON from legacy SQLite, plus solver and requires."
    conventions-and-generator:
      lines: "2,3"
      note: "Line 2 locks units and sign rules across every v2 file; line 3 records the writing program."
    summary-and-project:
      lines: "4,5"
      note: "Line 4 is a non-authoritative preview cache; line 5 holds copy UUID and nanosecond timestamps."
    settings-and-counters:
      lines: "6,7"
      note: "Line 6 holds validation thresholds; line 7 holds monotonic next-ID allocators."
    speleodb-vs-local:
      lines: "8,9"
      note: "Line 8 rides every SpeleoDB upload; line 9 stays strictly on this machine."
    the-example-cave-and-sections:
      lines: "10-12,26"
      note: "Lines 10-12 define cave Sections; line 26 assigns Main to Section 0 (Upstream)."
    stations-first-class-nodes-with-archived-merges:
      lines: "13-21"
      note: "Stations in ascending permanent ID order. Station 2 (A2) archives Side line's B0 (id 7)."
    lines-interleaved-headers-and-compact-shot-rows:
      lines: "25-34"
      note: "Flat lines array: each header object is followed directly by its compact positional shot rows."
    credits-project-wide-dictionary:
      lines: "22-24,26,29,30,32"
      mobileLines: "22-24,26,29"
      note: "Credit index 0 is shared by all three headers; shot 3 on line 29 clears it with credit:null."
    datums-and-placements-one-anchor-per-cave-piece:
      lines: "35-40"
      note: "Datum on A0 anchors Piece 1; placement on C0 places Piece 2 at (40.0, -12.5)."
    closures-explicit-cave-loops:
      lines: "41-43"
      note: "Closure 1 ties B1 (4) to A3 (3) softly and displays A3 at B1's slot without merging them."
    bookkeeping-below-the-survey:
      lines: "44-52"
      note: "Lines 44-52 hold dismissed warnings, duplicate-import hashes, and the undo/redo stack."
    key-design-decisions:
      lines: ""
      note: "Complete 53-line file: observations and user decisions only, with zero cached coordinates."
    what-one-edit-changes:
      lines: ""
      note: "Select any edit to highlight and auto-fold to the exact lines it changes."
    measured-performance:
      lines: ""
      note: "Release benchmarks from docs/performance.md (perf_bench_5k / perf_bench_20k)."
  edits:
    - label: "Display toggle / unchanged save"
      removed: 0
      added: 0
      lines: ""
      note: "0 removed, 0 added. View settings live in DisplayStore outside .stalx, and unchanged saves are byte-identical."
    - label: "Edit shot azimuth"
      removed: 1
      added: 1
      lines: "28"
      note: "1 removed, 1 added: one shot row replaced on line 28."
    - label: "Rename a station"
      removed: 1
      added: 1
      lines: "19"
      note: "1 removed, 1 added: station row replaced on line 19; shots reference it by ID."
    - label: "Move a placement"
      removed: 1
      added: 1
      lines: "39"
      note: "1 removed, 1 added: placement row replaced on line 39."
    - label: "Edit shot length"
      removed: 2
      added: 2
      lines: "4,28"
      note: "2 removed, 2 added: shot row (line 28) and total length in summary (line 4)."
    - label: "Rename the project"
      removed: 2
      added: 2
      lines: "4,5"
      note: "2 removed, 2 added: project.name (line 5) and summary.name (line 4)."
    - label: "Add a loop closure"
      removed: 2
      added: 3
      lines: "7,42"
      note: "2 removed, 3 added: counters.closure (line 7), trailing comma on prior closure, and the new closure row (line 42)."
    - label: "Append or insert a shot"
      removed: 3
      added: 5
      lines: "4,7,20,31"
      note: "3 removed, 5 added: summary (4), counters (7), trailing comma + new station row (20), and new shot row (31)."
---

# The `.stalx` version 2 format

Stalagmight 0.6.0 replaces its legacy SQLite container (versions 0 to 18) with
a single canonical, line-oriented UTF-8 JSON file while keeping the `.stalx`
extension. Moving off SQLite solves four everyday problems: it turns
[SpeleoDB](../concepts/speleodb-editing-and-offline-copies.md) Git commits from
opaque binary blobs into readable line-level diffs where a single edit touches
a handful of lines, removes `-wal`/`-shm`/`-journal` sidecar files that break
in synced folders, eliminates open file handles during editing, and lets
external scripts inspect a cave with any standard JSON parser.

Once converted to v2, it is also measurably faster: in release benchmarks on
5,000-shot and 20,000-shot surveys, v2 opens **1.8x faster** and saves **5.0x
faster** than pre-v2 SQLite (opening an unconverted legacy file takes ~2.2-2.5x
longer once while it migrates in memory).

## How the header works

### Two-zone wire framing

A v2 file is strictly partitioned into a **Header Zone** and a **Survey Body**.
Every header key must appear before the first body key (`sections`, `stations`,
`lines`, etc.), and the file must terminate with `"end":true`. This framing lets
project lists and sync probes inspect only the header - independent of shot
count whenever a usable `summary` and `project` are present (falling back to a
full decode only when header metadata is absent).

### `format`, `version`, `solver`, `requires`

Always written first with the 28-byte canonical prefix
`{"format":"stalx","version":` (followed immediately by `2,`, with no UTF-8
BOM). That separates v2 JSON from legacy 16-byte `SQLite format 3\0` files on
the first line and lets older builds refuse newer major versions before parsing.

`solver` (`1`) records which coordinate derivation formulas apply (informative
metadata; an unknown solver number is noted rather than blocking). `requires`
lists capabilities a reader must know: any unknown feature opens the file
[read-only](../concepts/workspace-modes-and-read-only.md) when the survey still
satisfies every invariant this build understands, and otherwise refuses to open
so the user is asked to update.

### `conventions` and `generator`

`conventions` fixes metres, degrees clockwise from north, `+down` depth and
[inclination](../concepts/inclination-and-north-reference.md), WGS84 GPS, and
`degC`. Any mismatch is refused so scripts never invert depths. `generator`
names the writing build and is informative only.

### `summary` and `project`

`summary` is a fast preview cache: non-authoritative counts, surveyed length,
and GPS bounds for Recent Projects cards. Full readers ignore it and recompute
from the survey.

`project` holds the copy UUID (`id`), display `name`, optional `location`, and
nanosecond UTC `created`/`modified` instants (matching companion `.plnx` dive
plans).

### `settings` and `counters`

`settings` stores [warning thresholds](../concepts/errors-and-warnings.md),
optional surface elevation, and default azimuth reference. `counters` tracks
monotonic next-ID allocators (`station`, `line`, `closure`, `section`) so IDs
are never reused even after deletion or undo.

### `speleodb` vs `local`

`speleodb` identifies the linked project and rides every upload. `local` holds
per-machine sync pointers (base revision, unpushed flag, edit time) and is
stripped automatically on upload and Save a Copy.

> [!NOTE]
> **Display preferences never touch `.stalx`.** View toggles (overlays, labels,
> color modes) live in local app data (`DisplayStore`), keyed by `project.id`.
> Toggling view settings never rewrites `.stalx` or creates survey diffs (though
> opening a SpeleoDB-linked file can still reconcile local sync metadata via a
> local-only rewrite that keeps survey bytes intact).

## How the survey body is structured

### The example cave and `sections`

The example file describes a small synthetic cave with two disconnected pieces:
`Main` and `Side` meet at junction `A2` and close a loop between `B1` and `A3`,
while `Unconnected` sits separately to the east.

![Schematic plan of cenote-example.stalx showing Main, Side, junction A2, closure B1 to A3, and Unconnected C0 to C1](../images/stalx-v2-example-cave.svg)

A **Line** is a physical survey run of shots. A **Section** (lines 10-12) is an
optional named, hex-colored folder that groups related lines together - here
`Main` belongs to Section `0` (`"Upstream"`).

### `stations`: first-class nodes with archived merges

Sorted by ascending permanent integer ID: `[id, name, optional extras]`. Merging
two [stations](../concepts/sections-shots-stations.md) into a junction keeps one
live ID and archives the other in `archived` with its original ID, comment, and
lines, so detaching a line later restores it intact.

### `lines`: interleaved headers and compact shot rows

A flat array where each line header object (`id`, `name`, `color`, `direction`,
`sigma_scale`, `start`, default `credit`) is followed directly by its shots as
positional arrays: `[uuid, to, length, az_in, az_out, depth_in, depth_out]` plus
optional LRUD walls and a trailing extras object.

- **No `from` station:** every line is a continuous chain starting at `start`,
  so each shot begins where the previous row ended.
- **Shot `uuid`:** permanent shot identity that survives line splits, reverses,
  and index shifts so warnings and undo history stay attached.
- **Measurements and weights:** `az_in` and `az_out` are both forward azimuths
  (averaged together); depths are metres `+down`; trailing unset LRUDs are
  omitted (`null` only holds a slot before a later set wall). `sigma_scale`
  weights line uncertainty in loop adjustment (`1.0` default).
- **Optional `kind`:** omitted for normal legs; `"jump"` marks a swum shortcut;
  `"reference"` marks a non-swimmable survey tie excluded from total length.

### `credits`: project-wide dictionary

Distinct surveyor/explorer/date objects are listed once in `credits` and
referenced by zero-based index. Each line header stores its most common credit
as the default; shots emit `credit` only when they differ (or `null` to clear
it, as on line 29).

### `datums` and `placements`: one anchor per cave piece

The first WGS84 entry in [datums](../concepts/zero-datums-and-gps-fixes.md)
whose station sits on a line establishes the project's local east/north frame.
Each connected piece of the cave then has exactly one anchor: its own first
datum in `datums` (any later datums act as GPS fixes), or a local `(x, y)`
coordinate in `placements` when that piece has no GPS tie yet.

### `closures`: explicit cave loops

Stations and shots always form an acyclic forest. Every physical loop lives in
[closures](../concepts/loop-closures-and-adjustment.md) with endpoints `a` and
`b`, a `strategy` (`"batch"` soft least-squares, `"move"` rigid snap, or
`"tie"`), and an optional `archived` end.

Unlike a station's `archived` list (which stores a merged station for lossless
detach), `"archived":"a"` on a closure simply displays end `a` using end `b`'s
name and ID on the map while keeping both stations separate in the graph.

## Warnings, imports and history

### Bookkeeping below the survey

- **`ignored_warnings` (lines 44-46):** validation warnings the surveyor
  dismissed, pinned by shot `uuid` and code. Kept as long as the shot is live or
  restorable by Undo.
- **`imports` (lines 47-49):** sorted hashes of previously imported files and
  lines so Stalagmight can warn before importing the same dive twice.
- **`history` (lines 50-52):** undo and redo stacks, one entry per line. Uploads
  to SpeleoDB drop `redo` and ship `undo` only when `speleodb.undo_mode` is
  `"full"`.

## Key design decisions

- **Canonical JSON over SQLite:** SQLite rewrites binary B-tree pages on small
  edits and leaves `-wal`/`-shm`/`-journal` sidecars that corrupt across cloud
  sync folders. Canonical JSON is diffable in Git, swaps atomically in one
  write, and compresses tightly over HTTP gzip.
- **Observations only, derived geometry (Solver v1):** Station coordinates,
  depths, and loop misclosures are never stored. Every reader derives them
  identically: start at each piece's anchor (GPS datum projected to local
  east/north metres, or placement `(x, y)`), walk outward along each line
  summing horizontal shot vectors (from slope length, depth change, and average
  azimuth plus declination), and average depth readings at shared stations.
- **Positional shot rows and shared credit dictionary:** Shots make up ~90% of a
  survey file. Positional arrays eliminate thousands of repeated key names, and
  hoisting credits to a top-level dictionary keeps rows concise without losing
  readability.
- **Acyclic station forest and archived merges:** Separating open-traverse
  chains from explicit loop closures keeps raw data and least-squares
  adjustment cleanly independent, while archived merges guarantee lossless
  detach.
- **Fail-closed forward compatibility and the 0.5.7 bridge:** Unknown keys
  inside survey records open read-only with safe defaults (unknown shot kinds
  default to non-swimmable `"reference"`). Unknown `requires` names also open
  read-only when all understood invariants still hold, and refuse to open
  otherwise. Stalagmight 0.5.7 sniffs v2 files and asks users to update rather
  than offering Repair.

## What one edit changes

Measured lines removed and added by a single canonical encoder edit on a
synthetic 5,000-shot survey (Stalagmight's diff tests cap each survey edit at
8 changed lines; on the documentation website, select a row to highlight the
matching lines in the example file).

| Edit | Removed | Added |
|---|---:|---:|
| Display toggle / unchanged save | 0 | 0 |
| Edit shot azimuth | 1 | 1 |
| Rename a station | 1 | 1 |
| Move a placement | 1 | 1 |
| Edit shot length | 2 | 2 |
| Rename the project | 2 | 2 |
| Add a loop closure | 2 | 3 |
| Append or insert a shot | 3 | 5 |

In the app, ordinary undoable survey edits also update `project.modified` and
append to `history` (renaming a project from its Recent Projects card is a
local-only header rewrite that preserves history).

## Measured performance

Release benchmarks from [docs/performance.md](../../performance.md) compare v2
JSON against pre-v2 `release/0.6.0` SQLite on 5,000- and 20,000-shot surveys.
Lower is better.

| Operation | Survey size | Pre-v2 SQLite (ms) | .stalx v2 JSON (ms) | Speedup |
|---|---|---:|---:|---:|
| Open | 5,000 shots | 17.5 | 9.8 | 1.8x |
| Open | 20,000 shots | 80.1 | 45.1 | 1.8x |
| Save | 5,000 shots | 29.2 | 5.8 | 5.0x |
| Save | 20,000 shots | 125 | 25.2 | 5.0x |

Measured on release builds (`perf_bench_5k` / `perf_bench_20k`) on a 16-core
host under background load; ratios matter more than raw milliseconds. Opening an
unconverted legacy SQLite file is a one-time slower step (38.6 ms on 5,000
shots / 197 ms on 20,000 shots, about 2.2-2.5x slower) because it migrates in
memory. Legacy projects stay read-only until you accept **Upgrade**
(SpeleoDB-linked legacy projects also wait until the server advertises v2
support), which writes a self-contained pre-v2 backup to the app's backups
folder before saving version 2.

> [!TIP]
> **Building a reader or writer?** For exact validation invariants, decode
> limits, Solver v1 ellipsoid math, and a zero-dependency Python reference
> reader, see the normative specification in
> [docs/file-format.md](../../file-format.md).

## Complete example

This 53-line synthetic project is copied from the normative example in
[docs/file-format.md](../../file-format.md#13-a-complete-example), which is
pinned byte-for-byte by Stalagmight's encoder tests.

```json
{"format":"stalx","version":2,"solver":1,"requires":[],
"conventions":{"length":"m","angles":"deg","azimuth":"cw-from-north","inclination":"+down","depth":"+down","local":"enu-m","gps":"wgs84-deg","temperature":"degC"},
"generator":"Stalagmight 0.6.0",
"summary":{"name":"Cenote Example","lines":3,"stations":7,"shots":5,"length":33.75,"center":[-87.25,20.5],"bounds":[-87.25,20.5,-87.25,20.5],"speleodb":"0f6c1d2e-3b4a-4c5d-8e9f-a0b1c2d3e4f5"},
"project":{"id":"d7f0a3b2-e630-4026-896d-55b3566f7332","name":"Cenote Example","location":"Synthetic, nowhere","created":"2025-11-20T12:00:00.123456789Z","modified":"2025-11-20T13:00:00.000000000Z"},
"settings":{"validation":{"warn_shot_length_min":0.3,"warn_shot_length_max":50.0,"warn_depth_change_per_shot_max":10.0,"warn_azimuth_deviation_max":30.0,"azimuth_diff_threshold":20.0,"pitch_diff_threshold":10.0,"inclination_depth_diff_threshold":15.0}},
"counters":{"station":8,"line":3,"closure":2,"section":1},
"speleodb":{"endpoint":"https://speleodb.example","project":"0f6c1d2e-3b4a-4c5d-8e9f-a0b1c2d3e4f5","name":"Cenote Example","undo_mode":"full"},
"local":{"speleodb":{"base":"3a7bd3e2360a3d29eea436fcfb7e44c735d117c4","unpushed":true,"last_edit":"2025-11-20T13:00:00.000000000Z"}},
"sections":[
{"id":0,"name":"Upstream","color":"#4ecdc4"}
],
"stations":[
[0,"A0"],
[1,"A1"],
[2,"A2",{"comment":"tie-off on a rock","archived":[{"id":7,"name":"B0","comment":"Side's tie-off","lines":[1]}]}],
[3,"A3"],
[4,"B1"],
[5,"C0"],
[6,"C1"]
],
"credits":[
{"surveyors":[{"name":"A. Diver"}],"date":"2026-03-14"}
],
"lines":[
{"id":0,"name":"Main","color":"#ff6b6b","direction":"in","sigma_scale":1.0,"section":0,"credit":0,"start":0},
["5f0c2a1e-0000-4000-8000-000000000001",1,12.5,90.0,90.0,3.0,4.5,1.5,2.0,null,0.5],
["5f0c2a1e-0000-4000-8000-000000000002",2,8.25,92.5,92.5,4.5,6.0],
["5f0c2a1e-0000-4000-8000-000000000003",3,4.0,180.0,180.0,6.0,-0.0,{"kind":"jump","comment":"restriction, \"silt\"","credit":null}],
{"id":1,"name":"Side","color":"#95e1d3","direction":"out","sigma_scale":1.0,"azimuth":{"north":"magnetic","correction":-1.5,"source":"igrf","epoch":2026},"credit":0,"start":2},
["5f0c2a1e-0000-4000-8000-000000000004",4,6.0,0.0,0.0,6.0,7.0,{"pitch_in":-10.0,"temperature":24.5}],
{"id":2,"name":"Unconnected","color":"#abc","direction":"in","sigma_scale":1.0,"credit":0,"start":5},
["5f0c2a1e-0000-4000-8000-000000000005",6,3.0,45.0,45.0,2.0,2.0]
],
"datums":[
{"station":0,"via":0,"lat":20.5,"lon":-87.25,"depth":0.0,"accuracy":3.0,"entrance":true,"correction":[0.25,-0.125]}
],
"placements":[
{"station":5,"x":40.0,"y":-12.5}
],
"closures":[
{"id":1,"a":4,"a_via":1,"b":3,"strategy":"batch","archived":"a"}
],
"ignored_warnings":[
{"shot":"5f0c2a1e-0000-4000-8000-000000000003","code":"SHORT_SHOT","at":"2025-11-20T12:50:00.000000000Z","comment":"checked on the dive"}
],
"imports":{"files":[
"9f86d081884c7d65"
]},
"history":{"undo":[
{"t":"2025-11-20T12:59:00.000000000Z","k":"update_shot","label":"Edit shot A2-A3","ops":[]}
]},
"end":true}
```
