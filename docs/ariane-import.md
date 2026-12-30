# Ariane TML/TMLU Import

Stalagmight can import cave survey data from Ariane's TML and TMLU file formats.

## File Formats

| Extension | Structure | Description |
|-----------|-----------|-------------|
| `.tml` | ZIP archive containing `Data.xml` | Standard Ariane export |
| `.tmlu` | Plain XML | Uncompressed variant |

Both formats use the same XML schema. TML files use long element names (`Azimut`, `Length`, `DepthIn`, `FromID`, `ClosureToID`) while TMLU files use short abbreviations (`AZ`, `LG`, `DPI`, `FRID`, `CID`).

## Supported Data

"Supported" here means "parsed". What the import then DOES with each field is the workflow below; the fields that are parsed and go nowhere are listed under [Limitations](#limitations).

### Per-file metadata
- Cave name
- Measurement unit (metric / imperial)
- Magnetic azimuth flag (parsed, unused)
- Entrance elevation (parsed, used - see [Limitations](#limitations))
- GPS reference (latitude, longitude, altitude) - the reading of the START with the lowest ID, or of the lowest-ID shot that has one when no START does (`tml/geo_coding.rs`). Picked from the file's shots, not from the lines built from them, so it is the same however the file splits (#636). A START no shot hangs from does not count, and an impossible position counts only when the file has no other

### Per-line

Ariane names each shot's group in a `<Section>` element. The importer turns every
Ariane section into one or more Stalagmight lines (branches and trip cuts can
split it - see [Topology Reconstruction](#topology-reconstruction)).

- Line name (the `<Section>` text, with any `<SectionDescription>` suffix stripped)
- Explorers / surveyors and the survey date, read PER SHOT into the shot's
  survey credit (#329); a line keeps none of its own. Ariane 26.3+'s
  `XMLExplorer` / `XMLSurveyor` elements win when either names somebody.
  Otherwise the legacy `Explorer` element is read, which is ONE field holding
  two roles in two encodings: an entity-escaped element pair
  (`<Explorer>nh</Explorer><Surveyor>ds</Surveyor>`), each half to its role; or
  plain text, read by the same splitter as a `.stalx` file's legacy
  `sections.surveyor` column: `a / b` is explorer `a` and surveyor `b`, `a /`
  is explorer `a` alone, and **a single value with no `" / "` (`Tester`) is a
  SURVEYOR** - the role every saved file and SpeleoDB's reader have always
  given that text, so one Ariane file credits the same person the same way
  whichever build imported it (#719). Every Ariane field is a NAME LIST: names
  inside a role are split on `,` and `;` and nothing else, so `ds, kb` is two
  people (#427); the `Last, First` rule is only for free text a person typed
  into an older build (below). `unknown`, `None`, `?` and empty names are
  dropped one by one, so an unfilled explorer never takes the surveyor with it
  (#427). The import preview shows them as one line in the legacy column's
  form (`"explorers / surveyors"`, `"explorers /"`, or the surveyors alone).

  One splitter (`credit::split_roles`, mirrored by `splitRoles` in
  `src/utils/lineCredit.ts`) reads every path; where the text comes from
  decides only how ONE role is cut:

  | Text | Source | Explorers | Surveyors |
  |---|---|---|---|
  | `Tester` | any | - | Tester |
  | `nh / ds` | any (the Ariane form) | nh | ds |
  | `nh /` or `nh / ` | any (the Ariane form) | nh | - |
  | `ds, kb / ab` | any (the Ariane form: name lists) | ds, kb | ab |
  | `ds, kb` | Ariane file (name list) | - | ds, kb |
  | `ds, kb` | legacy column, free text | - | one person `ds, kb` |
  | `Doe, John` | legacy column, free text | - | one person `Doe, John` |
  | `Ann; Bo`, `A, B, C` | any | - | each name |
  | `<Explorer>e</Explorer><Surveyor>s</Surveyor>` | Ariane file | e | s |
  | `XMLExplorer` / `XMLSurveyor` | Ariane 26.3+ file | its names | its names |

  Free text is a legacy `sections.surveyor` value NOT in the Ariane form,
  which an older build let a person type: exactly two comma parts of one word
  each are one `Last, First` person there. This build writes two one-word
  surveyors alone as `Ann; Bo`, so they stay two people even after an older
  build's save.
- Survey date, per shot (part of the credit above)
- Line color (converted from Ariane's integer RGB format), taken from the line's first shot

Ariane records all three on EVERY shot row. The people and date are per-shot
credit (#329) and import onto each shot as they are; the colour is the one value
a line holds once, so it is the line's **trip** for cutting runs into lines - see
[The trip cut](#the-trip-cut) for what happens when it changes mid-chain.

### Per-shot
- Azimuth (normalized to 0-360; Ariane stores a single forward azimuth, not a backsight pair)
- Length. A REAL or VIRTUAL row with no usable length (zero, negative, or
  unreadable, which the parser reads as 0) imports as a coincident-station tie of
  0.001 m, the same nudge the Walls importer gives a zero-length leg, because the
  project model has no zero-length shot. Only the horizontal offset collapses:
  the depth each end records is kept, so the two stations share a map position
  but not necessarily a depth. The import receipt counts these rows in one line,
  and each one also gets the usual short-shot warning in the Warnings tab. A
  negative length is treated the same way, so its magnitude is not kept. Before
  #812 one such row failed the whole import.
- Depth in / depth out
- Inclination
- LRUD (left, right, up, down)
- Comment
- Shot type (Real, Virtual, Start, Closure) - Ariane's "Virtual" type maps to a virtual `ShotKind`
- Excluded flag
- `UUID` / `UU` - Ariane 26+'s stable per-row id, adopted verbatim after
  trimming surrounding whitespace so a file that leaves Ariane and comes back
  is not re-identified (#423). Absent or empty values, values over 128 UTF-8
  bytes (or 128 characters in the import funnel), and values containing control
  or XML-invalid characters are rejected and get a fresh v4; duplicate ids
  within a line or already held by the project are re-minted. See
  [Ariane export](ariane-export.md#shot-uuids) for the uniqueness scope and
  compatibility-profile details.

### Loop closures
CLOSURE-type shots in Ariane encode loop closure metadata. During import these are resolved into Stalagmight loop closures linking two stations across lines.

Each closure the import makes archives one end (kept and archived stations,
RS 9; `import_closure_archive.rs`), decided in file order once the lines are
classified: the end whose station is shown on the longest line is kept
(rule K) when the closure may keep it, else the other end when that one
may be kept, else the closure archives nothing (both ends keep their
names). The archived end is shown under the kept end's name, with the
loop mark, which takes up no name on its line (RS-FX5): a station of that
name on the line keeps it, and nothing is lettered. The import summary
notes each archive and warns for each station the project already held
that a closure now shows as another.

A closure from a station part-way along a line has no place in that line's run
of shots, so `build_lines` makes it a one-row line of its own
(`TmlSection::is_closure_marker`). That marker is not a line of the survey: the
dialog does not list it, the receipt does not count it as dropped, and its
closure goes by the line its station is on, whatever is selected (#765).

### GPS fixes

A CLOSURE from a survey station onto a START that nothing hangs off is not a
loop: it says where that station is. It is how our own export writes a GPS fix
([Ariane export](ariane-export.md)). `gps_ties.rs` takes such rows
out before the lines are built, so a fix neither splits a line, nor keeps two
lines from joining, nor adds a line, and `resolve_gps_fixes` gives the import
each fix with the stations it may go on (#765).

- What the closure points at decides, never its length: a zero-length CLOSURE
  between two surveyed stations is a loop, and one onto a START with survey
  hanging off it is a loop to that entrance.
- The import sets the fixes last, in the same undo step
  (`import_gps_fixes.rs`). A piece of survey is placed by its FIRST zero datum,
  so a fix in a piece that has none would move that piece to the fix's GPS. It is
  left out and reported instead: **Place at the origin** means the origin.
- A fix is also left out, and reported, when the file gives no usable GPS for
  it (a coordinate that is missing or no number is not read as 0.0), when its
  tie does not put it at the station, when its station is on an excluded shot
  that is not imported, or when its station already has a zero datum. A fix on a
  deselected line goes with the line, unmentioned.
- A tie puts the GPS at the station when it has no length, or when its length is
  its depth change (straight up or down), each to within 1 cm.
- One START tied to several stations is one fix. It goes on the first of them
  that can take it, which only the import knows: the line of the first may be
  refused, or its station taken. The receipt has one outcome for it.
- The file has no accuracy and no Entrance setting: a fix comes back with
  accuracy 0 and the default Entrance rule (on at the end of a line). Lines that
  join on import can so turn a line end into a mid-line station.
- The fixes do not reach the dialog: `TmlFile::gps_ties` is skipped on the wire,
  and the import re-reads the file.

## Import Workflow

The Ariane import is a single dialog (not the DMP wizard's multi-step flow), but since #425 it reuses the wizard's pieces: the same resizable map column (`WizardMapPanel`, whose width is shared with the DMP wizard and persisted - see [#404 / `panels.wizard_map_panel_width`](configuration.md)), per-line toggles, and a placement step. It always creates a NEW project - importing a `.tml` into an open project is not supported (the unified router offers to close the current project first).

1. **Pick the file** - the unified-picker entry points (the hamburger's Open / Import row, Ctrl+O, drag-drop, and Ctrl+I with no project open) route through `routeOpenedFile`, which parses the file (`parse_tml`) and marks the flow as a new-project import. The in-project Import affordances (toolbar button, hamburger Import row, Ctrl+I) offer `.dmp` and `.stalx` (`inProjectImportFilters`), since a `.tml` cannot be imported into an open project (#508, #674) - drag-drop still accepts one and offers to close the project first.
2. **Name the project** - `NewProjectForImportDialog` creates the project BEFORE the import is confirmed. For a project created without an explicit save path the initial save is deferred, so nothing is on disk yet.
3. **Confirm the import** - `TmlImportDialog` shows the file's cave name, a map preview of the file laid out as the import will build it, the table of lines (`TmlSectionTable`) with a checkbox per line, and the counts that will actually import under the current selection and toggles (excluded shots, comment placement, virtual-shot classification). It then runs `execute_tml_import`.
4. **Receipt** - a successful import opens the import receipt (lines, shots, loops, unit conversion, any converter warnings).
5. **Orphan placement (optional)** - if the newly imported lines suggest connections to existing ones, the orphan-placement dialog opens INSTEAD of the receipt handoff, and the receipt follows it.

Cancelling the dialog - or a terminal failure - leaves the project created in step 2 behind, so the dialog asks whether to keep that empty project or discard it (discard closes a deferred project, or deletes the `.stalx` if one was written).

### Line selection (#425)

Each line has a checkbox; the selection travels as `selected_lines: Option<Vec<u32>>` (indices into `TmlFile::lines`), `None` meaning "all", mirroring the Walls importer's `selected_surveys`. Filtering is by the ORIGINAL index - `ImportLineConfig::line_index`, the `FromImporting` targets and the closure endpoints all address that numbering, and `execute_import_lines` resolves them through a map, so a sparse selection needs no renumbering.

The topology rules, in `build_selection_index` / `determine_placement`
(`crates/parsers/src/parsers/tml/import_options.rs`):

- The Ariane-id index is built over the SELECTED lines only. A parent in a deselected line therefore resolves to nothing, so no surviving line can emit a `FromImporting` onto a line that is never created. (Should one reach `execute_import_lines` anyway, the line imports unconnected with a receipt entry since #814; it used to roll back the whole import.)
- The ROOT is the lowest SELECTED index (not "the first line that survived shot filtering" - promoting a successor would silently drop the disconnected-line warning that case has always produced).
- A line that had a parent and lost it to the selection falls back to the origin with its own warning ("attached to a line you did not select"), kept distinct from the file-orphan warning ("was disconnected") so the receipt names the right cause.
- A loop closure whose far endpoint is in a deselected line is skipped and counted separately from one whose endpoint was EXCLUDED - two different toggles, two different messages. One that leads to an id the file does not have gets a third (#765).
- A deselected line produces no "no shots after filtering" warning: the user said no, which is not an anomaly to report back at them.

### Placement (#425)

Placement of every line but the root is still decided by the file's topology: each attaches to the station its `FromID` chain resolves to in an already-imported line.

The ROOT is a user choice, taken in the dialog and sent as `root_placement: Option<TmlRootPlacement>` (`None` keeps the pre-#425 behaviour for callers with no user in front of them, e.g. the SpeleoDB adoption path):

- **Use the position in the file** - offered when the root line's own first shot carries non-zero latitude/longitude (what the importer would have picked anyway, now visible), or when the file has a GPS reference at some other station, which otherwise only sets the declination. It is then applied to the start of the root line, and the option says so.
- **Place at the origin** - what a file with no georeference used to get in silence.
- **Enter coordinates** - typed latitude/longitude, validated through `GpsCoordinates::new` in the converter, so a NaN or an out-of-range value fails the import rather than landing in a project.

The typed datum deliberately carries `depth_reference: 0` ("not recorded"), the same value the file-derived anchor uses: Ariane states a surface position, not a datum depth. The zero-datum config dialog's own depth/elevation field (#524) is the eventual home for that number if this step ever needs to collect it - it is not a second convention, just a field this step does not ask for yet. Both magnitudes are bounded by `MAX_DEPTH_REFERENCE_M` (11 000 m, mirrored in `src/utils/gpsBounds.ts`).

Deliberately NOT the DMP wizard's manual-placement engine: this dialog only ever opens on a brand-new, empty project (Ariane is a new-project-only format in `openOrImport.ts`), so there is no existing station to attach to and nothing on the map to drag against. A fuller step would need the dialog to be reachable with a project open, which is a separate change to the import router.

### Excluded shots

Ariane marks some shots as "excluded" (e.g. survey errors). By default these are filtered out during import. The import dialog provides a toggle to include them if desired, and the preview counts move with it.

When excluded shots are filtered:
- Lines that lose all shots are dropped entirely
- Branch names like "Main Line (branch 1)" are simplified back to "Main Line" when only one branch survives
- Lines are topologically sorted so parent lines are always created before dependents

## Shot Types

| Type | Handling |
|------|----------|
| **Real** | Imported as regular survey shots |
| **Virtual** | Imported as a virtual shot, then classified Jump or Reference by the #27 chain rule at import finalize (a run bounded by real survey on both ends is a Jump). Faded display, hidden by the "Jumps" / "References" toggles. The TML type string remains "VIRTUAL" for Ariane compatibility. |
| **Start** | Marks the first station; not imported as a shot |
| **Closure** | Not imported as a shot - used to create loop closures between lines |

## Topology Reconstruction

Ariane stores survey data as a flat list of shots with `FromID` linkage. The parser reconstructs line topology by:

1. Building a graph of shot connectivity from `FromID` references
2. Detecting branch points where multiple shots share the same `FromID`
3. Splitting branches into separate lines with parent-child placement relationships
4. Resolving cross-line connections via a shot ID → (line index, station index) mapping

### The trip cut

A `Line` holds ONE colour; since #329 every `Shot` carries its own people
and date (its survey credit). Ariane writes all three on every shot row, so a
chain drawn in two colours used to import entirely in its FIRST shot's colour
(#427). The credit survives per shot wherever it changes, so it never cuts a
run; only a COLOUR change does. (Before per-shot credit the cut also fired on
people and dates, which broke the round trip: one line with mixed per-shot
credit, exported to Ariane and imported again, came back as one `(trip N)`
line per credit change.)

Each linearized run is therefore **cut where the colour changes between two
adjacent stations**, and each part keeps its own colour; every shot keeps its
own credit either way. The parts after the first are named
`"<name> (trip N)"` - backend-owned English, the same as the `(branch N)` suffix
beside it (`linearize.rs`, `format!("{line_name} (branch {branch_number})")`);
the only translated string in this area is the wizard's `(branch)` BADGE, which
is driven by `is_branch_split` and not by a name. Each part hangs off the
station it was cut at (`FromImporting`), so the geometry is byte-for-byte what
the uncut run produced. This is the same colour rule `join_contiguous_chains`
applies when it refuses to merge across a seam; chains that differ only in
people or date join, each shot keeping its credit.

A run takes its colour (and the preview's surveyor and date) from its first
shot that could be a STATION of it (non-CLOSURE, non-excluded), not simply its
first shot: a run headed by an excluded shot was otherwise coloured after a shot
the default import does not keep, and every shot it did keep then read as a
collapsed colour change that never happened.

Duplicate-import detection is unaffected: an Ariane import tracks the whole
FILE's hash, not per-line hashes (those are the MNemo path's), so how a file
is cut into lines does not change whether a re-import is recognised.

Three rules bound it, the first two mirroring the join:

- **A cut needs a station on both sides.** A trip that changes across a CLOSURE
  or excluded shot is not cut, because that shot is not in the import's station
  index and the part after it would resolve to no parent - and whether it does
  would depend on the include-excluded toggle, which the cut into lines must be
  invariant to. What cannot be cut keeps each shot's own credit; only a colour
  that differs from its line's is lost, and that is counted and named on the
  receipt ("N shots at K colour changes in M lines recorded a different
  colour...").
- **The cut runs AFTER the join.** A cut end is not a chain end - it has an
  in-line successor by construction - and offering it to the join let an
  unrelated branch at that junction splice onto the mainline's head. The cost,
  pinned by `a_chain_continuing_a_cut_tail_stays_its_own_line`, is that a
  chain continuing a cut tail under its own name is not absorbed into it.
- **A cut budget, per run AND per file.** The colour is file-controlled and
  written on every row, so a file carrying a per-ROW colour - a crafted file -
  would otherwise mint one line per shot from a single declared name. `MAX_TRIP_CUTS_PER_RUN` (256) sits far above real
  multi-trip surveys (about five years of WEEKLY survey days under one declared
  name; the largest real file measured cuts none at all) and far below
  degeneracy. It is not enough on its own, because a file chooses how many RUNS
  it has too, so `MAX_TRIP_CUTS_PER_FILE` (4096 = 16 runs at the per-run cap)
  bounds the total, and the budget is further clamped to the id space the file
  has not already used (below). Past either bound the remaining trips stay on
  the last part and are named on the receipt, so the bounds cost reporting, not
  data.

#### Why lines are budgeted at all

A shot id is `line_id * FEATURE_ID_STRIDE + offset` with a stride of 100_000 in
`u32`. A full line holds up to `MAX_SHOTS_PER_LINE = 99_999` shots (initial
indices `0..=99_998`, leaving `id * 100_000 + 99_999` as the stride ceiling;
subsequent inserts mint the next available id in that line's space). The 32-bit
encode therefore holds up to **42_949 lines** (ids `0..=42_948`); past that a
site either panics (debug) or saturates, and saturating ALIASES distinct shots
onto one id, which silently moves the station cross-references anchored on
them. The cut's budget is therefore also clamped to `42_949 - (runs the file
already has)`, so importing a file can never use the CUT to cross that line.

The budget is `models::MAX_LINES_IN_ID_SPACE` (42_949) with
`models::MAX_LINE_ID` (42_948) beside it - shared constants, so the TML cut
budget (`parsers/tml/linearize.rs` `cut_budget`) and the mint-time refusals
below are the same number by construction rather than by two copies agreeing.

Reaching the boundary without the cut - by declaring tens of thousands of
lines in the file - is refused where line ids are MINTED (#555), which is
the only place that can see both the file and what the project has already
spent:

- **`core/state/import_funnel.rs` (`check_line_budget` and `check_new_line`)** -
  the batch and per-line import door every importer funnels through (Ariane
  TML/TMLU, Compass, Walls, GPX, the MNemo DMP wizard). Before any mutation,
  `check_line_budget` compares the incoming line count against
  `Project::next_line_id` and refuses the WHOLE import if the sum crosses the
  limit, naming the file's line count, the ids already spent and the limit.
  Nothing is created, so there is no partial import to roll back.
- **`models/src/survey/edit/lines.rs` (`Project::create_line`)** - the
  graph-level line-creation door (used by in-app line creation). Refuses when
  `next_line_id` is already past `MAX_LINE_ID`, alongside the max-shots-per-line
  check (delegating to `Project::add_line` in `models/src/survey/build.rs`).
- **`core/state/project_merge.rs` (`merge_projects`)** - refuses before
  appending anything when the sources hold more lines between them than one
  project can address; no output file is written.
- **`models/src/survey/edit/ranges.rs` (`split_line_budget_refusal`)** - checked
  before `split_out_range` when deleting a shot or range splits a line into two
  (or splitting a line in place), refusing before line A is mutated when no
  line id remains to mint line B.

What each encode site does past the boundary, for the cases that come off disk
rather than through those doors:

| Site | Behaviour past 42_949 lines |
|------|-------------------------------|
| `models/src/survey/validate.rs` (`Project::validate`) | refuses `line.id > MAX_LINE_ID` (`IdOutOfRange`) and `shots.len() > MAX_SHOTS_PER_LINE` (`TooManyShots`) on every edit, load, and save |
| `models/src/survey/types.rs` (`Line::assign_session_shot_ids` / `mint_shot_id`) | saturating (`saturating_mul` / `saturating_add`) as defense in depth |
| `legacy/src/models/line.rs` `Line::new` (`next_shot_id`, the frozen pre-v2 SQLite reader) | unchecked multiply - panics in debug, wraps in release. Unreachable from disk since #557: the frozen open refuses first |
| `legacy/src/persistence/sqlite/read.rs` (shot id, `next_shot_id`) | saturating (#427) - no panic, ids alias. The #557 open-refusal vets `sections` rows only, so an orphan `shots` row (a `section_id` with no `sections` row) still reaches this encode and saturates |
| `legacy/src/persistence/sqlite/read.rs` `unrecognised_shot_kinds` (`shot_id`) | saturating (#557) - it runs its own query, so a shots row can name a `section_id` the open-refusal never vetted |
| `models/shot.rs` `shot_display_position` | saturating (#413) - display only |
| `src/utils/ids.ts` `encodeFeatureId` | JS doubles, exact past 2^32 - no wrap. The SoA typed arrays feeding the renderer were widened from `Int32Array` to `Uint32Array` (#555), so the JS side is exact across the full `u32` range, not just the positive half of `i32` |

The load half of the split is closed (#557): opening a legacy SQLite `.stalx`
that names a line id past `MAX_LINE_ID` is refused outright (an O(1) `MAX(id)`
precheck plus a per-row backstop), and opening a version 2 `.stalx` checks the
same bound in `Project::validate` (`models/src/survey/validate.rs`), so a
pre-#556 file, another tool's output, or a hostile author cannot reach
out-of-range ids through the open path. Persisted-undo replay is bounded in the changeset shape checker
(`models/src/survey/changeset/shape.rs`: `line_rules` and `order_rules` reject
line ids past `MAX_LINE_ID`, while `side_rules` rejects shot counts past
`MAX_SHOTS_PER_LINE` and out-of-range run source line ids), plus post-step
`Project::validate` on file-decoded history entries. In the legacy reader, `resolved_warnings` rows
whose `section_id` cell does not coerce to a live id are dropped-and-counted on
read (post-#517, logged).

Repair and salvage dispatch live in `core/state/project_salvage.rs`
(`repair_project_file`, `salvage_v2`). A legacy SQLite file that carries
over-bound line ids is refused by the frozen reader and is not salvaged by
SQLite repair. A damaged version 2 file goes through `stalx_v2::decode_salvage`,
which rebuilds a valid project (dropping invalid/out-of-range records) or
reports why nothing could be rebuilt.

In the **parser's** `ImportLineConfig` output, a generated `(trip N)` suffix can
collide with a name the file itself declares (a file with both `A` and
`A (trip 2)`). That is accepted at parse time, not disambiguated by the parser:
nothing in the parser resolves a line by name - grouping keys on the file's own
`<Section>` text before any suffix exists, placement and closures key on Ariane
ids, and `simplify_lone_branch_names` only rewrites `(branch N)` names
(`a_declared_name_that_collides_with_a_cut_suffix_is_accepted`). When those
configs enter the project through the import funnel (`core/state/import_funnel.rs`,
`claim_line_name`), line names ARE deduplicated (`name (2)`, `name (3)`, ...), so
the resulting project never keeps two lines with the exact same name.

Measured on a large real-world survey (14 declared names): 17 configs, median 14
shots - identical to the pre-cut numbers, because no declared Ariane section in it
changes trip mid-chain.

## Unit Conversion

When the file specifies imperial units, lengths, LRUD values, depths, line start depths and the file's entrance elevation are converted from feet to meters during parsing. All data enters Stalagmight in metric.

An absent or recognised `<unit>` (empty, `m`, `metric`, `ft`, `imperial`) is handled silently. Anything else falls back to metric AND raises an import warning naming the unrecognised string, so a silent mis-scaling is visible on the receipt.

### Entrance elevation's zero-is-absent convention

Ariane encodes "no entrance elevation recorded" as `firstStartAbsoluteElevation = 0.0` rather than an absent field, so import treats an exact `0.0` as "not recorded" and anything else, however small, as a real value. This is format-forced, not a Stalagmight choice: a genuine entrance at exactly 0.0 m above mean sea level is not representable and will read back as unset. The convention lives in `crate::models::ariane_elevation_or_absent`, called by import and SpeleoDB pull-adoption; export mirrors it independently (it writes `0.0` back out for an unset `Project::surface_elevation` via its own `unwrap_or(0.0)`, rather than calling the helper), so the round trip is consistent.

## Azimuth Semantics

Ariane has one azimuth field per shot (`Azimut` / `AZ`). Stalagmight duplicates that value into internal `azimuth_in` and `azimuth_out` on import for model compatibility, but `azimuth_out` must not be interpreted as an Ariane backsight measurement.

## Implementation

| Component | File | Role |
|-----------|------|------|
| Parser | `src-tauri/crates/parsers/src/parsers/tml/` | XML parsing, linearization into lines, unit conversion |
| Import command | `src-tauri/src/commands/import.rs` | IPC handler, deduplication, undo support |
| Import dialog | `src/components/Dialogs/TmlImportDialog.tsx` | Preview, import options, progress, failure/cancel handling |

## Azimuth convention (#438)

Azimuths are copied **verbatim** - no per-shot arithmetic at import - and the
file's `useMagneticAzimuth` becomes the line's declared north reference:

| File says | Line records | Correction |
|-----------|-----------------|------------|
| `useMagneticAzimuth=false` | `north: true`, `source: file` | 0 |
| `true` + `<GeoCoding>`, date in the IGRF range | `north: magnetic`, `source: igrf` with the epoch | the modelled declination at the file's lat/lon on its earliest survey date |
| `true`, no georeference, or no survey date | `north: magnetic`, `source: unknown` | 0. No receipt line: nothing was degraded and there is nothing to act on. An UNDATED file asks the model nothing rather than substituting today, so the same file imports the same way on any two days |
| `true`, georeferenced AND dated, but the model cannot serve that date | `north: magnetic`, `source: unknown` | 0, with a receipt line naming the date it could not serve |

The correction is applied when geometry is computed, never written into a shot,
so a re-export hands Ariane back the numbers the file carried.

**Compass and Walls: the grid convergence is reported, not applied.** Both
formats subtract a meridian convergence because their own output is
grid-relative. Stalagmight's world frame is TRUE north - `gps_to_local` returns
true-north ENU (`models/geo.rs:79-81`) and every georeferencing path places
datums against it - so a survey walked in grid bearings would sit at an angle to
its own GPS. The line's correction is therefore the declination alone, and a
file that declares a convergence gets a receipt line saying it was dropped.
Bearings then differ from that app's grid-relative display by the convergence
angle, typically well under a degree.

## Limitations

**Entrance elevation round-trips, subject to the zero-is-absent convention above.** `firstStartAbsoluteElevation` is imported into `Project::surface_elevation` (+up from mean sea level, project-level rather than per-entrance) and read back by TML export; it does not feed the geometry - the zero datum's `depth_reference` (+down from the surface) is what positions stations ([#431](https://github.com/Stalagmight/Stalagmight/issues/431)).

Round-trip caveats and sentinel collisions:

- **Ariane shot UUIDs**: preserved since [#423](https://github.com/Stalagmight/Stalagmight/issues/423)
  through two stages. In the parser, `foreign_shot_uuid` (`parsers/tml/mod.rs`)
  trims surrounding whitespace and rejects empty strings, values over 128 UTF-8
  bytes, and values with control or XML-invalid characters without coercing the
  value. In the import funnel, `claim_uuid` (`core/state/import_funnel.rs`,
  feeding `Shot::from_data`) rejects values over 128 characters, keeps the first
  occurrence of an intra-line duplicate while minting fresh ids for repeats, and
  re-mints ids already held by another line in the project
  (`reminted_shot_uuid_avoiding`; see [Shot UUIDs](ariane-export.md#shot-uuids)).
  A rejected uuid costs only that shot its foreign identity.
- **A `0.0` LRUD field is read as unmeasured, per field.** `lrud_opt`
  (`parsers/tml/mod.rs`) maps any of `Left`/`Right`/`Up`/`Down` whose `abs()` is
  under `f64::EPSILON` to `None`, independently of the other three - so
  `left=0, right=3` imports as `null/3`. This is the read half of an intended
  sentinel collision, not a loss of information the file had: the export writes
  `unwrap_or(0.0)` because Ariane's format has no null, so an unmeasured dimension
  and one measured as zero arrive identical. The consequence is that a measured
  zero does not survive a round trip through this app's own `.tml`/`.tmlu`; an
  unmeasured one does. The full argument, and the measured scale of it, is in
  [ariane-export.md](ariane-export.md#the-lrud-zeronull-collision).

- **The Inclination zero/null collision.** `Inclination`/`INC` has the same
  format-forced ambiguity as LRUD (above): Ariane has no null, so
  `pitch_to_inclination` (`export/tml.rs`) writes both `None` (never
  sighted) and `Some(0.0)` (genuinely level) as the same wire `0.0`. Unlike
  LRUD, though, a plain "0.0 means absent" read would fabricate data:
  `Validator::validate_shot`'s inclination/depth cross-check treats an absent
  pitch as nothing to check, but a `Some(0.0)` as a claim to verify against the
  shot's depth change, so reading every wire `0.0` back as `Some(0.0)` turned a
  clean round trip of a depth-only survey into a wall of fabricated
  `INCLINATION_DEPTH_MISMATCH` warnings ([#482](https://github.com/Stalagmight/Stalagmight/issues/482)).

  The importer (`parsers::tml::tml_pitch_in`) gates on the REAL condition
  rather than a proxy: it computes what the shot's own length and depth
  change imply the inclination should have been
  (`stalagmight_models::shot::implied_pitch_deg` - the SAME computation
  `core::validation` uses for its cross-check, extracted to one shared
  helper so the two cannot drift) and compares that against
  `DEFAULT_INCLINATION_DEPTH_DIFF_THRESHOLD`, the `ValidationConfig` default
  (not the user's live, editable config - the import mapping must be
  deterministic). A wire `0.0` whose implied pitch would have exceeded the
  threshold imports as `None`; one whose implied pitch is under the
  threshold - a near-level shot, where a recorded `Some(0.0)` would not have
  been flagged anyway - keeps `Some(0.0)`.

  Two losses are the deliberate, accepted cost of this rule, not bugs:
  - A GENUINELY recorded `Some(0.0)` pitch on a STEEP shot is erased to
    `None` by one round trip. The wire cannot tell it apart from an absent
    reading, and the mismatch warning it would have produced was never
    earnable back from a lossy `0.0` in the first place (pinned by
    `a_genuinely_recorded_zero_pitch_on_a_steep_shot_is_erased_by_one_round_trip`
    in `core/state/import_pipeline_tests.rs`).
  - Corrupt geometry - a wire `0.0` paired with a genuinely wrong depth or
    length that implies a steep pitch - imports silently, with no warning.
    No import-side rule can recover that warning without re-fabricating
    #482's false positives for every ordinary depth-only survey.

- **Leading and trailing whitespace is trimmed off every text field.** The reader does
  `e.unescape().unwrap_or_default().trim()` on every shot element's text
  (`parsers/tml/mod.rs:414`), which is what
  makes a pretty-printed `<Comment>\n  text\n</Comment>` from another tool read as `text` rather
  than as `text` with its indentation. The cost is that a comment which BEGINS or ENDS with
  whitespace does not round-trip: `"\tleading tab"` comes back as `"leading tab"`. A literal CR is
  lost twice over - XML 1.0 line-end handling normalises it to LF before the reader sees it, and
  then the trim removes it - so writing `&#13;` would not help either. Interior whitespace, and the
  U+200B shot-comment marker (not whitespace in Unicode terms), are unaffected. CSV export is
  lossless here by contrast; this is a property of the XML text format, not of the comment.
- **Per-shot surveyor / date survive exactly; per-shot colour as far as the
  line model allows.** People and dates are per-shot credit, so several
  teams over several days arrive as one line with each shot's own credit. A
  run is cut where the colour changes ([The trip cut](#the-trip-cut)); what a
  cut cannot express - a colour that changes across a CLOSURE or excluded shot,
  with no station seam to cut at - collapses to the run head's colour, and is
  counted on the receipt rather than dropped in silence ([#427](https://github.com/Stalagmight/Stalagmight/issues/427)).
- **Ariane 26.3's separate `XMLExplorer` / `XMLSurveyor` elements are read
  when non-empty** (#329). The survey behind #427 found them synthesized EMPTY on
  a resave of our own export, with the legacy combined `Explorer` still carrying
  the data - which is exactly the case that falls back to `Explorer`.
- **Dates parse strictly as `%Y-%m-%d`.** Any other spelling reads as no date at
  all, with nothing said (#427 records this; it is not yet fixed).

Structural:

- **A junction close to the 80% limit can split differently in a feet copy.** At a junction the passages with at least 80% of the longest one's length are candidates, and the straightest continues the line (`choose_continuation`, #412). Lengths are compared exactly, to the micrometre (#636), but Ariane writes two decimals, so the feet copy of a metric cave holds lengths up to 1.5 mm off per shot and can land on the other side of the limit. The same goes for which of two almost equally long entrances of one Ariane section comes first, and so is the line the placement applies to. The shots, the file's GPS reference and the declination do not depend on the split.
- Ariane's shape/cross-section geometry (`Shape`/`SH` elements) is not imported.
- The `Inclination` field is parsed and normalised to Stalagmight's positive-down pitch on import (`parsers::tml::inclination_to_pitch`), but station coordinates stay depth-based, so pitch never feeds the geometry - see [docs/inclination.md](inclination.md), which is canonical for the sign convention.
- A GPS reading places a line only from its first shot (or the START before it): the first imported line, and any line not connected to one already imported. The dialog can also apply the file's GPS reference to the first line (see [Placement](#placement-425)). A START tied to a station by a CLOSURE sets a [GPS fix](#gps-fixes) there. Every other reading is dropped.
