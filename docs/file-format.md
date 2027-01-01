# The `.stalx` file format, version 2

This is the public specification of the Stalagmight project file, version 2:
canonical, line-oriented JSON. It is written for anyone who reads or writes
these files outside Stalagmight (SpeleoDB's Python reader, scripts, other
survey software). Stalagmight's own reader and writer live in
`src-tauri/crates/persistence/src/persistence/stalx_v2/`; the design is
[plan section 6](plans/2026-11-20_station-graph-model.md) and the model behind
it is [the survey model guide](survey-model.md).

Files written before version 2 are SQLite databases with the same `.stalx`
extension ("legacy"). Section 1 tells the two apart.

Contents:

1. [Recognising a file](#1-recognising-a-file)
2. [Encoding rules](#2-encoding-rules)
3. [Versioning](#3-versioning)
4. [Members](#4-members)
5. [Member reference](#5-member-reference)
6. [What makes a survey valid](#6-what-makes-a-survey-valid)
7. [Unknown content](#7-unknown-content)
8. [Canonical form](#8-canonical-form)
9. [Deriving positions](#9-deriving-positions)
10. [Reading a file in Python](#10-reading-a-file-in-python)
11. [Limits](#11-limits)
12. [How Stalagmight saves](#12-how-stalagmight-saves)
13. [A complete example](#13-a-complete-example)

## At a glance

- One UTF-8 JSON object, no byte order mark. It starts with
  `{"format":"stalx","version":2,` and its last member is `"end":true`.
- One record per physical line: each station, each line header, each shot,
  each datum, credit, closure and history entry. SpeleoDB keeps a linear Git
  history. A single-shot measurement edit changes a bounded handful of lines,
  plus `project.modified` and `history` in the app.
- The file stores observations and user decisions only. Station positions,
  closure misclosures, loop alignment and every other derived value are
  recomputed by the reader (section 9).
- Stations are entities with stable integer ids. A line (survey run) is a
  chain of stations: its `start`, then the `to` of each shot. A station on two
  or more lines is a junction (what older versions called a merge). A
  junction shows one station on every line; the stations merged into it are
  archived inside it, not deleted (5.8), and a loop closure may show one end
  as the other (5.12).
- Floats are written in their shortest exact form, `-0.0` included; NaN and
  infinity are never written. Times are RFC 3339 UTC with nanoseconds.
- `requires` names the features a reader must understand; `conventions` fixes
  units and sign conventions.

## 1. Recognising a file

Look at the first bytes:

| First bytes | Format |
|---|---|
| `SQLite format 3` followed by a zero byte | legacy SQLite `.stalx` (versions 0 to 18) |
| `{"format":"stalx","version":` | version 2 or later |
| anything else | not a Stalagmight project |

Stalagmight writes the version 2 prefix exactly as shown. A reader should also
accept insignificant JSON whitespace between those tokens (a pretty-printed
file), but the tokens themselves are spelled literally: no escapes in
`"format"`, `"stalx"` and `"version"`. A file that starts with a UTF-8 byte
order mark (`EF BB BF`) is refused.

The `version` integer follows the prefix, so a reader can refuse a newer major
version before parsing the rest (section 3).

## 2. Encoding rules

**JSON.** The file is one JSON object (RFC 8259) in UTF-8. A key twice in one
object this specification defines is an error. Every array and object has a
fixed meaning given below; positions in arrays are significant.

**Floating-point numbers** (measurements, coordinates, thresholds) are IEEE
754 doubles.

- Only finite values: `NaN`, `Infinity` and out-of-range literals such as
  `1e400` make the file invalid.
- A reader parses every float field as a double, whatever its spelling: `1`,
  `1.0`, `1e0` and `10e-1` are the same value. `-0.0` is a distinct value and
  must survive a read and write unchanged.
- Stalagmight writes the shortest spelling that reads back to the same 64
  bits (the "ryu" algorithm): `12.5`, `1.0`, `-0.0`, `0.30000000000000004`,
  `1e16`, `1.5e-7`, `5e-324`. Whole numbers carry `.0`, so a float is never
  mistaken for an integer and the sign of zero survives readers that parse
  `-0` as the integer 0.

**Integers** (ids, counters, counts, the marker index, the IGRF epoch) are
written in decimal without a fraction or exponent and are at most
`9007199254740991` (2^53 - 1), so every JSON reader holds them exactly.
Station ids (including archived ids), Section ids and line ids (`LineId`)
are non-negative and below 2^31. Closure ids are non-negative and below
2^53 - 1. See section 11 for Stalagmight's session limits.

**Strings** are any Unicode text. Stalagmight escapes only what JSON requires:
`"` as `\"`, `\` as `\\`, and the control characters U+0000 to U+001F (`\b`,
`\f`, `\n`, `\r`, `\t` in short form, the others as `\u00xx` in lower-case
hex). Everything else, including non-ASCII text, is written as UTF-8.
Readers accept any valid JSON escape.

**Times** are RFC 3339 strings, written in UTC with nine fractional digits and
`Z`: `"2025-11-20T12:00:00.123456789Z"`. A reader accepts any RFC 3339 offset.
Times are clamped into the years 0001 to 9999 and never hold a leap second, so
common date libraries parse them. Python's `datetime.fromisoformat` does from
Python 3.11 on (3.10 refuses the `Z`), but keeps only six fractional digits:
a script that writes a time back must keep the original string. The
nanoseconds matter: a dive plan (`.plnx`) is matched to its project by the
exact creation instant.

**Dates** (survey credit dates) are `"YYYY-MM-DD"` strings, clamped like
times into 0001-01-01 to 9999-12-31.

**Absent versus empty.** Writers omit unset optional members and empty
lists, except for `requires` on the first line. An empty string is a
value. For example, `"comment":""` differs from an absent comment.

## 3. Versioning

| Member | Meaning | A reader... |
|---|---|---|
| `version` | The major format version: `2`. | refuses a higher value (made with a newer Stalagmight) and any value below 2. |
| `solver` | Integer from 0 through 2^53 - 1 identifying the position formulas (section 9). Currently `1`. | derives positions with its own formulas; a different value alone is informative (below). |
| `requires` | Names of features a reader must understand to use the file correctly. Sorted, no duplicates; each name is at most 256 bytes (longer names are refused as invalid). | that meets a name it does not know must not modify the file's survey; Stalagmight opens it read-only (unless a name exceeds 256 bytes, which is refused). |
| `conventions` | Units and sign conventions, fixed for version 2 (below). | refuses any other value, a missing key or an extra key. |
| `generator` | Who wrote the survey, e.g. `"Stalagmight 0.6.0"`. | may show it; nothing depends on it. |

Kept stations are part of **base version 2**. A junction shows the kept
station on every line (`archived`, 5.8), a closure can show one end as the
other (`closures[].archived`, 5.12), and the native-slot naming rule applies
(section 6, rule 8). `requires` defaults to `[]`. Stalagmight writes
`"requires":[]` and accepts `"archived-stations"` as a legacy compatibility
token. It enables no additional rules and is removed on decode. Only
legacy station `aliases` can trigger the earlier-v2 upgrade (section 12).

A writer adds a feature name for a new meaning, an id reference or a relaxed
survey rule that an older reader would misinterpret. It bumps `version` for
changes that older readers cannot open at all. A reader encountering an
unknown feature may display a survey it can interpret, but must leave it
read-only. If the survey breaks a model invariant the feature could relax,
Stalagmight refuses it as `NewerFeatures` without offering repair.

Unknown features never relax top-level framing. An oversized `solver`,
a feature name over 256 UTF-8 bytes, a known header member after the
body begins or any member after `"end":true` is invalid even with an
unknown feature. These errors never become `NewerFeatures`.

**The solver rule.** Positions, depths, closure figures and the other derived
values are not stored (section 9), so `solver` is the only trace of the
formulas the author saw them with. A writer bumps it whenever it changes a
formula. A different value is surfaced to the user only when it changes what
the user sees, and only the writer can know that: a writer whose formulas
would make a reader with an older `solver` show the file's survey differently
(another position, depth or closure figure) must also add a `requires`
feature, so that reader opens the file read-only with its "made with a newer
Stalagmight" banner (Stalagmight does). A bump without a feature tells a
reader that nothing it shows changes (a faster or more exact solve, a fix of
a case the file does not have); the reader opens the file normally and may
log the difference. On save a reader writes its own `solver`: the value names
the formulas that derived what the user saw last. Solver 1 is the first; a
later Stalagmight that reads a file of an older solver applies the same rule
from its side, knowing both formulas.

**Conventions** (the object is always exactly this):

| Key | Value | Meaning |
|---|---|---|
| `length` | `"m"` | Lengths, depths, LRUD, coordinates in metres. |
| `angles` | `"deg"` | Angles in degrees. |
| `azimuth` | `"cw-from-north"` | Azimuths clockwise from north, as measured (see `azimuth` references). |
| `inclination` | `"+down"` | Pitch (inclination) is positive downwards. |
| `depth` | `"+down"` | Depth is positive downwards, metres below the surface. |
| `local` | `"enu-m"` | Local coordinates are east / north metres on a tangent plane. |
| `gps` | `"wgs84-deg"` | Latitude and longitude in decimal degrees on WGS84. |
| `temperature` | `"degC"` | Water temperature in degrees Celsius. |

## 4. Members

The top-level members, in the order Stalagmight writes them. "Tier" is how a
reader treats keys it does not know inside the member (section 7).

| Member | Required | Tier | Content |
|---|---|---|---|
| `format` | yes | - | Always `"stalx"`. First member. |
| `version` | yes | - | Major version, `2`. Second member. |
| `solver` | yes | - | Solver version, `1`. |
| `requires` | no (`[]`) | - | Required feature names. |
| `conventions` | yes | refused | The fixed conventions object. |
| `generator` | no | - | The writing program. |
| `summary` | no | 2 | A cache for project lists (5.1). Never authoritative. |
| `project` | yes | 2 | Copy id, name, location, creation and modification times (5.2). |
| `settings` | no | 2 | Validation thresholds, surface elevation, default azimuth reference (5.3). |
| `counters` | no | 1 | Id allocators (5.4). |
| `speleodb` | no | 2 | The SpeleoDB link identity (5.5). |
| `local` | no | 3 | Per-machine sync state (5.6). New files omit `local.display`. |
| (unknown header members) | - | 2 | Seen before the first body member. Written after `local` in encounter order. |
| `sections` | no | 1 | Cave Sections, one per line (5.7). |
| `stations` | no | 1 | Stations, one per line, ascending id (5.8). |
| `credits` | no | 1 | Dictionary of shot credits in first-appearance order (5.9). |
| `lines` | no | 1 | Line headers, each followed by its shot rows (5.9). |
| `datums` | no | 1 | Zero datums (GPS ties), list order significant (5.10). |
| `placements` | no | 1 | Anchors of pieces without a datum (5.11). |
| `closures` | no | 1 | Loop closures (5.12). |
| `ignored_warnings` | no | 1 | Validation warnings the user dismissed (5.13). |
| `imports` | no | 1 | Hashes of imported files and lines (5.14). |
| (unknown body members) | - | 2 | Seen after the body begins. Written after `imports` in encounter order. |
| `history` | no | 3 | Undo and redo history (5.15). |
| `end` | yes | - | Always `true`. Last member. |

`format` and `version` must come first and second. All known header
members through `local` must precede the first known body member (any of
`sections` through `imports`, `history` or `end`). This lets a project
listing or link check stop reading at the first body member. Unknown
top-level members do not start the body. Readers accept other orderings
within each part, subject to the prefix and one final check. **`"end":true`
must be the last top-level member.** A missing or false `end` or any member
after it, including an unknown one, is an error.

## 5. Member reference

Key tables list keys in the order Stalagmight writes them. "opt" marks keys
left out when unset.

### 5.1 `summary`

A cache so a project list can show a file without parsing the survey. The
writer always recomputes it; a reader that has parsed the survey must ignore
it. A `summary` that is not an object holds nothing: Stalagmight ignores it,
leaves it out of a local-only rewrite or a rename (section 12), and writes a
new one on the next save.

| Key | Type | Meaning |
|---|---|---|
| `name` | string | The project name (as `project.name`). |
| `lines` | integer | Number of lines. |
| `stations` | integer | Number of stations (a junction counts once). |
| `shots` | integer | Number of shots. |
| `length` | float, opt | Surveyed length in metres: the sum of shot lengths, Reference shots excluded. Left out if the sum is not finite. |
| `center` | `[lon, lat]`, opt | The first datum's position. |
| `bounds` | `[west, south, east, north]`, opt | Box around every datum; `east < west` when it crosses the antimeridian. |
| `speleodb` | string, opt | The linked SpeleoDB project id. |

### 5.2 `project`

| Key | Type | Meaning |
|---|---|---|
| `id` | string, opt | Identifies this project copy. Stalagmight generates a canonical hyphenated UUID. |
| `name` | string | Project name. |
| `location` | string, opt | Free-text location. |
| `created` | time | Exact creation instant used to match `.plnx` dive plans. |
| `modified` | time | Last edit. A save without an edit does not change it. |

Creation, Save As to a different file and Save a Copy each mint a fresh
UUIDv4. Migrating a legacy SQLite project derives a deterministic UUIDv5
from its creation time and name. A v2 file can omit `id`. An ordinary save
preserves an existing id or assigns a UUIDv4 if it is missing.

### 5.3 `settings`

| Key | Type | Meaning |
|---|---|---|
| `validation` | object | Warning thresholds, all floats: `warn_shot_length_min`, `warn_shot_length_max`, `warn_depth_change_per_shot_max`, `warn_azimuth_deviation_max`, `azimuth_diff_threshold`, `pitch_diff_threshold`, `inclination_depth_diff_threshold`. Always written in full; a missing one reads as Stalagmight's default. |
| `surface_elevation` | float, opt | Entrance elevation, metres above sea level (+up). |
| `azimuth` | azimuth reference, opt | The reference of every line that declares none. |

An **azimuth reference** says how a line's stored azimuths relate to true
north. Stored azimuths are always as measured; geometry adds `correction`.

| Key | Type | Meaning |
|---|---|---|
| `north` | `"magnetic"`, `"true"` or `"grid"` | What the readings are measured against. Descriptive. Read as `"magnetic"` when absent. |
| `correction` | float | Degrees to add to a stored azimuth to get a true bearing (declination, plus grid convergence for grid). Read as 0.0 when absent. |
| `source` | `"unknown"`, `"file"`, `"manual"` or `"igrf"` | Where the correction came from. Read as `"unknown"` when absent. |
| `epoch` | integer, only with `"igrf"` | The model year of an IGRF-derived declination. |

A line or project without a reference uses `{"north":"magnetic","correction":0.0,"source":"unknown"}`.

### 5.4 `counters`

The next id each allocator hands out. Ids are never reused, so a counter is
above every id of its kind ever issued, deleted and archived ones included.

| Key | Type | Meaning |
|---|---|---|
| `station` | integer | Next station id. |
| `line` | integer | Monotonic next line id, including after deletion or undo. |
| `closure` | integer | Next loop closure id, at least 1. |
| `section` | integer | Next Section id. |

Stalagmight writes all four counters. On decode, a missing counter defaults
to the maximum id of its kind plus one (including archived station ids), or
to 0 for an empty set, except that `closure` starts at 1. In Stalagmight,
`counters.line = 42949` means the line id space is exhausted, even if
deletion or undo has reduced the number of live lines.

### 5.5 `speleodb`

Present when the project is a SpeleoDB-managed copy. It rides every upload.

| Key | Type | Meaning |
|---|---|---|
| `endpoint` | string | The SpeleoDB server. |
| `project` | string | The SpeleoDB project id. |
| `name` | string | The SpeleoDB project name when it was linked. |
| `undo_mode` | `"full"` or `"disabled"`, opt | Whether undo history can accompany an upload. |

Matching is exact and case-sensitive. Only `"full"` enables history uploads.
An unknown string acts as `"disabled"` and never uploads history. Saves
and local-only rewrites preserve the string token verbatim, including case
and spaces. A non-string value makes the header unreadable and a full
decode rejects the file. An absent key lets the app supply its default
(section 12).

### 5.6 `local`

Per-machine sync state. Uploads and detached copies (`Mode::DetachedCopy`)
omit the entire `local` member. On a normal save, Stalagmight omits it when
empty. Readers drop unreadable known values and preserve unknown keys of
`local` and `local.speleodb` after the known keys.

Display settings live in `<data_local_dir>/display-settings/<key>.json` on
each machine. Stalagmight looks up `project.id` first, then the canonical
file path. Only if neither yields preferences does it use legacy
`local.display` as a one-time seed, accepting strings and booleans and
ignoring malformed settings. Stalagmight ignores unknown display keys
and checks recognized settings in file order against a 1 MiB budget.
It skips any key and value that exceed the remaining budget. A read-only
open keeps this fallback in memory. Local-only rewrites copy the raw object
on read-only files and while migration is pending. A survey save retains
the fallback if the store write fails.
When a project gains an id, Stalagmight
moves its path-based preferences to that id. Save As gives the new file an
independent copy of the current preferences.

| Key | Type | Meaning |
|---|---|---|
| `speleodb` | object, opt | Sync state: `base` (string, the server revision this copy is based on), `base_survey` (string, `sha256:` and 64 hex digits: the digest of that revision's survey, [section 12](#12-how-stalagmight-saves)), `base_survey_edit` (time: the `last_edit` the digest's writer vouched for), `unpushed` (`true` when there are edits not yet uploaded), `last_edit` and `last_verify` (times), `unwound_from` (string, the revision an Unwind started from), `inherited_through` (time: undo entries at or before it came with a downloaded revision). Every key optional. |

### 5.7 `sections`

Cave Sections (#327): named, coloured groupings of lines. One object per
physical line, in panel order.

| Key | Type | Meaning |
|---|---|---|
| `id` | integer | Section id. |
| `name` | string | Unique within the project. |
| `color` | string | Validated as `#rgb` or `#rrggbb` with ASCII hex digits, either case. |

### 5.8 `stations`

One row per station, in ascending id order:

```json
[2,"A2",{"comment":"tie-off on a rock","archived":[{"id":7,"name":"B0","comment":"Side's tie-off","lines":[1]}]}]
```

| Position | Type | Meaning |
|---|---|---|
| 0 | integer | Station id: the "Station ID" users see. Unique, never reused. |
| 1 | string | Station name. |
| 2 | object, opt | Extras, written only when one is set. |

Extras in canonical order are `comment` (string), `external` (string, an
importer identity such as a Compass or Walls station name or an Ariane
station ID) and `archived` (array, below). `external` is an attribute only.

**Archived stations.** When two stations merge into a junction, the user
keeps one of them. The other retains its identity in the kept station's
`archived` array. Each entry is an object.

| Key | Type | Meaning |
|---|---|---|
| `id` | integer | Its Station ID: never a live station's id, and unique across live and archived ids. |
| `name` | string | Its name. |
| `comment` | string, opt | Its comment. |
| `external` | string, opt | Its importer identity, as above. |
| `into` | integer, opt | The id of another archived station of this station that it was archived under: that one was a junction holding it as its own archived station when a later merge archived the junction whole. Left out when it was archived under this station's own identity. Never its own id, never an entry with no `lines`, and following `into` never comes back to an entry. |
| `lines` | array of integers, opt | Its **own lines**: the lines whose station it was here, each passing through this station, each named by at most one archived station of it. Left out when empty: the entry is then history, kept only so its id is never reused, owns no other entry, and nothing brings it back. |

The junction shows its own name, Station ID and comment on every line through
it, its archived stations' own lines included (Stalagmight marks those slots
with the colour of the line the kept station belongs to). An archived station
is shown nowhere, and its name does not count toward a line's name rule
(section 6, rule 8): the user may reuse it. Stalagmight brings an archived
station back, with its id, name and comment, when its line is detached from
the junction ("Detach Line from Station"), or when a delete leaves the
junction only on lines one archived station names. A line through a station
that none of its archived stations names is a **native line** of the station;
a station always has one (rule 11).

The `into` links make the archived stations of a station a forest under the
station's own identity. The list is oldest first. Each `into` owner must
appear **after** the entry that references it. An entry and its descendants
form one former junction. Detaching any of their lines brings back the entry
at the top (the one without `into`), on every line its entries name, with the
entries under it still archived in it (their `into` left out where it named
the top). Example: X, a junction of its own line and of line 5 (where R was
archived in it), merged into Y, which is kept:

```json
[12,"Y1",{"archived":[{"id":8,"name":"R0","into":4,"lines":[5]},{"id":4,"name":"X1","lines":[3]}]}]
```

Detaching line 3 or line 5 from station 12 gives back station 4 (`X1`) on both
lines, with `{"id":8,"name":"R0","lines":[5]}` archived in it.

### 5.9 `credits` and `lines`

`credits` is an optional dictionary stored as an array of credit objects,
one per physical line. Walk lines in display order and shots in chain
order. Assign each distinct non-null credit a zero-based integer index at
its first appearance, before choosing line defaults. Equal credits share
an index across lines. Omit the dictionary if no shot has a credit.

Canonical writers use these indices for `credit` in line headers and shot
extras. Readers also accept inline credit objects. An index must be an
integer in `[0, len(credits))`, even if the dictionary comes later in the
file. Only an explicit `null` on a shot cancels an inherited credit.

`lines` is a flat array. Each **line header** (an object) is followed by that
line's **shot rows** (arrays), then the next header. In this example both
lines share one credit.

```json
{"credits":[
{"surveyors":[{"name":"A. Diver"}],"date":"2026-03-14"}
],
"lines":[
{"id":0,"name":"Main","color":"#ff6b6b","direction":"in","sigma_scale":1.0,"credit":0,"start":0},
["5f0c2a1e-0000-4000-8000-000000000001",1,12.5,90.0,90.0,3.0,4.5],
["5f0c2a1e-0000-4000-8000-000000000002",2,8.25,92.5,92.5,4.5,6.0],
{"id":1,"name":"Side","color":"#95e1d3","direction":"out","sigma_scale":1.0,"credit":0,"start":2},
["5f0c2a1e-0000-4000-8000-000000000004",4,6.0,0.0,0.0,6.0,7.0]
]}
```

Lines are in display order (list order is significant). A row before the
first header is an error.

**Line header:**

| Key | Type | Meaning |
|---|---|---|
| `id` | integer | Line id, unique. |
| `name` | string, opt | Display name. |
| `color` | string | Display colour. |
| `direction` | `"in"` or `"out"` | Surveyed going into the cave or coming out. Read as `"in"` when absent. |
| `sigma_scale` | float | Positive multiplier for measurement standard deviations. Defaults to `1.0`. |
| `section` | integer, opt | The Section the line belongs to. |
| `azimuth` | azimuth reference, opt | Overrides `settings.azimuth` for this line. |
| `surveyor` | string, opt | Legacy free-text surveyor (older files; a fallback for lines without shot credits). |
| `date` | date, opt | Legacy survey date, likewise. |
| `credit` | index or credit object, opt | The credit of every shot of the line whose row does not say otherwise. |
| `start` | integer | Station id of station 0 of the chain. |
| `hand` | array, opt | Legacy hand moves: `[[station, dx, dy, dz], ...]`, ascending station id, metres added to that station's position on this line only. Only converted old files have them. |

Least-squares adjustment multiplies the base length and azimuth sigmas
by `sigma_scale`. Normally weight varies as `1 / sigma_scale^2`, so `2.0`
gives 1/4 weight and `0.5` gives 4x weight. For short shots near a grid
axis, the lateral standard deviation can reach the floor
`sigma_len * sigma_az` (azimuth in radians). While the floor controls an
axis, its variance scales as `sigma_scale^4` and its weight as
`1 / sigma_scale^4`. Zero and negative scales are invalid.

**Shot row:** a shot is an edge from the previous station of the chain (the
line's `start` for the first row) to `to`.

| Position | Type | Meaning |
|---|---|---|
| 0 | string | Shot uuid: the shot's persistent identity, unique in the project, 1 to 128 characters. Usually a UUID; imported ids are kept verbatim. |
| 1 | integer | `to`: the station id the shot ends at. |
| 2 | float | Slope length (m). |
| 3 | float | Azimuth in (deg). |
| 4 | float | Azimuth out (deg). Both are forward readings; geometry uses their circular mean. |
| 5 | float | Depth at the start (m, +down). |
| 6 | float | Depth at the end (m, +down). |
| 7 to 10 | float or `null`, opt | Left, right, up, down passage dimensions (m). Trailing unset ones are left out; an unset one before a set one is `null`. |
| last | object, opt | Extras, written only when one is set. Recognised by its type: it is the only object in the row. |

Row extras keys:

| Key | Type | Meaning |
|---|---|---|
| `kind` | `"jump"` or `"reference"`, opt | Absent: a normal surveyed leg. `"jump"`: a swum shortcut between lines. `"reference"`: a survey tie, not swimmable, not counted in lengths. |
| `pitch_in`, `pitch_out` | float, opt | Recorded inclinations (+down). |
| `temperature` | float, opt | Water temperature (degC). |
| `marker` | integer, opt | Marker index from the dive computer. |
| `comment` | string, opt | Shot comment. |
| `credit` | index, credit object or `null`, opt | This shot's credit when it differs from the header's; `null` means the shot has none. |

**Credit inheritance:** a shot's credit is its row's `credit` when the key is
present (`null` meaning none), else the line header's `credit`, else none.

**Credit object:** `surveyors` and `explorers` (arrays of people, each
`{"name": string, "email": string (opt)}`, in order; left out when empty) and
`date` (date, opt). `{}` is a credit that names nobody, which is distinct from
no credit. Each person's `name` and optional `email` may each contain at
most 512 UTF-8 bytes after JSON decoding.

### 5.10 `datums`

Zero datums tie a station to a GPS position. List order is significant: the
first datum whose station is on a line is the **frame** (the origin of local
coordinates), and the first datum of each piece of the survey places that
piece; later datums of a piece are GPS fixes (checks).

| Key | Type | Meaning |
|---|---|---|
| `station` | integer | The station. A station may hold several datums. |
| `via` | integer, opt | The line the datum was set on (it passes through `station`): kept so a later detach gives the datum back to that line. |
| `lat`, `lon` | float | WGS84 degrees, `lat` in `[-90, 90]` and `lon` in `[-180, 180]`. |
| `depth` | float | Depth reference metadata in metres, absolute value at most 11,000.0. Defaults to `0.0`. It contributes neither ellipsoid height nor station depth (section 9). |
| `accuracy` | float, opt | GPS accuracy (m); absent is a hard pin. |
| `entrance` | boolean, opt | Overrides whether this datum is shown as an entrance. |
| `correction` | `[dx, dy]`, opt | For the datum that places its piece: the horizontal offset (m, local east / north) between where the piece sits and where its GPS says. Kept so that nothing moves when the frame changes. Absent is zero. |

### 5.11 `placements`

Where each piece of the survey that holds no datum sits: exactly one per such
piece.

| Key | Type | Meaning |
|---|---|---|
| `station` | integer | A station of the piece. |
| `x`, `y` | float | Its local east / north position (m). |

### 5.12 `closures`

Loop closures between two stations, in list order (significant).

| Key | Type | Meaning |
|---|---|---|
| `id` | integer | Closure id, unique, never reused. |
| `a` | integer | First station. |
| `a_via` | integer, opt | Line through `a` on which that end was set. |
| `b` | integer | Second station, different from `a`. |
| `b_via` | integer, opt | Line through `b` on which that end was set. |
| `strategy` | string | `"batch"` (default) is a soft closure adjusted in the least-squares view. `"move"` is a snap, rigid when aligned (section 9). `"tie"` is a rigid tie from a conversion. |
| `archived` | `"a"` or `"b"`, opt | The end the closure archives. Left out when it archives neither. |

Any other strategy string is an unknown Tier 1 value. Stalagmight opens
the file read-only and displays that closure as `"batch"`.

Closure metrics (misclosure, error percentage, path length) are not stored;
they are derived.

**The shown station.** A closure that archives an end shows that end as its
other end, the kept end: every slot of the archived end shows the kept end's
name, Station ID and comment, and its own are shown nowhere (its name does
not count toward rule 8) until the closure is removed. The archived end stays
a station of its own, with its own position, datums and shots; Stalagmight
draws its point without a label. The station a slot **shows** is its
station, or, when a closure archives that station, the station its kept end
shows (follow the chain; rule 12 keeps it finite). Everything that names a
station to the user uses the shown station; positions, pieces and every
other rule of this document use the station itself.

### 5.13 `ignored_warnings`

Validation warnings the user dismissed, sorted by shot then code, one per
(shot, code) pair. An entry is kept while the survey has its shot, or while
an entry of the file's `history` (section 7) holds the shot's uuid as a JSON
string: an undo or redo step can bring that shot back with its uuid (a
deleted shot on a delete's undo side, a created one on a create's redo side),
and its ignore comes back with it. Any other entry names a shot nothing can
bring back and is dropped by readers and writers. A writer judges by the
history it writes, so a push (no redo, maybe no undo) can drop an entry the
local file keeps.

| Key | Type | Meaning |
|---|---|---|
| `shot` | string | The shot's uuid. |
| `code` | string | Warning code, e.g. `"SHORT_SHOT"`. |
| `at` | time | When it was dismissed. |
| `comment` | string, opt | The user's note. |

### 5.14 `imports`

The two optional arrays hold hashes used to warn about repeat imports.
Readers preserve the stored order because undo history addresses hashes by
position. Canonical writers emit `files` first, then `lines`, each sorted
lexicographically with one string per physical line. If any saved undo or
redo entry splices either array, keep both arrays in their stored order so
the splice positions stay valid. Omit empty arrays.
Stalagmight avoids adding duplicate hashes when tracking imports. The
writer retains duplicates already present in input.

```json
{"files":[
"h1",
"h2"
],"lines":[
"l1",
"l2"
]}
```

### 5.15 `history`

`{"undo": [...], "redo": [...]}`, one entry per physical line. Each list is a
stack whose last element is the next step (the most recent edit for undo, the
most recently undone one for redo). Entries are Stalagmight's own and may
change between versions; the only rule others can rely on is that an entry is
a JSON object whose `"t"` member, when present, is the RFC 3339 time it was
recorded, non-decreasing along the undo list. A reader that cannot read the
history drops it whole; a third-party writer that edits the survey should
remove `history` (an undo entry that no longer matches the survey is refused
when the user tries it).

### 5.16 `end`

Always `true`, always last.

## 6. What makes a survey valid

Stalagmight checks the model on open and before writing a survey. A failed
invariant normally leads to a refusal with a repair offer (section 12).
If an unknown required feature could relax the invariant, Stalagmight
reports a newer version and offers no repair (section 3).

1. Ids are unique: station ids, line ids, shot uuids (project-wide), closure
   ids, Section ids. Archived station ids are not live station ids and appear
   once. Station ids (live and archived), Section ids and line ids are in
   `[0, 2^31)`. Closure ids are in `[0, 2^53 - 1)`. Stalagmight also checks
   its own session limits (section 11).
2. Every reference resolves: a line's `start`, a shot's `to`, every datum,
   placement and closure station, every `via` line and every line an
   archived station names (which must pass through that station, named by
   at most one archived station of it), every hand-move station (on that
   line), every line's `section` and every `credit` index.
3. A line never passes the same station twice.
4. Every station is on at least one line (a line with no shots holds just its
   `start`).
5. Stations and shots form a forest: there is no loop made of shots alone.
   Every loop in a cave is an explicit closure.
6. Each piece (connected group of stations) has exactly one anchor: its first
   datum in list order, or else exactly one placement. A piece with a datum
   has no placement.
7. A closure joins two different stations; its ends may be in different
   pieces only if both pieces hold a datum.
8. No line shows two of its own stations by one name: on each line, the
   **native slots** (a slot whose station shows its own identity on one of
   its native lines, 5.8) that show different stations have different
   names. A slot that shows another station's identity does not count: a
   slot on a line a record of its station names (the app draws the kept
   station's name with its home line's colour dot) and a slot of a
   closure-archived end (the kept end's name with the loop mark, 5.12). So
   a line may show one name at such a slot and again at a station of its
   own: Branch shows Main's 12 at its start, where Branch's own station was
   archived, and keeps its own 12 further on. Archived stations and the own
   names of closure-archived ends do not count either. Section names are
   unique in the project (compared exactly).
9. Each counter exceeds every id of its kind in use, including archived
   station ids. `counters.station`, `counters.line` and `counters.section`
   are at most 2^31. `counters.closure` is in `[1, 2^53 - 1]`. A counter at
   its upper bound means no more ids are available (see also section 11).
10. Every number is finite, and the distances and stored coordinates are
    within bounds that keep every derived position finite: a shot's length,
    `depth_in`, `depth_out`, `left`, `right`, `up` and `down` at most
    1,000,000 m in magnitude, and a placement's `x` and `y`, a datum's
    `correction` and a hand move at most 100,000,000 m. Angles, temperatures
    and thresholds need only be finite. Every `sigma_scale` must be greater
    than `0.0`. WGS84 latitude is in `[-90, 90]` and longitude in
    `[-180, 180]`, with `abs(depth) <= 11000.0` m for a datum. Section
    `color` must match `#rgb` or `#rrggbb`. Use a canonical hyphenated UUID
    for `project.id` when present. Stalagmight accepts any id string of
    1 to 128 characters and preserves it without checking UUID syntax.
11. A station on a line has at least one native line (5.8): its archived
    stations never name every line through it.
12. A station is the archived end of at most one closure, and following
    "archived end -> kept end" from a station never comes back to it.
13. An archived station's `into` must name an owner **later** in the same
    `archived` array (oldest first). That owner must have at least one
    line. This ordering rules out cycles (5.8).

## 7. Unknown content

A newer Stalagmight may write keys this specification does not list. What a
reader does depends on where they are:

1. **Survey records** include stations, archived stations, line headers,
   shots, datums, placements, closures, Sections, dictionary and inline
   credits, people, azimuth references, counters, ignored warnings and
   imports. Unknown keys or enum values here make the file read-only.
   For display, use `"reference"` for an unknown `kind` (never a swimmable
   leg), `"batch"` for `strategy`, `"in"` for `direction`, `"magnetic"` for
   `north` and `"unknown"` for `source`. An unknown closure `archived` value
   hides neither end.
2. **Header objects** (`project`, `settings`, `settings.validation`,
   `speleodb`, `summary`) preserve unknown keys after their known keys.
   Unknown top-level members stay on the side of the header boundary where
   they were read. `top_header` collects those before the first known body
   member and writes them after `local`. `top_body` collects the rest and
   writes them after `imports`, before `history`. Each group retains its
   encounter order. See section 8 for whitespace handling.
3. **`local` and `history`** are lenient. Readers drop unreadable known
   `local` values. Normal saves and local-only rewrites preserve unknown
   keys of `local` and `local.speleodb` after the known keys. Legacy
   `local.display` is a migration input only. Detached copies and uploads
   omit `local` entirely. Unreadable history leaves the user with nothing
   to undo. A local-only rewrite copies that history byte for byte until
   a survey save replaces it.

Arrays have a fixed number of positions; a row with extra positions is an
error, not unknown content. New fields go in the objects.

A writer that adds anything that changes the meaning of existing data, or
that references ids (which other programs would not keep up to date), must
also add a `requires` feature name.

## 8. Canonical form

Stalagmight writes every file in one canonical form, so the same survey
always gives the same bytes and an edit changes few lines:

- Write members and keys in the order of the tables above. Leave out unset
  optional members and empty lists except for `requires`. If no known body
  member precedes preserved body extensions, write an empty `stations` array
  before them to mark the header boundary.
- No whitespace except newlines: after the first line (which holds
  `format`, `version`, `solver` and `requires`), after each top-level member,
  and around the records of each record list and history list (after the
  opening bracket, between records, before the closing bracket). The file
  ends with `"end":true}` and a newline.
- Stations in ascending id order, hand moves by station id and ignored
  warnings by shot and code. Sort and deduplicate `requires`. Put each import
  hash on its own line and sort each array unless the retained history
  addresses import hashes by position (5.14).
- Write `credits` in first-appearance order (5.9). The most frequent
  credit on a line becomes its header default, counting absence as a value
  and breaking ties by first occurrence. Omit the header key if absence
  wins. Write only differing credits on shot rows. Other lists keep their
  stored order.
- Numbers, strings and times follow section 2. Display settings stay in app
  data. Detached copies and uploads omit `local`.
- Preserved unknown content and history entries are kept with their key
  order and number spellings, without whitespace.

SpeleoDB keeps a linear Git history. On a synthetic 5,000-shot survey the
encoder test counts removed plus added lines. An unchanged save changes 0,
an azimuth edit 2 (one row replaced), a length edit 4 (row and summary),
a station rename 2, appending or inserting a shot 8, adding a closure 5,
moving a placement 2 and renaming the project 4. In the app, an edit also
updates `project.modified` and `history`. Changing credit assignments can
renumber dictionary entries and affect other rows.

A reader may accept any equivalent spelling; on its next save Stalagmight
writes the canonical form.

## 9. Deriving positions

Positions are not stored. This section summarises solver version 1, which
Stalagmight uses to lay out a survey (the reference implementation is
`models::survey::Project::raw_positions`; see [the survey model
guide](survey-model.md) for the details and the least-squares view).

1. **Chains.** Line `L`'s stations are `[start, row0.to, row1.to, ...]`.
2. **Shot vector.** For a shot from station `s` to station `t`:
   - `dz = depth_out - depth_in`; horizontal length
     `h = sqrt(length^2 - dz^2)`, or 0 when that is not positive.
   - Compute the circular mean with `d = norm(az_out - az_in + 540) - 180`
     and `a = norm(az_in + d / 2)`. Solver 1 uses the stored float64 readings
     in that order. Rounding near an antipodal tie matters, for example
     `(512.2, 332.2) -> 242.20000000000005` degrees. Only if any of
     `az_out - az_in + 540`, `az_in + 180` or `az_in - 180` overflows,
     apply `norm` to both readings before the calculation. This gives
     `(-1e308, 1e308) -> 0` degrees.
     Here `norm(x)` takes the Euclidean remainder `wrapped` of `x` modulo
     `360.0`. Return `0.0` if rounding gives `wrapped >= 360.0`, otherwise
     `wrapped + 0.0` to turn `-0.0` into `+0.0`. This applies to computed
     bearings only.
   - The line's reference (its own, else `settings.azimuth`, else none):
     when its `correction` is non-zero, `a = norm(a + correction)`.
   - Vector `(east, north) = (h * sin(a), h * cos(a))`, `a` in radians.
3. **Pieces.** Stations joined by shots form pieces (a junction is one
   station, so its lines are one piece). Closures do not join pieces.
4. **Frame.** Use the first datum in list order whose station is on a line.
   `gps_to_local` converts the frame origin and target to WGS84 Earth-centred,
   Earth-fixed (ECEF) coordinates at ellipsoid height `0.0` m. Neither
   `datum.depth` nor `settings.surface_elevation` supplies that height.
   Subtract the origin and project the difference onto the frame's unit east
   and north vectors `E` and `N`, dropping the up component.
   For the inverse, `local_to_gps` traces a ray from the tangent-plane point
   `q = origin + east*E + north*N` toward the ellipsoid along the up axis
   `U` (negative up offsets point inward). Substitute
   `(x, y, z) = q + t*U` into `(x^2 + y^2)/a^2 + z^2/b^2 = 1`, with
   `a = 6378137.0` m, `e^2 = 0.00669437999014` and `b^2 = a^2*(1 - e^2)`.
   A negative or non-finite discriminant gives no result. Choose the root
   with the smallest absolute `t` (near side). On the surface the closed
   form is `lat = atan2(z, hypot(x, y)*(1 - e^2))` and `lon = atan2(y, x)`,
   converted to degrees.
5. **Anchor of a piece.** Its first datum in list order puts that datum's
   station at `local(gps) + correction` (the frame's own station at
   `(0, 0) + correction`). A piece without a datum puts its placement's
   station at `(x, y)`.
6. **Walk.** From the anchor station, breadth first: for each station
   reached, take its lines in ascending line id, and walk each line not yet
   walked outwards from that station, adding the shot vectors going forwards
   along the chain and subtracting them going backwards. A station takes the
   first position it is given. With hand moves, a line's chain position of a
   station is its shown position minus that line's hand move, and the
   station is shown at chain position plus hand move.
7. **Depth.** A station's depth is the mean of every depth reading at it:
   the `depth_out` of each shot ending there and the `depth_in` of each shot
   starting there, over every line through it, plus the readings at stations
   tied to it by a `"tie"` closure or an aligned `"move"` closure
   (transitively). A `"move"` closure is aligned when its ends are less than
   1 cm apart horizontally and it does not join two pieces that each hold a
   datum. Sum in `(line id, station index)` order, incoming reading first
   at each slot, starting from `-0.0`. With no readings in the group (for
   example, an isolated zero-shot station), depth is `0.0`. `datum.depth`
   never enters this calculation. For a slot, add `hand[2]` (`dz` in the
   station's `[dx, dy, dz]` hand move) to the mean on that line only.

## 10. Reading a file in Python

This standard-library reader returns the parsed document, stations by id,
lines with resolved credits, a `shown(station_id)` lookup and a list of
read-only reasons. Unknown features, Tier 1 keys or enum values mean
**display only, do not rewrite**. The example treats legacy `aliases` as
unknown content and leaves migration to Stalagmight. It checks framing and
the rows it uses and omits full graph validation (section 6) and writing.
Use the example only with small, trusted inputs. It reads the whole file
into memory and omits the streaming and file-size limits that protect
`stalx_v2` and `stalx-reader` against resource exhaustion (section 11).

```python
import json
import math
import re

CONVENTIONS = {
    "length": "m", "angles": "deg", "azimuth": "cw-from-north",
    "inclination": "+down", "depth": "+down", "local": "enu-m",
    "gps": "wgs84-deg", "temperature": "degC",
}
KNOWN_FEATURES = {"archived-stations"}  # Compatibility only. Base v2 needs none.
HEADER = set("format version solver requires conventions generator summary "
             "project settings counters speleodb local".split())
BODY = set("sections stations credits lines datums placements closures "
           "ignored_warnings imports history end".split())

def unique_object(pairs):
    obj = dict(pairs)  # Insertion order preserves the top-level framing.
    if len(obj) != len(pairs):
        raise ValueError("duplicate key")
    return obj

def number(value):
    if type(value) not in (int, float):
        raise ValueError("expected a number")
    try:
        result = float(value)
    except OverflowError as error:
        raise ValueError("number out of range") from error
    if not math.isfinite(result):
        raise ValueError("expected a finite number")
    return result

def norm(x):
    wrapped = x % 360.0
    return 0.0 if wrapped >= 360.0 else wrapped + 0.0

def average_azimuth(az_in, az_out):
    if not (math.isfinite(az_out - az_in + 540.0)
            and math.isfinite(az_in + 180.0) and math.isfinite(az_in - 180.0)):
        az_in, az_out = norm(az_in), norm(az_out)
    d = norm(az_out - az_in + 540.0) - 180.0
    return norm(az_in + d / 2.0)

def integer(value):
    if type(value) is not int:
        raise ValueError("expected an integer")
    return value

def read_stalx(path):
    with open(path, "rb") as f:
        raw = f.read()
    if raw.startswith(b"\xef\xbb\xbf"):
        raise ValueError("UTF-8 BOM")
    if raw.startswith(b"SQLite format 3\x00"):
        raise ValueError("legacy SQLite file")
    if not re.match(rb'\s*\{\s*"format"\s*:\s*"stalx"\s*,\s*"version"\s*:', raw):
        raise ValueError("invalid stalx prefix")
    doc = json.loads(raw.decode("utf-8"), object_pairs_hook=unique_object,
                     parse_int=lambda s: -0.0 if s == "-0" else int(s),
                     parse_float=lambda s: number(float(s)), parse_constant=number)
    keys = list(doc)
    if keys[:2] != ["format", "version"] or doc["format"] != "stalx":
        raise ValueError("expected format then version")
    version = doc["version"]
    if type(version) is not int or version != 2:
        raise ValueError("expected version 2")
    if keys[-1] != "end" or doc["end"] is not True:
        raise ValueError("end must be true and last")
    in_body = False
    for key in keys:
        if key in BODY:
            in_body = True
        elif in_body and key in HEADER:
            raise ValueError(f"late header member {key}")
    solver = doc.get("solver")
    if type(solver) is not int or not 0 <= solver <= (1 << 53) - 1:
        raise ValueError("invalid solver")
    if doc.get("conventions") != CONVENTIONS:
        raise ValueError("invalid conventions")
    if not isinstance(doc.get("project"), dict):
        raise ValueError("missing or invalid project")
    link = doc.get("speleodb", {})
    if not isinstance(link, dict) or not isinstance(link.get("undo_mode", ""), str):
        raise ValueError("invalid speleodb link")
    requires = doc.get("requires", [])
    if not isinstance(requires, list) or any(
        not isinstance(f, str) or len(f.encode("utf-8")) > 256 for f in requires
    ):
        raise ValueError("invalid requires")
    read_only = [f for f in requires if f not in KNOWN_FEATURES]

    def record(obj, fields):
        if not isinstance(obj, dict):
            raise ValueError("expected an object")
        for key in obj.keys() - fields.split():
            read_only.append(f"unknown survey key {key}")
        return obj

    def enum(value, choices, fallback):
        if not isinstance(value, str):
            raise ValueError("expected an enum string")
        if value not in choices:
            read_only.append(f"unknown value {value!r}")
            return fallback
        return value

    def check_azimuth(obj):
        if "azimuth" in obj:
            ref = record(obj["azimuth"], "north correction source epoch")
            enum(ref.get("north", "magnetic"), ("magnetic", "true", "grid"), "magnetic")
            source = ref.get("source", "unknown")
            enum(source, ("unknown", "file", "manual", "igrf"), "unknown")
            if (source == "igrf") != ("epoch" in ref):
                read_only.append("unrecognized azimuth source and epoch")
            if "epoch" in ref:
                integer(ref["epoch"])

    def rows(obj, key):
        items = obj.get(key, [])
        if not isinstance(items, list):
            raise ValueError(f"expected an array for {key}")
        return items

    settings = doc.get("settings", {})
    if not isinstance(settings, dict):
        raise ValueError("expected settings to be an object")
    check_azimuth(settings)
    record(doc.get("imports", {}), "files lines")
    counters = record(doc.get("counters", {}), "station line closure section")
    for key in counters.keys() & {"station", "line", "closure", "section"}:
        integer(counters[key])
    for section in rows(doc, "sections"):
        record(section, "id name color")
        integer(section.get("id"))
    for datum in rows(doc, "datums"):
        record(datum, "station via lat lon depth accuracy entrance correction")
        integer(datum.get("station"))
        if "via" in datum:
            integer(datum["via"])
        if "correction" in datum:
            dx, dy = rows(datum, "correction")
            number(dx)
            number(dy)
    for placement in rows(doc, "placements"):
        record(placement, "station x y")
        integer(placement.get("station"))
    for warning in rows(doc, "ignored_warnings"):
        record(warning, "shot code at comment")

    stations = {}
    for row in rows(doc, "stations"):
        if not isinstance(row, list) or len(row) not in (2, 3):
            raise ValueError("invalid station row")
        sid, name = integer(row[0]), row[1]
        if sid in stations:
            raise ValueError("duplicate station")
        extras = record(row[2] if len(row) == 3 else {}, "comment external archived")
        for child in rows(extras, "archived"):
            record(child, "id name comment external into lines")
            integer(child.get("id"))
            if "into" in child:
                integer(child["into"])
            for line_id in rows(child, "lines"):
                integer(line_id)
        stations[sid] = {**extras, "id": sid, "name": name}

    kept_end = {}
    for closure in rows(doc, "closures"):
        record(closure, "id a a_via b b_via strategy archived")
        integer(closure.get("id"))
        a, b = integer(closure.get("a")), integer(closure.get("b"))
        for key in ("a_via", "b_via"):
            if key in closure:
                integer(closure[key])
        enum(closure.get("strategy", "batch"), ("batch", "move", "tie"), "batch")
        if "archived" in closure:
            end = enum(closure["archived"], ("a", "b"), None)
            if end is not None:
                retired, kept = (a, b) if end == "a" else (b, a)
                if retired in kept_end:
                    raise ValueError("station archived twice")
                kept_end[retired] = kept

    def shown(station_id):
        integer(station_id)
        seen = set()
        while station_id in kept_end:
            if station_id in seen:
                raise ValueError("closure cycle")
            seen.add(station_id)
            station_id = kept_end[station_id]
        return stations[station_id]

    def credit_object(obj):
        record(obj, "surveyors explorers date")
        surveyors = rows(obj, "surveyors")
        explorers = rows(obj, "explorers")
        if len(surveyors) + len(explorers) > 512:
            raise ValueError("more than 512 people in one credit")
        for role in (surveyors, explorers):
            for person in role:
                record(person, "name email")
                for field in ("name", "email"):
                    if field == "email" and field not in person:
                        continue
                    text = person.get(field)
                    if not isinstance(text, str) or len(text.encode("utf-8")) > 512:
                        raise ValueError(f"invalid credit {field} (up to 512 UTF-8 bytes)")
        return obj

    credits = rows(doc, "credits")
    for entry in credits:
        credit_object(entry)

    def credit(value):
        if value is None:
            return None
        if isinstance(value, dict):
            return credit_object(value)
        if type(value) is not int or not 0 <= value < len(credits):
            raise ValueError("invalid credit index")
        return credits[value]

    lines = []
    for element in rows(doc, "lines"):
        if isinstance(element, dict):
            record(element, "id name color direction sigma_scale section azimuth "
                            "surveyor date credit start hand")
            integer(element.get("id"))
            if not isinstance(element.get("color"), str):
                raise ValueError("expected a line color string")
            previous = integer(element.get("start"))
            if "section" in element:
                integer(element["section"])
            for move in rows(element, "hand"):
                if not isinstance(move, list) or len(move) != 4:
                    raise ValueError("expected a four-element hand move")
                station, dx, dy, dz = move
                integer(station)
                for offset in (dx, dy, dz):
                    number(offset)
            check_azimuth(element)
            scale = number(element.get("sigma_scale", 1.0))
            if scale <= 0.0:
                raise ValueError("sigma_scale must be positive")
            direction = enum(element.get("direction", "in"), ("in", "out"), "in")
            line = dict(element, shots=[], sigma_scale=scale, direction=direction,
                        credit=credit(element.get("credit")))
            lines.append(line)
            continue
        if not lines:
            raise ValueError("shot before line header")
        if not isinstance(element, list) or len(element) < 7:
            raise ValueError("invalid shot row")
        uuid, to, length, az_in, az_out, depth_in, depth_out, *tail = element
        extras = tail.pop() if tail and isinstance(tail[-1], dict) else {}
        if len(tail) > 4:
            raise ValueError("too many LRUD cells")
        record(extras, "kind pitch_in pitch_out temperature marker comment credit")
        if "marker" in extras:
            integer(extras["marker"])
        kind = enum(extras.get("kind", "normal"), ("normal", "jump", "reference"),
                    "reference")
        tail.extend([None] * (4 - len(tail)))
        az_in, az_out = number(az_in), number(az_out)
        line["shots"].append({
            "uuid": uuid, "from": previous, "to": integer(to),
            "length": number(length), "azimuth_in": az_in, "azimuth_out": az_out,
            "average_azimuth": average_azimuth(az_in, az_out),
            "depth_in": number(depth_in), "depth_out": number(depth_out),
            "lrud": tuple(None if v is None else number(v) for v in tail),
            "kind": kind, "comment": extras.get("comment"),
            "credit": credit(extras["credit"]) if "credit" in extras else line["credit"],
        })
        previous = to
    return doc, stations, lines, shown, read_only
```

The `parse_int` hook preserves a bare `-0` as `-0.0`. Ordinary `-0.0`
already parses as a negative float. Exact type checks exclude booleans,
which Python otherwise accepts as integers.

## 11. Limits

**Decode limits.** Stalagmight caps v2 input at 256 MiB and checks these
counts while parsing. Limits apply separately unless marked as combined.

| Limit | Counted items |
|---|---|
| 2,100,000 | Stations, archived entries (each entry plus each line it names), hand moves, datums |
| 2,000,000 | Shots, ignored warnings, import hashes (files and lines combined), credited people, credit dictionary entries |
| 100,000 | Line headers, placements, Sections |
| 50,000 | Closures |
| 10,100 | Members of a top-level or small record object |
| 10,000 | Preserved Tier 2 keys and members plus `requires` names, combined |
| 512 | UTF-8 bytes per credited person's name and per email |
| 512 | People per dictionary or inline credit, surveyors and explorers combined (`MAX_PEOPLE_PER_CREDIT`) |

The 2,000,000-person limit applies independently to the people in credit
objects and to the total expanded across lines. Count each distinct credit
once per line that uses it, including inline credits and both roles. A header
default overridden on every shot contributes nothing to the expanded total.
For the same expanded credits, count the UTF-8 bytes of each name and email
plus two bytes per person for separators. The default limit is 64 MiB.
Readers using a custom file size limit allow four times that limit, with a
minimum of 1 MiB and a maximum of 64 MiB. Stalagmight checks both expanded
limits before committing an edit and before saving.

Tier 1 unknown keys count against their object limit only. Preserved
unknown content deeper than 128 levels and feature names longer than 256
UTF-8 bytes are refused. When reading a preserved value, unknown `local`
value or history entry, the reader tracks at most 65,536 keys across all
currently open objects. Closing an object releases its keys. Exceeding the
limit causes a Tier 2 refusal, a dropped local value or a dropped history,
respectively. Excess unknown `local` keys beyond 10,000
are dropped. History exceeding 65,536 entries (undo and redo together) is
dropped as a whole. Servers should set resource caps for their own budgets.

**Stalagmight session limits.** The 100,000-line decode cap bounds work
before model validation. Stalagmight assigns 32-bit session shot ids on load
as `line_id * 100000 + zero_based_index`. Validation therefore limits line
ids to `0` through `42,948` (at most 42,949 distinct lines), `counters.line`
to 42,949 and each line to 99,999 shots. A file can pass the decode cap and
still exceed those limits. They constrain what Stalagmight can open and
save, independently of the public `LineId < 2^31` rule.

## 12. How Stalagmight saves

For context; nothing here changes the format. The app's side is
[saving.md](saving.md).

- **Opening loads the file into memory** (after a SpeleoDB link preflight) and
  holds no handle on it while the project is open. Opening never converts a
  legacy file on disk (conversion happens in memory until save) or modifies
  survey data on disk, though three narrow project-file writes can happen
  ([saving.md, What an open writes](saving.md#what-an-open-writes)): rolling
  back a hot SQLite `-journal` during the link preflight on a legacy file,
  persisting a materialized default `speleodb.undo_mode` on a linked version 2
  file that lacked one, and clearing a stale `local.speleodb.unpushed` mark
  when the survey matches its BASE digest (the latter two via local-only
  rewrites that keep the survey and history byte for byte).
- **Display settings** live in `DisplayStore` under
  `<data_local_dir>/display-settings/` (5.6). A writable open can seed the store.
  Each settings file is capped at 1 MiB on both read and write.
  Toggling a setting never rewrites `.stalx`, even for read-only or legacy
  projects.
- **A save** validates the survey (section 6) and refuses to write an invalid
  one, writes a length-bounded unique sibling temp file
  (`<prefix>.<pid>.<seq>.<rand>.tmp`, at most 255 bytes) beside the file,
  flushes it to disk, checks that the file on disk is still the one it last
  read or wrote (size and SHA-256), places the temp over it (atomic rename, or
  hard-link + unlink on Unix for a first save), sweeps stale temp siblings
  (including any legacy `<name>.stalx.tmp`), and flushes the folder. The file on
  disk is always either the old or the new version, and a torn temp never reads
  as a project. A file that another program changed (or moved or deleted) since
  Stalagmight read it is not overwritten: for an unmanaged project the user is
  asked to keep their version (**Save it where it was** when moved or deleted),
  save under another name, reload the file's version (only when the file still
  exists and was modified rather than moved, deleted, or newly created at a
  first-save path), or **Decide later**. A SpeleoDB-managed copy offers **Keep
  my version** (or **Save it where it was** when missing) and **Decide later**
  only, because reload belongs to sync. Unknown members and
  keys of tier 2 (section 7) survive a save; a file this build would lose
  something of (tier 1, an unknown `requires`) opens read-only and is never
  saved.
- **An upload to SpeleoDB** writes the same survey without `local` and without
  `redo`, with `undo` only when the project's undo mode is `full` (never when
  `speleodb.undo_mode` is `"disabled"`): entries at or before
  `local.speleodb.inherited_through` are left out, then the oldest entries
  until the file fits the 5 MiB upload limit. An Unwind position recorded
  without a watermark ships no undo at all (the inherited extent is
  unknown). It is sent as `application/json`, named `project.stalx`.
  The pinned `speleodb-api` 0.9.0 SDK uploads the file as an uncompressed
  multipart part, so the 5 MiB cap currently applies to uncompressed JSON
  bytes (downloads negotiate `Accept-Encoding: gzip` and decompress
  transparently via `reqwest`'s `"gzip"` feature). A future server contract
  for compressed uploads can accept `Content-Encoding: gzip` on the upload
  request (or a gzipped multipart part with `Content-Type: application/gzip`)
  while enforcing a bounded decompressed size limit server-side before parsing
  and storing the canonical `.stalx` JSON in Git.
- **Save a Copy** encodes the managed project with a fresh UUIDv4
  `project.id` in `Mode::DetachedCopy`. The copy omits
  `speleodb` and all of `local`, drops inherited history and gets its own
  display settings in app data when available. The managed file keeps its id.
- **The BASE survey digest.** `local.speleodb.unpushed` is written the moment
  an edit is made, the edit itself only with the next save, so a file can be
  marked over exactly the survey of its `base` revision (the edit was lost).
  Stalagmight records `local.speleodb.base_survey` when it installs a
  downloaded revision and after an upload lands, and counts a marked file
  whose survey has that digest as holding nothing to upload.
  `survey_digest` computes SHA-256, written as `sha256:` and lowercase
  hex, over the bytes `stalagmight survey digest 2` and a newline,
  then these fields, each
  preceded by its length in bytes as an unsigned 64-bit little-endian
  integer: the `base` revision id; then, for every top-level member except
  `format`, `version`, `solver`, `generator`, `summary`, `local`, `history`,
  `end` and `counters` (the next ids to hand out: an add and its Undo leave
  them advanced over a survey that is the revision's again), sorted by key,
  its key and its value's text as written. Exclude `project.id`,
  `project.modified`, `speleodb.endpoint` and `speleodb.name`, rejoining
  the remaining keys of those objects in file order without whitespace. It
  describes the `base` revision, not the file, and it is bound to that revision
  id. It is recorded only for bytes known to be that revision's (an install of
  that very revision, never a Restore of an older one over a newer base), and it
  counts only while `last_edit` equals `local.speleodb.base_survey_edit`: a writer
  that keeps the digest sets both to the same time with every edit it records,
  as long as they were equal before the edit (else it removes the digest). A
  writer that does not compute the digest leaves both keys as they are; an edit
  it records moves `last_edit` alone, so the digest stops counting from there
  (that writer may also have uploaded, which the digest cannot know of). A writer
  that uploads without computing it should remove both.
- **Local-only rewrites.** Changes to the link, sync state or history can
  rewrite `speleodb`, `local` and `history` while copying the survey values
  byte for byte, even on a read-only file. Unloaded history is copied intact.
  Unknown keys of `local` survive as described in section 7. Renaming a project
  from its Recent Projects card rewrites `project.name` and `summary.name`
  the same way.
- **A legacy (SQLite) file** is converted in memory when opened; its first save
  writes version 2 over it. Before that write the original is made whole (a hot
  `-journal` an old build left is rolled back into it, a `-wal` checkpointed,
  as SQLite's own open would), every `-journal`, `-wal` or `-shm` beside it is
  removed, so no older build can roll a stale journal into the JSON file, and
  the original is kept in the app's data folder
  (`backups/<stem>.<path key>.<UTC stamp>.pre-v2.stalx`, one self-contained file; the path key is a short hash of the file's full path, so same-named projects in different folders never share an original).
  Until that save the file is not converted to version 2 (though opening a
  legacy file with a hot `-journal` may roll that journal back in place during
  the SpeleoDB link preflight). Its undo history is not converted.
- **Earlier v2 files.** Only a station carrying legacy `aliases` triggers the
  in-memory upgrade. This upgrade covers the pre-release alias representation
  under the locked v2 keys and excludes draft keys such as `quality` and
  legacy closure strategy tokens. An empty `requires` list is normal. If the file
  explicitly lists `"archived-stations"`, `aliases` is treated as unknown
  Tier 1 content instead. A file containing both `aliases` and `archived`
  is invalid, even on different stations. During upgrade, each junction
  keeps the station on its longest measured line (Reference shots excluded,
  lowest Station ID wins ties) and its shared comment. Other identities are archived directly
  under it, with no `into` links. Each closure with no archived end uses
  the same longest-line rule to choose which end to keep. In list order,
  a closure that would violate rule 12 archives neither end. When
  two native slots now show different stations by one name (rule 8), a
  letter suffix (`12` -> `12a`) goes to the station shown on fewer lines.
  A foreign slot or a closure-archived end causes no collision. Stalagmight
  lists what is shown differently. Until the first save the file is not
  upgraded on disk, apart from the local-only rewrites above, which keep its
  survey and history as they are; that save keeps the original in the backups
  folder as for a legacy file, and the file's undo history is dropped.
- **Repair** of a damaged version 2 file copies it to `<name>.stalx.backup` (or
  the next free `.backup.N`) first, then writes the salvaged survey in its
  place, without history. If repair must reuse IDs, it assigns a new project
  ID and moves any matching `.plnx` to a backup to protect dive-plan pins.
- A symbolic link at the file's path is replaced by the saved file, not
  written through. On Unix the saved file keeps the old file's permissions.

## 13. A complete example

A project with two lines meeting at a junction (station 2) with an archived
station, a datum, a second piece placed by a placement, a closure that shows
one end as the other, a Section, a credit shared by most of a line, a
SpeleoDB link and one undo entry. This is byte for byte
what Stalagmight writes for it (a test keeps it so).

<!-- example:begin -->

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

Reading it: line `Main` runs A0 -> A1 -> A2 -> A3; line `Side` starts at the
junction A2 (station 2) and runs to B1. The third shot of `Main` has no credit
(`"credit":null`). All other shots inherit index `0` from their headers,
which resolves to the first entry in `credits`. Station 2 used to be two
stations: A2 was kept, and Side's own station there is archived in it (id 7,
the name `B0`, its own comment), so both lines show A2 and its comment there,
and detaching Side from A2 brings B0 back. The datum on A0 is the frame and
places the first piece; the second piece (C0 -> C1) holds no datum, so a
placement puts C0 at 40 m east, 12.5 m south. The closure ties B1 to A3 as a
soft loop closure and archives B1 (`"archived":"a"`): line Side shows A3 at
B1's slot, while B1 keeps its own position.
