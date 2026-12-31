# Stalagmight - Cave Survey Processing Application

The living reference for the application: its data model, its user interface, and
the workflows they serve. Read this to find out what the app is and how it
behaves.

Where the code is the source of truth - the command enum, the survey model and
its file format, config keys, dependency versions - this document points at the
file rather than restating it, because a copy here rots silently.

---

## Table of Contents

1. [Overview](#1-overview)
2. [Requirements Summary](#2-requirements-summary)
3. [Glossary](#3-glossary)
4. [Data Model](#4-data-model)
5. [Architecture](#5-architecture)
6. [User Interface](#6-user-interface)
7. [Workflows](#7-workflows)
8. [Command System](#8-command-system)
9. [Configuration](#9-configuration)
10. [Settings Dialog](#10-settings-dialog)
11. [Accessibility](#11-accessibility)
12. [Internationalization](#12-internationalization)
13. [Performance](#13-performance)
14. [Error Handling](#14-error-handling)
15. [Testing](#15-testing)
16. [Logging](#16-logging)
17. [File Formats](#17-file-formats)
18. [Technical Stack](#18-technical-stack)
19. [Beyond the Current Scope](#19-beyond-the-current-scope)
- [Appendix A: Keyboard Shortcuts](#appendix-a-keyboard-shortcuts)
- [Appendix B: Validation Rules](#appendix-b-validation-rules)
- [Appendix C: Color Themes](#appendix-c-color-themes)

---

## SpeleoDB project workspace

The SpeleoDB workspace lives in the left dock's **SpeleoDB** tab (there is no
dedicated toolbar button or menu item). Survey opens on Sections and offers
Sections | SpeleoDB tabs in one left dock. Plan and Export keep the left dock
hidden unless the SpeleoDB tab was already selected and visible before leaving
Survey, or opened programmatically (for example from a SpeleoDB status or
push-failure banner); returning to Survey restores its previous tab. Tab navigation preserves map, selection,
section expansion, scroll and unfinished drafts, without changing lock ownership.
A local project's SpeleoDB tab contains a centered explanation of version history
and team collaboration and one Convert to a SpeleoDB project action. It opens the
creation form; confirmation saves and uploads, then downloads and opens the fresh
server version. The project becomes managed. Failed upload/download recovery keeps
that managed identity and pending work without creating duplicate server projects.
Signed-out users authenticate in Settings and return to their creation draft.
Publishing blocks the app with a centered progress indicator for up to 120 seconds.
After that limit the indicator expires, a timeout explanation appears, and the
dialog can be closed while the original request finishes; duplicate submission
remains disabled.

The dock retains resize/pin/hover behavior, reuses Sections' saved width with a
230px minimum (`LEFT_WORKSPACE_MIN_WIDTH`) within the 400px maximum, and floats
at constrained widths. Programmatic opening focuses the selected tab and exits
fullscreen table mode while preserving table state.

The persistent project header and everyday Save Changes, Switch to Read Only Mode/Resume editing, Reload Project
and web controls sit above an expandable Revision History section. Close Project sits below Reload Project and returns
to the project listing after unsaved-work confirmation and lock release. Account and
connection forms live exclusively in application Settings. Local settings retains
validation and elevation editing; linked project names remain server-managed. Home retains its entry points. The
project-editor SpeleoDB menus, remote settings dialog and undo-menu revision
controls are replaced by workspace navigation. Critical access, lock-loss,
upload-failure and unuploaded-work indicators remain visible outside the tab.

Remote opening automatically attempts lock acquisition and reconciliation. No
explicit editing-without-a-lock feature exists. Offline opening stays read-only;
transient disconnection after acquisition permits local editing. An open opens the
cached copy offline only when its download got no reply at all: the connection could
not be made, the name did not resolve, the time ran out, or the connection was lost
before the whole reply arrived. A reply from the server (a refusal, an invalid
download, one that is not HTTP) and a TLS failure never open it (F1); a refusal of
a JSON read whose body was cut short has lost its status and counts as a lost
reply. Such an offline copy opens read-only and takes no lock by itself; Start
editing does that once the user asks. While SpeleoDB cannot be reached the
SpeleoDB tab says the project is offline and what the last lock scan saw, not
"Ready for editing"; a copy SpeleoDB has a newer revision of says so in the tab
for as long as that is known, and Start Editing downloads that revision before it
starts editing (or, over un-uploaded work, raises the divergence prompt). A Start
Editing that fails says why in the words of its cause, and, when its lock request
may have reached SpeleoDB without anything confirming it, that the lock is handed
back at Close; on a project already open its notice is titled "Still read-only".
A lock request whose connection could not be made, or whose server name did not
resolve, never left the computer and leaves nothing behind. Confirmed lock
loss, permission loss or sign-out closes the editing gate. Backend direct mutation
and upload calls enforce the same ownership requirements.

Explicit Save, its shortcut and Save Changes share a dispatcher: local Save for
local projects; for linked projects that can upload right now (editing with
write access while signed in), the upload dialog; and when upload is unavailable
(not holding the lock, signed out, locked by another user, or lacking write
access), a local save first so work is never left discard-only - followed by
the upload dialog to acquire and upload if the lock can be taken, or a warning
toast explaining why the work stayed on this computer (in which case Save and
Close proceeds to close). Upload needs a description, local save and fresh server ownership
verification; ordinary upload keeps the lock. Clean projects do not upload empty
revisions. Unuploaded changes are decided by content: a copy holding exactly the
survey of the revision it is based on has none, whatever its mark says (an edit lost
in a crash or closed with Don't save, or taken back and saved), and from its next
open on opens, updates and closes as a clean copy (the Don't-save close itself
still keeps the write lock, since the session was dirty when it closed; the next
open resumes it). After an upload whose answer was lost (it may have landed) the
mark stands until an upload is confirmed, and so it does after any edit by a
program that does not keep the digest of the base's survey. Every upload (Save Changes, Done and the close, quit and
sign-out uploads) first checks that SpeleoDB's latest revision is still the copy's
base, or moved only by this session's own upload whose answer was lost; any other
revision there - including one from another session of the same account, which
holds the same per-account lock - uploads nothing and raises the divergence prompt.
Its "Take the SpeleoDB version" replaces the copy with SpeleoDB's latest revision
and releases nothing (the lock is the account's, and the other session may be
editing under it): an editing session goes on editing that revision, a read-only
one stays read-only. The held-lock prompt at sign-in says that a lock this account
holds may be Stalagmight open on another computer with this account, keeps Not now
as its default and offers "Release anyway"; a lock this computer cannot have taken
(no claim of this run, no copy, no recent file linked) is labelled "Held by this
account, not by this computer", and signing out leaves such a lock alone. The home
screen uses the same words for the same lock ("You are editing" only for a lock this
run claims), opening such a project opens it read-only with a notice instead of
taking the lock over (Resume editing then edits it here too), and Disconnect hands
back only the locks this run claims: any other lock of the account over a copy here
is listed with a "Release anyway" box and left held unless it is ticked. A sign-out
or account switch asks every question first and hands back, uploads or discards only
after the last one, so Cancel always leaves the locks and the work as they were. A session whose lock another session
of the account handed back says "Editing stopped" at its next status refresh.
An upload that landed on top of a revision pushed between that check and the upload
names it on a banner of its own that stays until dismissed (it stays in the
Revision History), and every close that ran the upload (the exit and sign-out
prompts, Save and Close, the older-version confirmation) stops so the banner is
read. Autosave and autosave retry remain local-only. On the upload path, Save
and Close closes only after confirmed upload and release, with no newer
unuploaded changes (when upload is unavailable, the local-fallback save above
allows Save and Close to close without uploading). For plain Close, project
switches, and Quit: a clean session hands the lock back automatically
(holder-checked); when the lock is held over un-uploaded work (unsaved edits or
saved un-uploaded edits), the in-app exit prompt offers Upload, Keep the lock
(saving unsaved edits locally), Discard (removing the local copy and releasing
the lock), or Cancel; without the lock, unsaved survey edits get the
unsaved-changes prompt (Save on this computer / Discard / Cancel) and unsent
SpeleoDB form drafts (including an active upload description, though not one
parked with Resolve now) are asked about first, in-app, as is a paste still held
in a survey table (7.6). A release that fails or is uncertain never
leaves silently: Close, project switches and Quit stay put and ask "Couldn't hand
back the lock" (Retry / Close and keep the lock / Cancel), saying what went wrong in
the words of its cause, never the raw network diagnostic. Dirtiness is independent of validity.
Switch to read-only refuses unsaved or unuploaded changes, with Save Changes guidance.
Reload requires explicit Discard changes / Cancel for pending work, preserves mode,
and never acquires a lock. Historical checkouts return to the live server version.
Start Editing is the only acquisition/reconciliation flow; fresh revision topology
is checked after acquisition. Status refresh cannot enable editing. Failed downloads,
validation, stale sessions and newer edits preserve the current project.
See [SpeleoDB](SpeleoDB.md) and [Saving](saving.md) for failure and recovery rules.

## 1. Overview

### 1.1 Purpose

Stalagmight is a desktop application for processing underwater cave survey data. It provides tools to import, visualize, edit, and export cave survey data collected by cave divers using MNemo devices or manual methods.

### 1.2 Target Users

- Experienced cave divers with survey training
- Non-technical users who need intuitive workflows
- Power users who want advanced configuration options

### 1.3 Design Principles

1. **Offline-first**: Must work without internet connection. Privacy-conscious users are suspicious of network access.
2. **Performance**: Smooth rendering of large surveys (500km+ passages, 100,000+ line segments).
3. **Ease of use**: Self-guiding workflows, no tutorial needed for basic operations.
4. **AI-friendly**: Documentation and code structure optimized for AI-assisted development and support.
5. **Config-driven**: All defaults, thresholds, and display options in editable config file.

### 1.4 Scope

**Shipped:**
- Import: DMP (MNemo devices), Walls (experimental), Compass, Ariane `.tml`/`.tmlu`, GPX - see `src-tauri/crates/parsers/src/parsers/`
- Reading an MNemo v2 directly over USB into the DMP import (desktop only, read-only on the device) - see [dmp-import.md](dmp-import.md#reading-the-device-over-usb-725)
- Manual data entry via a spreadsheet interface
- 2D plan-view map with satellite imagery
- Line management (create, edit, delete, merge)
- Jumps and reference shots for virtual survey connections
- Loop closure detection, plus the non-destructive Closures Computed View ([closures.md](closures.md))
- Multi-project workspace (Global View)
- Export: PNG, SVG, PDF (map images), CSV, JSON, Ariane `.tml` (data)
- Dive and gas planning as the Plan workspace mode, persisted to a `.plnx` sidecar
- SpeleoDB integration - remote project hand-off; see [the native-file and lock contract](SpeleoDB.md) for Save + Push, local autosave, automatic-release exits and access verification
- Project storage in a canonical JSON `.stalx` ([file-format.md](file-format.md)), older SQLite files upgraded on their first save; undo/redo with persistence
- An Android tablet build, sideload-only and not in CI, with partial touch
  support ([touch-support.md](touch-support.md))

**Not built:**
- 3D visualization
- Web version
- MNemo device communication over WiFi, and writing to the device
- LRUD passage-wall rendering on the map

In-flight work lives in the GitHub issue tracker rather than a list here
(examples in section 19).

---

## 2. Requirements Summary

### 2.1 Target Audience
- **Beta testers only** - Not general public release
- Experienced cave divers with survey training
- Technical users comfortable with early software

### 2.2 Scale Requirements
| Metric | Target |
|--------|--------|
| Maximum shots per project | 10,000 |
| Maximum shots per line | < 100 (typical) |
| Maximum lines | 200 (50-200 optimized) |
| Startup time | < 3 seconds |
| Map rendering | 30 FPS minimum |

### 2.3 Platform Support
Desktop platforms have equal priority:
- Linux (primary development)
- Windows
- macOS

There is also an Android tablet build, but it is sideload-only and no CI job
builds or exercises it. Touch input runs alongside the unchanged mouse/keyboard
controls, and is partial and untested - see
[touch-support.md](touch-support.md) before relying on a gesture.

### 2.4 Accessibility
- **WCAG 2.1 AA compliance**
- Focus management with trap in modals
- Screen reader announcements via ARIA live regions
- Keyboard navigation for all features
- High-contrast theme infrastructure (full theme v2)

### 2.5 Internationalization
- **Infrastructure only** for v1.0
- react-i18next setup with English translations
- Locale-aware number/date formatting
- No additional languages in v1.0

### 2.6 Offline Support
- **Required**: Tile caching for satellite imagery
- Auto-cache viewed tiles
- Configurable cache size (default 500 MB)
- Graceful offline degradation

### 2.7 GPS Coordinate Formats
All formats required:
- Decimal Degrees (DD)
- Degrees Minutes Seconds (DMS)
- Degrees Decimal Minutes (DDM)
- UTM
- MGRS
- Plus Codes
- What3words

MGRS and What3words are recognized and validated but not converted to
coordinates: MGRS needs a dedicated conversion library and What3words an API,
so both return an explanatory error pointing at the offline formats
(`src/utils/gps.ts`).

### 2.8 Testing Requirements
- **80% code coverage** target
- Rust unit and integration tests for the backend
- vitest for TypeScript unit and component tests
- Playwright E2E against mocked IPC: a fast `@smoke` tier on pushes that can affect it (the workflow's `paths-ignore` skips docs-only, Rust-only, and legacy-suite-only changes), the full suite nightly
- The agent harness (`e2e/agent/`) drives the real Tauri app: journeys, stress scenarios, and fuzz tiers, on demand and per release candidate

See [TESTING.md](TESTING.md) for the tiers and which one a test belongs in, and
[testing-recipes.md](testing-recipes.md) for the commands.

### 2.9 Settings
- Global settings in the Settings dialog, plus a per-project subset (project name,
  validation thresholds) stored in the `.stalx`
- Changes are staged and applied on Save, not live (section 10.4)
- Reset to defaults per category

### 2.10 Updates & Telemetry
- In-app updates from manifests on GitHub, on one of two tracks chosen in
  Settings: **Stable** (final releases only, the default) or **Beta** (release
  candidates, then the final they lead to). A build from a release candidate starts
  on Beta. The retired Weekly track's setting is read as Beta. See
  [releasing.md](releasing.md#updater-manifests)
  - **Trust:** the manifest is fetched over https together with its signature,
    `<manifest>.sig`, and the update it offers is used only once that signature
    verifies against the public key built into the running app and names that
    manifest's file. A missing or wrong signature fails the check like a network
    error and is logged, so an edited manifest cannot relabel an older signed
    build as newer, nor can one track's manifest stand in for another's. An older
    signed manifest of the same track can still be served again; it cannot
    downgrade an install, which only takes a strictly newer version, but it can
    hold a newer release back. The bundle it points at is minisign-verified
    against the same key before anything installs it.
  - **When it checks:** about 10 seconds after launch, then every 4 hours while the
    app is open (a 5-minute timer compares wall-clock time, so a machine waking from
    sleep catches up within minutes), when About's "Check for updates" is pressed,
    and whenever the update track is switched. The 4-hour check is skipped while an
    update is downloading or downloaded, so a download in hand is not re-checked
    until the app restarts.
  - **"Update automatically"** (Settings > General > Updates, on by default): an
    update a check finds downloads straight away. From a launch, 4-hour or
    track-switch check there is no banner until it is ready (a failed download then
    shows the banner's Download); from About's check the banner shows progress.
    Turned off, no automatic checks run, and a download a check started that has not
    installed yet is cancelled (#645); one the user started with Download is kept.
    About's check and a track switch still check, and the banner then offers
    Download, which waits for a click.
  - **Installing:** on macOS and Linux a downloaded update installs when the app
    quits, after the usual quit guards, so the next launch runs it. The banner says
    "Stalagmight X will be installed when you quit" and offers "Restart now". Nothing
    restarts the app on its own. Two cases show "Restart to update" instead:
    Windows (the updater's NSIS installer always relaunches the app, so installing
    on quit would reopen the window the user just closed) and a Mac whose app folder
    the user cannot write to (the install would raise an administrator prompt after
    the window had closed).
  - **Restarting** to update goes through the same quit guards as any other quit,
    with one difference: a SpeleoDB project holding the write lock over work
    SpeleoDB has not seen is not asked the exit question. It keeps the lock, saves
    unsaved edits, and restarts. A restart while a SpeleoDB transfer is running
    waits for it, like a quit: "Keep Stalagmight open" calls the restart off, and
    "Quit now" cuts the transfer. A transfer that starts after the wait has passed
    makes the backend refuse the restart with a toast, keeping the download.
  - **"Hide"** on the banner hides it for that version for the rest of the session.
    About's "Check for updates" brings it back, and a newer version shows again.
    Where updates install on quit, a hidden, downloaded update still does.
  - **Packages that cannot update themselves:** the updater replaces an AppImage,
    an NSIS-installed Windows app, or a macOS `.app` (Apple silicon, the only macOS
    build released). A copy installed from a `.deb`, `.rpm` or `.msi` is never
    offered an update: its check fails before reading the manifest, automatic
    checks stay silent, and About says "Could not check for updates" without
    giving the reason.
  - **Not installed yet (macOS):** opened straight from its disk image, or by macOS
    from a temporary copy (App Translocation, a downloaded app that was never moved),
    the app cannot be replaced either. No check reads the manifest, About says to move
    Stalagmight to Applications, and a banner says the same from launch until it is
    dismissed; it returns at the next launch while the app still runs from there.
  - **Development builds** do not update themselves. A debug build checks,
    downloads and installs only when `STALAGMIGHT_UPDATE_URL` names a manifest
    (#644; see [releasing.md](releasing.md#local-end-to-end-updater-test)).
- Opt-in telemetry only
- No external network calls except tile servers, SpeleoDB sync, the update check, and opt-in telemetry

### 2.11 Recovery
- Auto-save only (no crash recovery dialog)
- Debounced auto-save on a frontend timer, `general.auto_save_interval_seconds` (default 30) - see [saving.md](saving.md)
- Every project file is validated on open (and before every save); a damaged one is refused with the recovery options (14.4)

---

## 3. Glossary

| Term | Definition |
|------|------------|
| **Shot** | A single survey measurement between two stations. Contains azimuth, length, depth, and optionally LRUD. |
| **Station** | A point in the cave where a shot measurement is taken. Tied to cave line at physical markers. An entity with a project-unique Station ID; a shot runs from one station to the next. |
| **Line** | A group of consecutive shots collected during a single survey session; a continuous run of stations joined by shots (a chain: its start station, then the station each shot ends at). Has metadata (name, colour, direction, quality, azimuth reference); who surveyed it and when is recorded per shot. Called a Section before the rename: an old SQLite `.stalx` stores lines in its `sections` table (see [Persisted names](saving.md#persisted-names)). |
| **Junction** | A station on two or more lines - what merging two stations makes. It is one station: one Station ID, one comment, one position, shown once per line it is on, every line showing the station the merge kept. The other stations are archived in it with their own name and comment, and Detach Line from Station brings each back (kept and archived stations, plan 2026-11-23). |
| **Section** | A named, coloured grouping of lines - a region of the cave such as "Upper level" (#327). Each line belongs to at most one Section; a line in none is unassigned. Section names are unique in a project. Not to be confused with the old name of a Line: in code a Section is `Section` / `SectionId` / `Project::sections`, serialized as `cave_section_id` on the wire and in the `sections` member of the version 2 file. |
| **Placement** | Where a piece of the survey that holds no zero datum sits: one of its stations at a local (x, y) position. |
| **Sections panel** | The left-dock tab that lists the project's lines, grouped under their Sections (unassigned lines listed separately). It keeps its name. |
| **Virtual Shot** | A shot that is not a permanent surveyed leg. Since #27 it is one of two kinds, and the distinction drives gas and penetration. |
| **Jump** | A virtual shot a diver **swims**: a shortcut between two mainlines. Counts toward gas (at `jump_rmv_multiplier`) and penetration. Drawn faded. |
| **Reference Shot** | A virtual shot that is **not swimmable**: a tape tie or backsight used to connect lines that aren't physically connected yet. Excluded from gas, penetration and route distance unless `gas.include_reference_legs` is on. Always excluded from survey length, since it repeats passage already surveyed (#689). Drawn fainter than a jump. |
| **Zero Datum** | A station with GPS coordinates assigned. The fixed reference point for the coordinate system. |
| **LRUD** | Left, Right, Up, Down - passage dimension measurements at a station. |
| **Loop Closure** | When two survey paths meet at the same physical point, creating a loop. |
| **Closure Error** | The discrepancy between expected and actual positions when a loop closes. Expressed as percentage. |
| **DMP File** | Binary file format from MNemo device containing survey data. |
| **Cave System** | A complete cave survey project. One cave system per project file. |
| **Global View** | Application view showing all cave systems on a map. |
| **Single System View** | Application view for editing a specific cave system. |

---

## 4. Data Model

The survey is a **station graph**: stations are entities with stable ids, a
line is a chain of stations joined by shots, and a station on two or more lines
is a junction. The file stores observations and user decisions only; every
position, misclosure, alignment and datum role is derived. The model is
`models::survey` ([survey-model.md](survey-model.md)); its file is the `.stalx`
version 2 ([file-format.md](file-format.md)); the design and every deviation
from it is [the station-graph plan](plans/2026-11-20_station-graph-model.md),
and which station a junction or a loop closure shows is [the kept-stations
plan](plans/2026-11-23_kept-stations.md) ("RS").

### 4.1 Entity Hierarchy

```
Project (Cave System)
├── Metadata
│   ├── name: String
│   ├── location: Option<String>
│   ├── created_at: DateTime (the nanosecond instant round-trips; a .plnx matches it)
│   └── modified_at: DateTime
├── Stations{}   (by StationId, ascending)
│   ├── id: StationId (u32, project-unique, never reused: the Station ID, shown)
│   ├── name: String (shown on every line through it, unless a loop closure archives it; unique among each line's own stations, 4.2)
│   ├── comment: Option<String>
│   ├── external: Option<String> (an imported identity, attribute only)
│   └── archived: [{ id, name, comment, external, into, lines }] (the stations merges archived here, shown nowhere; lines = the lines whose own station it was; into = the archived station it is inside, unset: directly in this one)
├── Lines[]   (display order = list order)
│   ├── id: u32 (internal, immutable, never shown)
│   ├── name: Option<String> (every line the app makes has one, unique in the project; seeded `Line N`)
│   ├── color, direction, quality, azimuth_reference: Option<AzimuthReference>
│   ├── section_id: Option<SectionId> (its Section)
│   ├── legacy_surveyor / legacy_date (the line-level credit fallback; credit is per shot)
│   ├── start: StationId (station 0)
│   ├── hand_moves: {StationId -> [x, y, z]} (legacy, migrated files only)
│   └── Shots[]   (shot i runs from station i to station i+1)
│       ├── id: u32 (internal session handle, never shown, never persisted)
│       ├── uuid: String (persistent identity, required, unique across the project)
│       ├── to: StationId (the station it ends at; it starts at the previous shot's `to`, or `start`)
│       ├── azimuth_in / azimuth_out: f64 (degrees, 0-360)
│       ├── length: f64 (meters)
│       ├── depth_in / depth_out: f64 (meters)
│       ├── pitch_in / pitch_out: Option<f64> (degrees, -90 to 90, +down)
│       ├── left / right / up / down: Option<f64> (meters)
│       ├── comment: Option<String>
│       ├── kind: ShotKind (Normal | Jump | Reference)
│       ├── marker_index: Option<u32>
│       ├── temperature: Option<f64> (celsius)
│       └── credit: surveyors, explorers, date (per shot)
├── Datums[]   (list order is semantic: frame, roles)
│   ├── station: StationId
│   ├── via: Option<LineId> (the line whose slot it was set on)
│   ├── gps: GpsCoordinates, accuracy_m: Option<f64>, entrance: Option<bool>
│   └── correction: Option<[x, y]> (maintained, see 4.3)
├── Placements[]   (one per datum-less piece: { station, x, y })
├── LoopClosures[]   (list order kept)
│   ├── id: ClosureId (u64, never reused)
│   ├── a, b: StationId, with a_via / b_via: Option<LineId>
│   ├── strategy: Batch | LeastSquaresWeighted | Move | Tie (legacy) | deferred legacy strategies
│   └── archived: Option<a | b> (the loop end: that end shows the other, kept end; unset: both keep their names)
├── Sections[]   (named groupings of lines, panel order)
│   ├── id: SectionId (u32)
│   ├── name: String (project-unique, never empty)
│   └── color: String (#rgb / #rrggbb)
├── Settings (travel with the file)
│   ├── validation: ValidationConfig
│   ├── surface_elevation: Option<f64>
│   └── default_azimuth_reference: Option<AzimuthReference>
├── imported_file_hashes / imported_line_hashes (re-import de-duplication)
└── Counters: next_station_id, next_closure_id, next_section_id (next line id is derived: max + 1)
```

A **slot** `StationRef { line_id, station_index }` - "the i-th station along line
L" - is the address the IPC, the frontend and the data table use; it is derived
from the chain and resolved to a `StationId` at the command boundary. The
frontend's per-slot `Station` (coordinates, `id`, `name`, `comment`,
`is_zero_datum`, `gps_coordinates`, `merged_with` = the other slots of the same
station, `closures_with` = direct and transitive closure relationships,
`archived` = the station's archived stations, `shown` = on a foreign slot or a
loop end only, the Station ID it shows, its home line and whether it is a loop end) is
derived for every slot; a junction's slots share its id, its shown name and
comment, and its archived stations.

What the file holds besides the survey: the SpeleoDB link (`speleodb`), the
per-machine state (`local`: display toggles such as `hiddenSections`, the
SpeleoDB sync state), the ignored warnings, and the undo history. See
[file-format.md](file-format.md) and [saving.md](saving.md).

**Invariants** (`Project::validate`, checked after every edit, on every load and
before every save; plan section 2): ids unique and every reference resolves;
every line is a simple chain (no station twice on one line); every station is on
a line; the shots form a **forest** (no cycle without an explicit loop closure:
what was the merge-forest rule is now structural); every connected piece has
exactly one anchor (its first datum, else exactly one `Placement`); a closure
joins two different stations, and two pieces only when both are placed by a
datum; on every line, the line's own stations have different names (N8, 4.2);
archived stations and closure archives keep the kept-stations invariants (A1 to
A6, C1, C2: [survey-model.md](survey-model.md)); counters above every id,
archived ids included; numbers finite. An edit that would break one is rolled
back and refused; a save refuses to write an invalid model; a file that breaks
one is refused with the repair offer.

#### Sections (groupings of lines, #327)

A Section groups lines for the Sections panel and the map; it holds no survey
data and changes no geometry or statistics. Rules:

- **Membership**: at most one Section per line. A Split Line Here, and the
  tail a delete-and-split creates, stay in the line's Section; Combine Lines
  keeps the kept line's; a deleted line takes its membership with it (undo
  puts it back). A line created through New Line can go straight into a Section
  (`create_line`'s `caveSectionId`); **Add Line to Section...** in the header's
  menu opens the form with it filled in, and nothing else picks one.
- **Names**: unique in the project, compared exactly after trimming, never
  empty, at most 200 characters. A name the user types that is taken is refused
  ("There is already a section named ..."); automatic paths (imports, Add / Merge)
  make it unique with ` (2)`, ` (3)`, ...
- **Commands** (each one undo step, through the read-only gate):
  `create_cave_section` (name, colour, optional lines - "New Section" from a
  selection), `update_cave_section` (rename and/or recolour),
  `delete_cave_section` (its lines become unassigned; undo restores the Section at
  its place in the list with every membership), `move_lines_to_cave_section`
  (into a Section, or out of any), `apply_cave_section_color` (every line of the
  Section takes its colour). History labels name the Section: `Create section
  "Upper level"`, `Move 3 lines to section "Upper level"`, `Delete section
  "Upper level"`.
- **Show/hide** is a view setting, not an edit: the `hiddenSections` display
  setting (a JSON array of Section ids), saved like the other display toggles,
  never undone, and not pushed to SpeleoDB. Hidden lines still count in the
  statistics.
- **Auto-grouping on import**: Ariane - the lines one Ariane section name fanned
  out into (`X`, `X (branch 2)`, `X (trip 2)`) join a Section `X` when there are
  two or more of them; Compass - the lines of a survey that produced two or more
  lines join a Section named after the survey; Walls - every line of a survey
  with a non-empty segment path joins a Section named after the segment's last
  level (the whole path when two segments of the import end in the same level).
  An import into a project that already has a Section of that name joins it.
- **Add .stalx / Merge projects** append the source's Sections with fresh ids and
  deduped names; the copied lines keep their membership.

In code a Line is `Line` / `LineId` / `Project::lines`, and a Section is
`Section` / `SectionId` / `Project::sections`; the version 2 file uses the same
words (`lines`, `sections`). The command and wire names keep `cave_section`
(`create_cave_section`, `cave_section_id`). A legacy SQLite file called the
lines `sections` and the Sections `cave_sections`; only the frozen reader reads
it (see [Persisted names](saving.md#persisted-names)).

### 4.2 Station Identification

The user identifies a station by its **name** and its **Station ID**, a line
by its **name**, and a shot by its two stations. The positional handles the
code addresses them with (`line_id`, the shot id, the slot `StationRef =
line_id:station_index`) are internal and are never shown.

| Thing | Identity the user sees | Unique within | Example |
|-------|------------------------|---------------|---------|
| Line | name | the project | `Main Line` |
| Station | name | the stations each line shows as its own | `17`, `4a`, `A3` |
| Station | Station ID (integer) | the project | `512` |
| Station, with its line | `line / name` | the project | `Main Line / 17` |
| Shot | `from → to` | its line | `4 → 5`, with its line `Main Line: 4 → 5` |

A station IS its Station ID: the id is the entity's key, so it stays with the
physical station through every insert, delete, reverse, split and combine with
no bookkeeping. A station shows ONE identity on every line through it: its
Station ID, name, comment and external id. A **junction** (a station on two or
more lines, what a merge made) shows its **kept** station on every line: a
merge keeps one of its two stations (Merge Stations asks which) and
**archives** the other in the junction, whole. An archived station keeps its
own Station ID, name, comment and external id and the lines whose own station
it was; it is shown nowhere, and its name counts toward no uniqueness. A
station archived while it was a junction itself keeps the stations archived in
it inside it, so each archived station is directly in the junction or inside
another archived station. One that names no line any more is **history**: it
only reserves its Station ID, and nothing brings it back. A **loop closure**
may archive one of its ends the same way: that **loop end** shows the closure's
kept end (name, Station ID, comment) on every line through it, while it stays a
point of its own (position, datums, selection); Remove Closure shows its own
station again. Shot UUIDs are unique across the whole project: an import, merge
or Add that brings an id the project already holds renames the newcomer's copy
to a derived id (see [ariane-export.md](ariane-export.md#shot-uuids)).

**Native and foreign slots.** A line through a station that no archived station
of it names is a **native line** of the station, and a slot there whose station
no closure archives is a **native slot**: the line shows its own station. On a
**foreign slot** (an archived station names the line: the line's own station
was not kept) the line shows the kept station in the colour of that
station's **home line**, its first native line in line order: its pill takes
that line's colour and names it ("Main: 12", RS-OWNERSHIP), with a small
**home dot** in that colour raised right after its name (RS-LEADDOT); a loop
end shows the kept end in its kept end's home-line colour, with its home dot
when that is another line, and no loop mark: its tooltip says it is a loop
end and a screen reader reads "loop end" (RS-NODOTS). A shot with such an
end is two-tone, blending across the arrow: the half holding that end in its
home line's colour, the end's home dot on it (its tooltip "Belongs to
Main"), the arrow in the blend between the two colours. Plain text names them `Side / 12 (Main)` and
`Main / 12 (loop end on Side)`. Split Line Here keeps the split station native
on both halves, or, when an archived station names the line there, that
station names the second half too.

**Uniqueness and normalization.** Every line has a non-empty name, unique in
the project; every station has a Station ID. On each line, the native slots
show different stations by different names (invariant N8). Foreign slots and
loop ends count toward no uniqueness: with Main / 12 kept at Branch's start,
Branch shows Main's `12` there (a Main-coloured pill) and keeps its own station `12` further along
(CSV and JSON exports tell them apart by Station ID). **Rule K** picks the
station kept where no one chooses, and is the dialogs' default (after Merge's
preference for the one station holding a datum): the one on the longest line
(its length as line details measure it), ties to the lowest Station ID.
**Rule L** settles a name an operation makes two native slots of a line show
for two stations: the station shown on fewer lines (foreign slots and loop ends
counted) takes the letter suffix below (`5` -> `5a`), free on every line it is
native on; on a tie, the one new on the line by its own name, then the higher
Station ID. A station shown on more lines is never lettered for one on fewer,
and chain order never decides. Merge Stations, Detach Line from Station and
Remove Closure list each collision their operation makes (a merge rarely: the
lines that show its kept station anew show it through foreign slots; creating a
loop closure never) with two answers, lettering one station or the other, and
refuse one left unanswered; every path without a dialog letters by rule L and
names each letter in its notice (an import in its receipt). The answers follow
the station-name rules. An answer may rename only a station of one of the
operation's own collisions: a rename naming any other station is refused and
changes nothing, so an operation that makes no collision (creating a loop
closure among them) takes no rename. A letter the operation offers is taken
exactly as offered (a station named ` 5` is offered ` 5a`, free on its lines);
any other name is trimmed, and refused when it is empty or holds a control or
invisible formatting character, as Edit Station refuses it. A rename addresses
the identity the slot shows, so every line showing it shows the new name
(through a foreign slot or a loop end that is the kept station, and the data
table or Edit Station first says whose station it is); it is refused when a
native slot of a line the renamed station is native on shows another station by
the new name. Imports and the edits that create stations keep names unique with
the letter-suffix rule below; Combine Lines plans its prefixes on the names the
lines show natively.

**Detach and restore.** Detach Line from Station on a line an archived station
names gives back, whole, the archived station directly in the junction that is,
or holds, the one naming the line: its Station ID, name, comment and external
id, on every line it or a station inside it names (they come off together), the
stations inside it staying inside it. Detaching the junction's only native
line, when every other line is named by an archived station, keeps the junction
(Station ID, name, comment) on that line and gives the other lines one station
back, the archived station the dialog picks (by default rule K over the lines
it and the stations inside it name), with the other archived stations inside
it. Detaching a native
line beside another native line (Split Line Here, a line started there, an
import join) gives it a new station with the junction's own name and no
comment. Likewise an edit (a delete of a shot, range or line) that leaves a
station with no native line gives it the identity of the archived station
directly in it that names the lines left, itself or through a station inside it
(rule K among several), its datums, closure ends, placement and hand moves
following; the old identity becomes history, and its comment and external id
move to the restored station when that one has none (the delete's confirm names
a comment this hides; Undo restores it exactly).

**Conversion.** Converting a legacy SQLite `.stalx` file (written by pre-v2
builds, such as the SQLite 0.6.0 era captured in `crates/legacy`), and opening
a version 2 file an earlier build wrote (its `requires` lacks `archived-stations`), keep at each junction
the station on its longest line (rule K) and archive the others; each loop
closure archives the end rule K does not keep when no other closure archives
that end and no chain of closure archives would loop, else none; rule L settles
a name two native slots now show. The conversion notice lists, by line, each
slot now shown as another station ("Side / 0 is now shown as Main / 12"), each
letter, each hidden comment and each loop closure that keeps both names (more
than three are counted and listed behind Details), and says Detach Line from
Station or Remove Closure brings each back. An unnamed line is seeded `Line 1`,
`Line 2`, ... (smallest free number, in line order); a repeated line name gets
` (2)`, ` (3)`, ... on the later line. Station IDs come from `next_station_id`
and are never reused within a timeline, an archived station's included (an
undo leaves the counter standing).

**Naming a new station.** An edit that creates a station names it:

- **End** (a shot appended at the end of a line): the previous station's name
  plus one - `5` -> `6`, `A3` -> `A4`, `007` -> `008` - incremented while taken;
  a previous name with no trailing number gives the line's next free integer
  (one above its highest all-digit name, `0` when there is none).
- **Mid** (Insert Shot after/before inside a line, Insert Station on a shot,
  split shot at distance): the previous station's name plus the first free
  lowercase suffix, `a`..`z`, then `aa`..`zz`, `aaa`, ... - after `2` -> `2a`,
  again -> `2b` (giving `2 - 2b - 2a - 3`); Insert Station on `4 → 5` -> `4a`.
  A name with a digit takes the suffix directly (`2a` -> `2aa`, `A3` ->
  `A3a`); a name with no ASCII digit takes it after a hyphen, so a word does
  not run into its letter: after `Junction` -> `Junction-a`, then
  `Junction-b`.
- **Prepend** (Add Shot Before at the start): the next free number of the old
  first station's prefix family - `0 1 .. 6` -> `7`, `A0 .. A3` -> `A4`.
- **Imports**: a line whose file names some stations (or rows the user added in
  an import wizard) gets the rest by the same rules - a run after the last
  named station continues it (End), a run between two named stations takes Mid
  suffixes of the station before it, a run before the first named station takes
  Prepend names going backwards; a line with no name at all is seeded.
- **Split Line Here** at a station: both halves pass the one station, which
  becomes a junction; it keeps its name, Station ID and comment. Nothing is
  minted.

A name is free only when no station of any line the new station is on holds
it: a station created on a line that also passes a junction is checked
against the junction's other lines too.

**Combine Lines.** The joined line must keep its names unique, and it renames
stations only when it has to. The two lines are prefixed when

- a name the other line shows natively (its join station aside - the joined
  station is the kept line's, 7.11) is also a name the kept line shows
  natively: a real **collision** (a dotted junction or a loop end neither
  causes nor takes a prefix); or
- the kept line has two or more **letter families** (it is the product of an
  earlier lettered combine; a letter family is the names starting with one
  ASCII capital directly followed by a digit, `A0`, `A3`, `B12a`) and the other
  line has none, so the other line continues the scheme.

When they are prefixed:

- a line that already has letter families keeps its names, except that the
  other line's families whose letter the kept line uses are re-lettered to the
  next free capital (the kept line goes first);
- a line with no letter family gets the first capital neither line uses as a
  family letter on its **number-led** names only (the first character an
  ASCII digit: `0`, `12`, `1a`) - the kept line first (`3` -> `A3`), then the
  other (`0` -> `B0`). A name that does not start with a digit (a custom
  `Junction` or `Sump`) keeps its name; a line with no number-led name spends
  no letter;
- a name of the other line (its join station aside) that still equals one of
  the kept line's after that - a custom name both lines hold, or a plain name
  of a lettered line - is made unique on the other line's copy by the Mid
  rule (`Sump` -> `Sump-a`, `7` -> `7a`); the kept line's copy keeps it.

So kept `0 1 2 3` + other `0 1 2` joined at kept `3` = other `0` gives
`A0 A1 A2 A3 B1 B2`, and a later combine of that line with `0 1` gives
`A0 .. A3 B1 B2 C1`. Kept `0 1 Junction Sump 4 .. 8` + other `0 1 Sump 3`
joined at kept `8` = other `0` gives `A0 A1 Junction Sump A4 .. A8 B1 Sump-a
B3`. Lines whose names do not collide keep every name: `0 1 2 3` + `3 4 5`
joined at `3` gives `0 1 2 3 4 5`; kept `0 .. 200` + other `A1 .. A9` keeps
both; a line imported as `E0 .. E10`, split at `E5` and combined back is
`E0 .. E10` again. A final pass letter-suffixes any repeat the prefixing could not prevent
(all 26 letters in use). The Combine Lines dialog says, for the line it shows
as kept, which stations will be renamed: each line's lettering by its first
and last lettered station (the other line's join station, which becomes the
joined station, left out), with how many are lettered and how many keep their
names when not all are, then the names made unique by the Mid rule one by one
(the first three, then a count): "Station names collide, so stations will be
renamed: Main 0..8 -> A0..A8 (7 renamed, 2 keep their names), Side 1..3 ->
B1..B3 (2 renamed), Side Sump -> Sump-a". It names the joined station by its
name after the combine.

**User edits.** Renaming a station (`SetStationName`, undoable) trims the
name and refuses an empty one or one that a native slot of any line the
renamed station is native on shows for another station (4.2; "Line X already
has a station named Y", naming the line where it is taken; the frontend checks
the same rule before sending, `stationRenameProblem`).
Renaming a station to the name it already has (after trimming) succeeds as a
no-op: no undo entry, no unsaved-changes flag. Renaming a line (Edit Line) or
creating one from the UI refuses an empty name or one another line holds ("A
line named X already exists"); so do the names a user gives the halves of
Split Line Here or a delete-and-split and the name of a combined line (the line
or lines being replaced are no collision). Automatic paths (imports, default
names) de-duplicate instead, renaming the line the operation made, never an
unrelated one. The backend and the dialogs, the data table and the Sections
panel (inline, before sending anything) also refuse a station, line or Section
name holding a control character or an invisible formatting character (the
left-to-right / right-to-left marks, the bidi embeddings, overrides and
isolates, the zero-width space and joiners, the BOM; `name_characters_refusal`
in the backend, `nameValidation.ts` in the UI), which can make a name read as
something it is not; visible separators such as ` / ` are fine. Names are
stored trimmed, and compared trimmed. A name that only differs from the current
one by surrounding spaces is no rename: nothing is sent.

**Labels.** The "Station IDs" map and image-export label draws the Station ID;
the "Station names" label draws the name (every station has one). The two are
exclusive. A junction is one station, so it draws exactly ONE label (the
labels group slots by Station ID), on its representative slot: one that is not
its line's first station if there is one, then one that is not its line's
last, ties broken by the line's order in the project and then by station
index; with names on, the label is the junction's shown name, the same on
every line. A loop end draws no label (name, Station ID or comment), on the map
or in the image export, though its point is drawn. The image export also counts
the two ends of an aligned loop closure as one point. The label keeps the
first-in-line rule (it always shows when any slot starts its line) and hides
with the shots only when every slot's marker would.

The undo history names lines, stations and shots by name (`Update shot Main
Line: 4 → 5`, `Merge Side / 1 into Main Line / 0 (keeps 0)`, `Delete line "Main
Line"`), worded when the edit was recorded, with the names before it (see
[undo-redo.md](undo-redo.md#name-resolution)).

A DMP import records each station's MNemo station number as its name (see
[dmp-import.md](dmp-import.md#station-names)); MNemo restarts at 0 in every
section, which per-line uniqueness allows.

A name can also be typed or replaced in place (the Data workspace's Name column,
`set_station_name` / `Command::SetStationName`). What is stored is cleaned the
way the display already cleans it: control and bidi-override characters are
dropped (a pasted tab or newline becomes a space), the text is trimmed and
clamped to 256 characters, and an empty or whitespace-only name removes it.
A name edit and a station comment edit are metadata only - they move nothing,
are undone as one step each, and can share one batch (one undo step) with shot
edits, as a multi-cell edit or find/replace does.

### 4.3 Coordinate System

- **Internal coordinates**: X (East), Y (North), Z (Depth) in meters
- **Origin**: the frame datum's station, or (0,0,0) if no GPS is assigned. The
  frame datum is the first datum in list order that resolves, so it is a
  **position in that list** rather than a property of any one datum.
- **Anchors**: every connected piece of the survey has exactly one anchor. A
  piece that holds a datum is placed by its first datum in list order (its
  **placement datum**) at `gps_to_local(gps, frame gps) + correction`; every
  later datum in it is a **GPS fix**, which places nothing and is pulled toward
  in the Closures Computed View. A piece with no datum has a `Placement`: one
  station at a stored local (x, y), where the user put the piece (an import's
  placement, Move Segment, Adjust Position).
- **Positions are derived**: each station is its piece's anchor plus the sum of
  shot vectors along the chain (`Project::raw_positions`, solver v1, plan 3.3).
  A junction is one station, so its lines can never drift apart. Depth (Z) is
  absolute: the mean of the depth readings at the station over every line
  through it and every station aligned closures tie to it.
- **What stays still on an edit** (plan 4.1): datum pieces stay on their datum;
  in a free piece the edited line's first station stays where it was; a merge
  moves the free piece onto the placed one (or, between two free pieces,
  `station_a`'s piece onto `station_b`; between two placed pieces the piece
  whose placement datum is later in the list moves, and that datum becomes a GPS
  fix); pieces cut off by a delete or a detach stay where they were, unless a
  GPS fix that becomes their placement datum places them on its GPS.
- **Frame changes** move nothing relative to anything else. Anything that
  makes a different datum first (removing the frame datum, deleting its station
  or its line) - or ADDS the first datum, which establishes the frame - would
  re-define what every local coordinate means. It does not: the whole survey is
  translated so the new frame station lands on local (0,0), every `Placement`
  with it, and every placement datum's `correction` is re-measured so each
  piece keeps its real-world place despite tangent-plane non-additivity
  (#469). A GPS edit of a placement datum clears its correction and places its
  piece on the new GPS; a new GPS on the frame datum's own station moves the
  other pieces by the change (#769). Corrections below 1e-9 m are not stored.
- **GPS coordinates**: WGS84 (latitude, longitude, depth reference)
- **Azimuth**: degrees (0-360), stored **as measured**. The stored number is
  never rotated: each line declares what its readings refer to
  (`Line::azimuth_reference` - magnetic / true / grid, the correction in
  degrees, and where that correction came from) and the correction is added
  when geometry is computed, by the one accessor
  (`Shot::average_azimuth_true`). A line with no reference resolves to the
  project default, and a project with no default means "nothing recorded",
  correction 0 (#438).
  - **Where the correction comes from, per importer.** Compass records the
    survey's `DECLINATION` alone: a UTM grid convergence in the file is
    reported as a warning and deliberately **not** applied, because the app's
    world frame is true north while Compass's display frame is the grid. Walls
    does the same: it resolves `Decl=` or a derived declination and warns about
    a `.REF` or `#Units Grid=` convergence without applying it. The one Walls
    difference is per **vector**, not per survey - a RECT vector's bearing is
    already true north in the file's Cartesian frame, so it takes no
    declination at all and its correction is 0. An Ariane `.tml` reads the
    file's `useMagneticAzimuth` flag; a georeferenced file carrying a survey
    date gets its declination from the bundled IGRF model, evaluated at the
    **earliest dated line's** date rather than today, so the same file
    always imports to the same geometry.
  - **Exporting to a format with only one north** (`AzimuthExport::decide`).
    Every bearing is rewritten to true north when the lines do not all
    agree, or when they agree on grid north - but only if every line's
    correction is on record. If any one is `Unknown`, nothing is rotated: the
    readings go out exactly as measured and the file declares magnetic. That
    declaration is reported as misdescribing whichever lines did carry a
    correction, except where the declared lines were uniformly magnetic, in
    which case it is simply true and nothing is reported. There is no refusal
    path.
- **Depth**: Positive values = below surface

#### GPS-to-Local Coordinate Transformation

When a zero datum is set with GPS coordinates, a coordinate transformation converts GPS (WGS84) to local ENU (East-North-Up) meters:

1. **Geodetic to ECEF**: Convert (lat, lon) to Earth-Centered Earth-Fixed coordinates
   - Uses WGS84 ellipsoid (semi-major axis a = 6,378,137m, eccentricity² = 0.00669437999014)
   - Altitude is always 0 (depth_reference is meters below surface, not ellipsoid height)

2. **ECEF to ENU**: Convert ECEF difference to local tangent plane coordinates
   - Origin is the frame datum's GPS position
   - East (+X) points east, North (+Y) points north
   - Up component is discarded (cave surveys use depth measurements)

3. **Result**: (east, north) offset in meters
   - Placement datums sit at these local X, Y coordinates plus their correction
   - All other stations are computed relative to their piece's anchor

The transformation is implemented in `src-tauri/crates/models/src/geo.rs` with:
- `geodetic_to_ecef(lat, lon, alt)` - WGS84 to ECEF
- `gps_to_local(gps, origin)` - Main entry point returning (east, north) meters

### 4.4 Computed Values

These are derived from the model, never stored, and recomputed after every edit
(memoised per project revision):

- Station coordinates (raw: from the anchors and the shot chain; Closures
  Computed View: the least-squares solve, [closures.md](closures.md))
- Merge pairs on the wire (each junction's first slot paired with each other
  slot), datum roles (placement datum or GPS fix), entrance defaults
- Loop closure figures: misclosure, path length along shots, error percentage,
  and whether a snap is aligned
- Frozen shots, rigid groups, anchored lines, immovable stations
- Line statistics (total length, depth range, shot count). Total length
  sums permanent and jump shots only: a reference shot repeats passage already
  surveyed, so counting it would double-count (#689). Shot count includes every
  shot.
- Penetration distance (maximum line distance from the nearest entrance zero
  datum; a GPS fix mid-passage is not an entrance unless ticked as one, #741)

### 4.5 What changed with the station graph

Declared behaviour changes of the switch from the 0.6.0 model (plan 12.2 and
its Deviations sections), visible to users. The complete list, each change
with its reason, is the plan's "Status (final)" section, and for junctions
and loop ends section 11 of the kept-stations plan:

- **A junction shows one station, the kept one, on every line.** Merging two
  stations makes one; the Merge dialog asks which is kept. The other is
  archived with its own name, Station ID and comment (no comment is joined),
  and Detach Line from Station brings it back; the lines that showed it show
  the kept station in the kept station's home-line colour, and may keep a
  station of their own by the same name (4.2). A migrated file keeps at each
  junction the station on its longest line, and the conversion notice lists
  what each line shows differently. Renaming a junction renames it on every
  line.
- **A loop closure can show its two ends as one station.** Create Loop Closure
  asks which end both show, or keeps both names; the other end (a loop end)
  stays a point of its own with no label, and Remove Closure brings its name
  back. A migrated loop closure or `Tie` archives the end rule K does not keep,
  when it may.
- **Split Line Here makes a junction.** The halves share the split station, so
  an edit to one half moves the other, Move Segment on the second half is
  refused when the first holds a datum, and merging the halves' far ends goes to
  the closure dialog. There is no comment or datum side to choose.
- **Unmerge detaches one line.** "Detach Line from Station" gives the chosen
  line its own station back where the junction was: the one a merge archived
  there (with every line that was one station with it), or a new station with
  the junction's name and no comment; when every other line shows the junction
  through archived stations, the chosen line keeps it and they get one back. On
  a hub of three or more lines it detaches that line only (0.6.0 removed every
  direct merge pair of the member). Datums and closure ends that came from that
  line (`via`) go with it.
- **A delete leaves a junction on its other lines** with its comment and
  datums; nothing is re-anchored and no replacement merge is invented. When
  the lines left all show it through an archived station, that station comes
  back there (rule K among several), keeping a comment that would otherwise
  vanish.
- **Set Zero Datum on a junction slot** edits the station's datum when it has
  one; a station can hold two datums only after merging two placed pieces or
  from a migration.
- **A loop closure from a junction to a station a closure already ties it to**
  is refused as a duplicate (0.6.0 made a second closure from the merged twin).
- **Migrated merge loops are `Tie` closures** (shown as aligned `Batch`): the
  Closures Computed View now adjusts a piece 0.6.0 showed as measured, and a
  demoted merge across one shot is skipped and listed in the Warnings tab
  instead of failing its piece.
- **Closure figures are recomputed** from the current geometry, and the path
  length counts shots only (closures and merges no longer count as
  zero-length edges).
- **Warning ignores ride the save** instead of being written at once: "Don't
  save" discards them, and an Ignore makes the project unsaved.
- **History labels are worded when the edit is recorded**, with the names
  before it, batch rows included (0.6.0 resolved them when listed).
- **Exports**: CSV / JSON `from_id` / `to_id` are shared Station IDs at
  junctions; Ariane ids are Station IDs, stable across exports; the image
  export draws one comment and one star per station.
- **The file is JSON.** An old SQLite file opens as before and is upgraded on
  its first save, its original kept (Recent Projects: right-click the project, Restore an earlier copy); its undo history is not kept.
  A file whose conversion moved stations, changed a depth, could not place a
  station, or changed what a line shows (another station, a letter, a hidden
  comment, a loop closure keeping both names) shows a one-time conversion
  notice (a closed file upgraded by a Recents rename or a
  link strip shows it at its next open), whose last sentence says whether the
  new format is on disk yet; the converting save turns it to "Saved in the new
  format", or, with the notice dismissed, says so in a toast. A display toggle
  before that save is kept for it but is not an unsaved change, so it never
  starts an autosave that converts the file. Until that save the status bar
  reads "Old format: converted when you save" instead of "Saved". A file made
  with a newer Stalagmight opens read-only when it only uses features this
  version does not know, and is refused (update Stalagmight) when it is a
  newer major format or cannot be read correctly without those features. A
  read-only file's status bar reads "Read-only"; Save, Save As, Save and
  Close, Import and Import from MNemo are off in the menu and say why, and
  their shortcuts show the read-only notice; Close Project closes it without
  asking to save. A
  save refuses a file another
  program changed since it was opened and asks which version to keep. An older
  Stalagmight cannot open a file this version saved, and SpeleoDB pushes send
  the new file, which needs the updated server.

---

## 5. Architecture

### 5.1 High-Level Architecture

```
┌─────────────────────────────────────────────────────────────────┐
│                    Tauri Application                            │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  ┌─────────────────────────────────────────────────────────┐   │
│  │              React + TypeScript (Strict Mode)            │   │
│  │                                                          │   │
│  │  ┌──────────────┐  ┌────────────────┐  ┌─────────────┐ │   │
│  │  │ UI Components │  │  Map Component  │  │   Dialogs   │ │   │
│  │  │ (Panels,      │  │  (MapLibre GL + │  │  (Import,   │ │   │
│  │  │  Toolbar)     │  │   WebGL layer)  │  │   Export)   │ │   │
│  │  └──────────────┘  └────────────────┘  └─────────────┘ │   │
│  │           │                │                  │         │   │
│  │           └────────────────┼──────────────────┘         │   │
│  │                            ▼                            │   │
│  │  ┌──────────────────────────────────────────────────┐  │   │
│  │  │           Zustand Store (State Cache)             │  │   │
│  │  │  • Caches backend state for UI                   │  │   │
│  │  │  • Manages transient UI state (drag, hover)      │  │   │
│  │  └──────────────────────────────────────────────────┘  │   │
│  │                            │                            │   │
│  │                            ▼                            │   │
│  │  ┌──────────────────────────────────────────────────┐  │   │
│  │  │         Command Dispatcher (TypeScript)           │  │   │
│  │  │  • Converts UI actions to typed Commands         │  │   │
│  │  │  • Batches transient operations                  │  │   │
│  │  │  • Handles optimistic updates                    │  │   │
│  │  └──────────────────────────────────────────────────┘  │   │
│  │                                                          │   │
│  └──────────────────────────────────────────────────────────┘   │
│                              │                                  │
│                              │ Tauri IPC (invoke)               │
│                              ▼                                  │
│  ┌──────────────────────────────────────────────────────────┐   │
│  │                    Rust Backend                           │   │
│  │                                                           │   │
│  │  ┌─────────────────────────────────────────────────────┐ │   │
│  │  │              Command Executor                        │ │   │
│  │  │  1. Validate command                                │ │   │
│  │  │  2. Execute against state                           │ │   │
│  │  │  3. Generate undo data                              │ │   │
│  │  │  4. Push to undo stack                              │ │   │
│  │  │  5. Log command                                     │ │   │
│  │  │  6. Invalidate caches                               │ │   │
│  │  │  7. Return result                                   │ │   │
│  │  └─────────────────────────────────────────────────────┘ │   │
│  │                            │                              │   │
│  │  ┌─────────────────────────┼─────────────────────────┐   │   │
│  │  │                         ▼                          │   │   │
│  │  │  ┌─────────────┐  ┌─────────────┐  ┌───────────┐ │   │   │
│  │  │  │    State    │  │  Undo/Redo  │  │   Logger  │ │   │   │
│  │  │  │   Manager   │  │    Stack    │  │ (tracing) │ │   │   │
│  │  │  └─────────────┘  └─────────────┘  └───────────┘ │   │   │
│  │  │         │                                         │   │   │
│  │  │         ▼                                         │   │   │
│  │  │  ┌─────────────────────────────────────────────┐ │   │   │
│  │  │  │        Project file (.stalx v2, JSON)        │ │   │   │
│  │  │  └─────────────────────────────────────────────┘ │   │   │
│  │  └───────────────────────────────────────────────────┘   │   │
│  │                                                           │   │
│  │  ┌─────────────────────────────────────────────────────┐ │   │
│  │  │              File Parsers                            │ │   │
│  │  │  • DMP parser (rewritten from pytool_mnemo_lib)     │ │   │
│  │  │  • Project file I/O                                 │ │   │
│  │  │  • Export generators (PNG, SVG, PDF, CSV, JSON)     │ │   │
│  │  └─────────────────────────────────────────────────────┘ │   │
│  │                                                           │   │
│  └───────────────────────────────────────────────────────────┘   │
│                                                                  │
└──────────────────────────────────────────────────────────────────┘
```

Survey geometry is drawn by a custom WebGL layer inside MapLibre
(`src/components/Map/surveyLayer/customRender/`), the sole survey renderer since
#297 - there is no stock-layer fallback.

### 5.2 State Management

**Single Source of Truth**: Rust backend holds authoritative state.

**Zustand Store** (TypeScript):
- Caches backend state for efficient UI rendering
- Manages transient state (drag previews, hover states, pan/zoom)
- Invalidated and refreshed after each command execution

**State Flow**:
```
User Action → Command Dispatcher → Tauri IPC → Rust Executor
     ↑                                              │
     │                                              ▼
     └──────────── Zustand Update ←──────── Command Result
```

### 5.3 Transient vs Persistent Operations

| Type | Examples | Logging | Undo | Storage |
|------|----------|---------|------|---------|
| **Transient** | Pan, zoom, hover, drag preview | No | No | Zustand only |
| **Persistent** | Create/edit/delete shots, merge stations | Yes | Yes | the `.stalx` file, on save |

---

## 6. User Interface

### 6.1 Workspace Modes

An open project is worked in one of four top-level workspace modes
(`uiStore.appMode`): **Survey**, **Data**, **Plan** and **Export**. The
`ModeCarousel` in the middle of the toolbar switches between Survey, Data and
Plan. Export is not on the carousel: it opens from the project menu (or Ctrl+E)
and its **Close export** button returns to the mode it was opened from (see
[Export Workspace](#export-workspace-exportpaneltsx)).

Survey and Data are the editable workspaces. Plan and Export force the read-only
Closures Computed View (on a project with no eligible closures the geometry falls
back to the Raw Data View; the modes are read-only regardless - gating keys off
`appMode`, not the geometry), so every geometry-mutating tool, Import and
Undo/Redo are hidden there. The Sections tab is Survey-only; linked projects keep
the SpeleoDB left workspace on request in every mode. Selection, inspection and
measurement stay available in all four.

Survey is the map with the Sections, Details and docked data-table panels. Data is
one full-window spreadsheet of every line's stations and shots, interleaved per
line, with an optional map pane on its right (resizable, following the active
row) and neither the Details nor the bottom dock; it edits the same project, so
Survey <-> Data keeps the geometry mode, the Display settings and the selection as
they are. Plan is dive and gas planning: the gas reach field over the survey,
route and turnaround points, and the plan tables, persisted to a `.plnx` sidecar
beside the project file. Export is the WYSIWYG map and data export: the right dock hosts
the export controls and the map area previews what will be written. Every mode
uses the same map instance; [app-modes.md](app-modes.md) is the contract each
mode-gated feature has to keep.

### 6.2 Application Views

#### 6.2.1 Global View

Shows all cave systems the user has loaded, with survey geometry rendering for GPS-positioned projects.

```
┌─────────────────────────────────────────────────────────────────┐
│  [Import] [New Project] [Settings]                    Stalagmight │
├─────────────────────────────────────────────────────────────────┤
│                                                                 │
│  [Fit All]                                    [Navigation]      │
│                                                  [+][-]         │
│                     Map showing all cave systems                │
│                     Survey geometry: shots and stations         │
│                     (positioned by GPS coordinates)             │
│                                               [View Toggle]     │
│                     Click system → metadata in side panel       │
│                     Double-click → open in Single System View   │
│                                                                 │
│                     Multi-select: Ctrl+click                    │
│                     Right-click → context menu                  │
│                                                                 │
│  [Search: ____________]                  N systems on map       │
├─────────────────────────────────────────────────────────────────┤
│  Systems: 5 | Total Length: 127.4 km | Status: Ready           │
└─────────────────────────────────────────────────────────────────┘
```

**Survey Rendering:**
- GPS-positioned projects render actual survey geometry (shots and stations)
- Each system has a distinct auto-assigned color (stable across sessions)
- System-level selection with hover highlighting
- Lazy loading: markers with spinners show while geometry loads; markers hidden once geometry loads successfully
- Error states: red marker remains visible with popup on click
- In survey mode, only loading-spinner and error markers are visible; loaded-geometry markers are hidden

**View Mode Toggle:**
- Toggle button in top-right corner (below navigation controls)
- Two modes: `survey` (default) shows geometry with conditional marker visibility, `markers` shows all markers
- Survey mode: markers visible during loading (with spinner) and on error (red); hidden once geometry loads
- Markers mode: all GPS-positioned system markers visible regardless of geometry state
- Mode persisted in localStorage (`globalViewMode` key)
- Switching to markers cancels pending geometry loads
- Toggling between modes changes marker visibility instantly (no fade transition)

**Map Position Persistence:**
- Map position and zoom persisted to localStorage on every move
- Restored on component mount
- "Fit All" button temporarily overrides but does not persist
- Validation prevents corrupted storage from crashing MapLibre

**Soft Bounds:**
- Systems constrained with rubber-band panning effect
- Soft bounds (20% padding): animate back when user releases pan outside
- Hard bounds (50% padding): cannot pan beyond this limit

**Search Filter:**
- Text input in the Recent list filters the list by name, location or file path
- The map is not filtered by search (it always shows every project)

**FPS Monitoring:**
- Auto-throttle when FPS drops below threshold (default 30)
- Increases GeoJSON simplification tolerance when throttled
- "(reduced detail)" indicator shown when throttled
- Hysteresis: recovers at 45 FPS to prevent oscillation

#### 6.2.2 Single System View

Primary view for survey work.

```
┌─────────────────────────────────────────────────────────────────┐
│  [←Back] [Save] [Import] [Export] [Undo] [Redo]  │ Tools │     │
│                                                   │[S][P][Z]... │
├────────────┬────────────────────────────┬───────────────────────┤
│            │                            │                       │
│  Sections  │                            │    Detail Panel       │
│   Panel    │        Map Canvas          │    (collapsible)      │
│            │                            │                       │
│ [+] Main   │   ★ ──●──●──●──●          │  Station: 0:15        │
│ [ ] Side A │        \                   │  Depth: 12.3m         │
│ [ ] Side B │         ●──●──●            │  Line: Main Line      │
│            │                            │                       │
│ (resize)   │                            │  [Edit] [Delete]      │
│ (collapse) │                            │                       │
├────────────┴────────────────────────────┴───────────────────────┤
│  Data Table (collapsible)                                       │
│  Line: [Main Line ▼]                                            │
│  ┌────┬────────┬────────┬───────┬───┬───┬───┬───┬─────────────┐│
│  │ ID │ Length │ Azimuth│ Depth │ L │ R │ U │ D │ Comment     ││
│  ├────┼────────┼────────┼───────┼───┼───┼───┼───┼─────────────┤│
│  │ 1  │ 3.2    │ 45.0   │ 5.1   │...│...│...│...│             ││
│  │ 2  │ 4.1    │ 52.3   │ 6.2   │...│...│...│...│ ⚠          ││
│  └────┴────────┴────────┴───────┴───┴───┴───┴───┴─────────────┘│
└─────────────────────────────────────────────────────────────────┘
```

### 6.3 Panel Behavior

| Panel | Default State | Behavior |
|-------|---------------|----------|
| Left workspace | Sections open, 250px | Resizable, collapsible; offers Sections and SpeleoDB tabs (230px minimum `LEFT_WORKSPACE_MIN_WIDTH`, 400px maximum, overlay when constrained) |
| Detail Panel | Open, 300px | Resizable, collapsible |
| Data Table | Collapsed | Resizable (height), collapsible |

The data table's line, its row and column selection and its scroll belong to
the open project: opening another project starts the table on that project's
first line, at the top, as does reopening one; an edit or a save keeps them
(demo finding I-12).

#### 6.3.1 Detail Panel Hyperlinks

The Detail Panel provides interactive hyperlinks that enable quick navigation between related survey elements (shots, stations, lines).

**Display labels (names, never ids):**
The Detail Panel names elements the way the rest of the UI does (4.1/4.2); the
positional `StationRef`, shot ids and line ids address them internally (and key
the test ids) but are never shown:
- Station: its name, `17`; with line context `Main Line / 17` (merged and
  closure partners, which may be on another line). The Station detail also
  shows the read-only **Station ID**.
- Shot: its two station names, `4 → 5`; with line context `Main Line: 4 → 5`
  (aria-labels and selection announcements always carry the line).
- Line: its name (`Unnamed line` only for a line that somehow has none).
- At the default `full` syntactic-highlighting level a link renders as a line
  pill (`LinePill.tsx`), coloured by the line it belongs to (a line its own, a
  station the line its shown station belongs to, which may be another than
  its slot's, RS-OWNERSHIP; a shot its line, two-tone when an end belongs to
  another line): a **leading dot** in that line's colour (RS-LEADDOT; a
  station pill's dot is its station's line's, a shot pill's the shot's own
  line's, a two-tone shot's in the shot's part at the start), then (for a
  station or shot on another line) the line name, smaller and muted, with a
  colon, then the label at the surrounding text size; a station shown on a
  line it does not belong to (or a shot's end that is) has a small **home
  dot** in the colour of its own line raised right after its name, taking no
  room; and for a station its Station ID as a muted superscript with a `#`
  (`Main Line: 17` with a raised `#42`; the `#` is not read aloud), which
  steps aside to clear a home dot before it. Both dots are decorative; the
  loop-end mark stays gone (RS-NODOTS). The aria-label
  and the selection announcement carry the ID too (`Select station Main Line
  / 17, Station ID 42`). The fill (a tint of the line's hue), the border (the
  line colour itself, moved toward the text only until it stands 1.8:1 from
  the panel and the fill), the hover and the dots (the line colour, ringed
  only where it alone falls under its floor on what it sits on) come from
  `src/theme/pillColors.ts` and `pillBlend.ts`, which hold main text at 7:1,
  the muted parts at 4.5:1, the leading dot at 3:1 and the home dot, small
  (0.26em) and quiet because the words say the same, at 2:1 for any line
  colour on every theme. A foreign end or a loop end says so in its tooltip and its
  screen-reader words. The Station detail's "Also on"
  rows name the other line only, without the ID. The data table's gutter and
  line picker, and the dialogs that name stations or lines, use the same pill
  (`EntityBlob`). Below `full`, links are plain underlined text.
- Running text (dialog sentences, the Station details' sentences, Warnings
  tab messages, undo and redo history rows, the conversion notice, toasts)
  names a station, shot or line with a **prose pill** (RS-PROSE,
  `ProsePill`): the same leading dot, muted context, bare name, home dot and
  superscript Station ID inline in the sentence (a station of another line in
  that line's colour, a two-colour shot blending across its arrow, which
  never wraps away from either end), on a **glow** of the line's colour
  (RS-NODOTS): a soft-edged
  capsule, solid behind the name and rounded at each end of each line's
  piece, whose halo fades beyond it; a two-colour shot is one capsule whose
  colour runs from one line's to the other's in OKLab across the arrow.
  Glows on adjacent lines may touch softly; their cores never meet. Never
  as `Main / 12`. The paragraph's line pitch is the same as with plain
  text, and the home dot moves no word (at a pill's end it hangs into the
  space before the next word). A screen reader reads the
  sentence as plain text writes it (`Main / 12 (loop end on Side)`, sr-only
  words beside the drawing); aria-labels, tooltips, copies, exports and logs
  keep the plain text. Backend texts carry their names as parts beside the
  plain string (`ProjectWarning.messageParts`,
  `ValidationWarning.parts`, `UndoHistoryItem.descriptionParts`,
  `ConversionNoticeView.change_parts` / `detail_parts`; `models::prose`).
  Below `full` prose is plain text.
- The **Data workspace** names its rows in plain text, so its long table stays
  calm: a station by its name and its Station ID (muted and raised, `5 #512`),
  a shot by its two stations. Only a row that shows a foreign station or a loop
  end draws its pill. Its links are pills: "Shared with" names the other
  *line* (a junction is one station, which the row already names, as on the
  "Also on" rows), "Closes to" the other line and station; the station at a
  loop end is named by its own archived name there, since the loop end shows
  the name of the row it closes to. Where no header row names the line, the
  row carries it before its name: every row while sorted, the first of each
  line with the headers off. Text that leaves the table (Copy row name, the
  Back to Data chip, toasts) always has the line, and Find matches a copied
  row name.
- A **new shot typed into the Data workspace** is a row of its own until Enter
  saves it: a plus, the two stations it will run between by the names the
  creation rules (4.1) will give them, and a `draft` badge. It is no row of the
  project: counts, filters, Find and exports leave it out, and it is always
  shown at its place in survey order, whatever the filters hide. Close, project
  switches and Quit ask before one with a reading in it is dropped.

**Shot Detail - Connected Line:**
```
┌─ Shot ─────────────────────────────────────────────┐
│  Shot: 2 → 3                                       │
│  Length: 4.5m  Azimuth: 127.3 deg  Depth: 8.2m    │
│                                                    │
│  ┌─ Connected ───────────────────────────────────┐ │
│  │  Start Station: 2 (link)                      │ │
│  │  End Station: 3 (link)                        │ │
│  │  Line: Main Line (link)                       │ │
│  └───────────────────────────────────────────────┘ │
└────────────────────────────────────────────────────┘
```

**Station Detail - Connected Line:**
```
┌─ Station ──────────────────────────────────────────┐
│  Name: 5   Station ID: 812                         │
│  Depth: 12.3m  Line: Main Line                     │
│                                                    │
│  ┌─ Loop Closures (collapsible, default expanded) ┐│
│  │  Closure to Side / 3 (link), Side / 4 (link)  ││
│  │  Path: 15.2m | Error: 0.30m (1.97%)           ││
│  │  Transitive closure to Upper / 0 (link)       ││
│  │    (via Side / 3)                             ││
│  │  Path: 42.1m | Error: 0.85m (2.02%)           ││
│  └────────────────────────────────────────────────┘│
│                                                    │
│  ┌─ Connected ───────────────────────────────────┐ │
│  │  Previous Shot: 4 → 5 (link)                  │ │
│  │  Next Shot: 5 → 6 (link)                      │ │
│  │  Line: Main Line (link)                       │ │
│  └───────────────────────────────────────────────┘ │
│                                                    │
│  (Previous/Next hidden at line boundaries)         │
│  (Loop Closures hidden when station has none)      │
└────────────────────────────────────────────────────┘
```

**A junction** (a station on several lines) is one station: its Station ID,
name and comment are the same from every slot, the station the merge kept
(kept and archived stations, plan 2026-11-23). The details show the identity
the slot shows (RS 6) and say each fact once (demo finding N-3), the slot's
own line too (V-8): the Line row names the slot's line (a link to it), and
"Connected" does not repeat it. On a line whose own station a merge archived
(a foreign slot) a line under the Name says whose station it is: "12 belongs
to Main Line"; its pills are in that line's colour (RS-OWNERSHIP). "Also on"
lists the other lines through it, one row each, the same for every junction
however it was made (a merge, Split Line Here, a line started there, an
import; I-9): the line by name (a link to its slot), never a name of its own.
Each row has a button that detaches that line (tooltip "Detach <line> from
this station"); when the detach would bring a station back, take other lines
with it or repeat a name, the button opens Detach Line from Station on that
line instead. "Archived here" lists the stations merges archived in it, each
with its name, Station ID and the line whose own station it was (`0 (Station
ID 9), Side's own station`) or, for one no line names any more, "kept for its
Station ID", and its comment; a station archived inside another (a junction a
later merge archived whole) is listed under it, as Detach brings the two back
together; hidden when none. A loop closure end that
shows its closure's kept end opens with "Loop closure end, shown as Main /
3" and its own station, hidden until the closure is removed; its position,
depth and datum are its own. A rename or comment edit through a foreign slot
or a loop end (Edit Station, the data table) first says whose station it
changes and offers Detach Line from Station or Remove Closure instead. The
Data table's Conn picker and Edit Station head their list of the other lines
"Also on" too, Adjust Position says "Joined to N other lines", and the
combine menu says "Joined here" for two lines sharing a station. "Connected"
also lists every shot that meets the station on the other lines
(`StationOtherLineShots.tsx`), so a junction of three lines shows three or
more shots, not just a previous and a next. A junction's zero datum is found
from any of its slots, here and in Edit Station.

**Loop Closures Section:**
- Placed after "Also on" and "Archived here", before "Connected" section
- A closure that hides one end says so: "Side / 17, the loop end, is shown as Main / 3. Removing the closure brings it back."
- The remove button opens Remove Closure when the closure hides a station or a name would repeat
- Collapsible with default expanded state
- Hidden when station has no `closures_with` entries
- Closures grouped by `closure_id`; direct closures listed first, then transitive
- Direct closures: "Direct: B, C" with station links (DetailLink)
- Transitive closures: "Transitive: X (via A)"; a transitive-only group is dimmed with `opacity-50`
- Metrics below each group: "Path 15.2m | Error 0.30m | 1.97%"
- Metrics from `project.loop_closures` by matching `closure_id`
- Station links navigate to target station (same behavior as merged station links)

**Line Detail - Endpoints Section:**
```
┌─ Line ─────────────────────────────────────────────┐
│  Name: Main Line                                   │
│  Length: 127.4m  Shots: 42                         │
│                                                    │
│  ┌─ Endpoints ───────────────────────────────────┐ │
│  │  First Station: 0 (link)                      │ │
│  │  Last Station: 42 (link)                      │ │
│  └───────────────────────────────────────────────┘ │
│  (Single station lines show only "Station:")       │
└────────────────────────────────────────────────────┘
```

**Link Behavior:**
- Click changes selection and updates Detail Panel content
- Line links also highlight the line in the Sections Panel
- Missing targets show warning indicator and are non-clickable
- Full keyboard accessibility (Tab + Enter)
- Links use accent color with underline styling

**Shot-to-Station Mapping:**
Shot at array index `i` (0-indexed) connects:
- Start station: `station_index = i` (shown by its name)
- End station: `station_index = i + 1` (shown by its name)

Station at `station_index` has:
- Previous shot: `line.shots[station_index - 1]` (hidden when `station_index === 0`)
- Next shot: `line.shots[station_index]` (hidden when `station_index >= line.shots.length`)

#### 6.3.2 Detail Panel Center Button

Each detail view (Shot, Station, Line) includes a center button in the panel header that pans and zooms the map to the selected element.

**Appearance:**
- Inline SVG crosshairs icon in panel header
- Uses `headerActions` prop pattern (same as other panel header buttons)
- Not shown in Project Stats view

**Behavior:**
- Click pans and zooms map to fit the element
- Stations/Shots: Uses `easeTo()` with configured `point_zoom` level
- Lines: Applies 10% margins on all sides (no panel offsets - the map container already excludes the side panels) and always uses `fitBounds()`. A single-station or zero-area line instead uses `easeTo()` at the configured `point_zoom`
- Full keyboard accessibility (Tab + Enter)
- Dynamic aria-label: "Center map on [type] [id]"

**Example aria-labels:**
- Station: "Center map on station 2:5"
- Shot: "Center map on shot 2:3"
- Line: "Center map on line 2: Main Line"

#### 6.3.3 ARIA Live Announcements

Selection changes are announced to screen readers via an ARIA live region.

**Implementation:**
- Single ARIA live region at App component root level (always mounted)
- Uses `role="status" aria-live="polite" aria-atomic="true"`
- Announcements triggered by: Detail Panel hyperlinks, Data Table shot selection
- Map clicks do not trigger announcements (avoids excessive verbosity during exploration)
- Visually hidden with `sr-only` class

**Announcement Formats:**

Detail Panel hyperlinks:
```
"Selected [type] [id]"
```
Examples: "Selected station 2:5", "Selected shot 2:3", "Selected line 2: Main Line"

Data Table shot selection:
```
"Selected shot [id]."
```
Example: "Selected shot 2:3."

#### 6.3.4 Sections Panel Tree (#327)

A project without Sections lists its lines flat, as it always did. Once it has
one, the panel is a tree: each Section is a header row (colour dot, name, under
it "N lines · L m", eye toggle, collapse chevron) with its lines beneath, in
project order, then an **Unassigned** header for the lines in no Section. With
every line in a Section the Unassigned header is left out, except while a line is
dragged: it is then the drop target that takes a line out of its Section.
A name has its line to itself, before any count. One too long for it gives way in
its middle (names often differ only at the end); the tooltip, and the header while
it is focused, show it whole.

- **One virtualized list.** The tree is flattened into one list of rows
  (`sectionsTree.ts`), virtualized like the flat list; line rows keep their test
  ids (`line-row-{id}`), headers are `section-header-{id}` /
  `sections-ungrouped-header`.
- **ARIA tree.** `role="tree"` (`aria-multiselectable`), rows are `treeitem`s
  with `aria-level` (1 for headers and flat lines, 2 under a header),
  `aria-posinset` / `aria-setsize`, `aria-expanded` on headers and
  `aria-selected` on lines. Up / Down / Home / End walk the rows; Right expands
  a header, then steps into it; Left collapses it, or steps from a line to its
  header; Enter selects and zooms to a line, or frames a header's lines; Space
  selects a line, or opens / closes a header; Shift+Up / Down / Home / End take
  the selected range along, and Shift+Space / Ctrl+Space do what the clicks do; F2 renames a Section; H hides or
  shows a Section on the map (said through the selection live region);
  Shift+F10 / the Menu key opens the row's context menu; Escape clears the
  selection.
- **Selecting lines** works as in any list (`rangeLineIds` in
  `sectionsTree.ts`). A plain click selects one line. Shift-click selects the
  range from the row last clicked here - or, after a selection made elsewhere,
  from the selected line - in place of the selection; Ctrl/Cmd-click adds a line
  or takes it out; both together add the range. A range goes by the tree, not by
  what is on screen: it includes the lines of a collapsed Section on the way.
  With several lines selected the panel's heading says "N selected" (its tooltip
  names them) and a collapsed header how many of its lines are, so a group move
  can be checked before it and after an undo, which both keep the selection. A
  pick made here scrolls nothing and opens nothing. (On the map Shift still adds
  one item.)
- **Headers are not selected.** A click on a header only focuses it: a Section
  is not a map item, so the map, Details and the data table would have nothing
  to show, and selecting its lines would replace the user's selection and draw
  a hidden Section. Shift-click takes the range through all its lines;
  Ctrl/Cmd-click toggles them (takes them out when every one is selected
  already, else adds the rest); double-click frames them on the map. A hidden
  Section has nothing drawn to frame: double-click only focuses its header,
  Enter says "Show the section on the map first", and the menu's Zoom to
  Section is disabled with that hint.
- **Collapse** is per project, for the session. Selecting a line of a collapsed
  group elsewhere (map, data table, Details) opens the group, so a selection is
  always visible in the panel.
- **In Data mode the panel follows the table** (#923). The line of the table's
  active row is marked "in table" (`aria-current`) and scrolled into view each
  time the table moves to another row - by key, click, Find, a link or a filter,
  with the map pane open or closed. The mark is not the selection, so a selection
  of several lines survives a jump. (With the map pane open and Follow on, a single
  selected item still follows the active row, as the map does.) A move to
  another line opens its collapsed group; one the user collapses again stays so,
  and its header carries the mark. Entering Data scrolls without opening groups.
  Only these events scroll the list: an edit, a collapse elsewhere or the table
  scrolling under a resting pointer do not (`SectionsPanel.tsx`, "Reveal").
- **Editing** - New Section (header button: a pending row above the list, its
  field prefilled with the next free `Section N` and selected, and the dot in
  the next free palette colour; nothing exists until Enter, or leaving the field,
  with a usable name sends ONE `create_cave_section` - one undo step, named as
  typed; Escape drops the row and creates nothing), the header menu (Rename, Color..., Apply Color
  to Lines, Hide / Show on Map, Zoom to Section, Delete Section), the line menu's **Move to
  Section** flyout (each Section, No Section, New Section...: the same pending
  row, holding the right-clicked line, or the whole line selection it is part of), dragging a line row (or the
  line selection it is part of) onto a group, and the New Line dialog's Section.
  Every one is gated on `useEditingBlocked()` and re-checked at commit time; the
  drag uses pointer events (not HTML5 drag-and-drop, which WebKitGTK runs
  unreliably), mouse and pen only, so a touch long-press keeps opening the menu.
  The inline rename refuses what the backend refuses (empty, over 200
  characters, another Section's name, a control or invisible formatting
  character): Enter keeps the field open with the reason under it; leaving the
  field keeps the old name and says why in a warning toast, as the data
  table's inline edits revert.
- **Show / hide** is allowed in the read-only views too (it is a view setting).
  A hidden Section's lines are left out of the map's survey data
  (`store/sectionVisibility.ts`), so their geometry, stations, labels, comments,
  closures, hover and picking go at once; the panel shows them dimmed. A line
  the user selects is drawn while it is selected (so a selection is never
  invisible and Zoom to Line frames something); the Section stays hidden. A
  station or shot drag still moves stations of hidden lines merged with (or
  tied by an aligned closure to) the dragged one. The image export and its
  preview leave the hidden Sections' lines out too (`ExportImageOptions.
  hidden_line_ids`, stamped by `withHiddenLines` in `utils/exportOptions.ts`):
  no shots, stations, labels, comments, closures or datum stars of theirs, and
  the picture's extent covers only what is drawn. Unlike the map, a selected
  hidden line is still left out (the export follows the Sections, not the
  selection). Penetration labels and the distance colouring still measure along
  the whole survey, hidden lines included. The setting forgets a Section that
  no longer exists, on load and after every edit that refreshes the project
  (Delete Section, an Undo of New Section; `pruneHiddenSections`), so a
  Section created later with the same id starts shown. Fit to View, the fit
  after a load or import and the map's initial centre frame what is drawn: the
  hidden lines are left out while at least one line is shown
  (`utils/surveyFrame.ts`); with every line hidden they frame the whole survey.

#### 6.3.5 Data Workspace Lines Filter (#923)

The **Lines** button of the Data workspace's toolbar (`Alt+L` from anywhere in
Data but a text field, also in place of an open menu) filters the table by Section and by line. Its menu is a
search box over "All lines" and a checklist of the Sections - closed at first,
their lines inside, a mixed checkbox when only some are on - then **Unassigned**,
listed even when it is empty. A project without Sections gets the flat list of
lines.

- **State** (`FilterState.scope`, `model/lineScope.ts`): null for every line, else
  the ids of the picked groups plus the ids of single lines. Groups are read
  live, so a line that joins a shown Section appears. A line that *leaves* one
  stays on screen, its rows marked and counted in a chip of its own ("1 line moved
  out, still shown", with Hide), until the filter changes: assigning lines in a
  table filtered to Unassigned must not make them vanish. That goes for lines that
  joined after the filter was set, and for a deleted Section's lines; an undo that
  brings a line back makes it a member again. Unchecking one line of a Section turns the rest into single lines; checking
  it again makes it the live Section again.
- **Search** matches Section and line names, ignoring case: first the Sections it
  names, with all their lines, then the lines that match in the others ("1 match
  in 5 lines"). Several Sections found by name are listed closed.
- **Keyboard**: the focus stays in the search box. Up / Down move a cursor (a
  search puts it on the first match), Right / Left open and close a Section, Space
  checks, Enter shows only the cursor's row, closes the menu and gives the
  keyboard to the table. Space and Left / Right belong to the typed text until the
  arrows have been used. Escape returns to where Alt+L was pressed.
- **What it says**: filtered to one Section the button carries its name; the chip
  gives the names and the number of lines ("Section 03 (5 lines)", "All but
  Section 05 (45 lines)").
- The filter is Data's own: it lasts across mode switches, until the project
  closes, and neither it nor the Sections hidden on the map affect the other. It
  works in the read-only views. **Add line** offers the one shown Section as the
  new line's.

### 6.4 Undo/Redo History Dropdown

The Undo and Redo toolbar buttons feature dropdown menus showing recent actions with timestamps and diff previews.

#### Trigger Behavior

- **Hover**: Dropdown opens after 300ms delay when hovering over Undo/Redo buttons
- **Chevron Toggle**: A clickable `▾` chevron segment (`HISTORY_TOGGLE_ATTR`) inside the button opens the history dropdown without performing an undo or redo step (clicking it while the dropdown is already open leaves it open)
- **Click**: Single click on the main button label/icon performs standard undo/redo (one step); when the dropdown is open, it executes one step and refreshes the list while staying open
- **Empty State**: The button stays disabled and hover opens nothing. SpeleoDB revision inspection and restore actions live in the left workspace Revision History section.

#### Dropdown Layout

```
┌─────────────────────────────────────────────┐
│  UNDO HISTORY                               │
├─────────────────────────────────────────────┤
│  + Create line 'Main Line'       2 min ago  │
│  ✏ Update shot 3                 5 min ago  │
│  ✕ Delete line 3                 Jan 12...  │
│  ⊕ Merge stations                Jan 12...  │
│  ...                                        │
└─────────────────────────────────────────────┘
         │
         ▼ (hover item)
    ┌──────────────────────┐
    │  length              │
    │  5.0 → 10.5          │
    │                      │
    │  azimuth_in          │
    │  45.0 → 52.3         │
    │                      │
    │  +1 more             │
    └──────────────────────┘
```

#### Item Display

Each item shows:
- **Icon**: Inline SVG icon component chosen by command type (`getCommandIcon`, same icon set as the toolbar): plus (create line/shot), pencil (update shot/line metadata), trash (delete line/shot), link (merge) / link-off (unmerge), target (set zero datum) / circle (remove zero datum), move (move station/line) and move-horizontal (move segment), dashed line (set shot kind), layers (batch), dot (default)
- **Description**: Wraps to at most 3 lines (`line-clamp-3`, no fixed character truncation) and renders station, shot, and line names as prose pills (`BackendProse`) from optional `descriptionParts`, with plain `description` in the hover tooltip
- **Timestamp**: Smart hybrid format
  - Less than 1 day: relative (e.g., "2 minutes ago")
  - 1 day or older: absolute (e.g., "Jan 12, 3:45 PM")
  - Legacy entries without timestamp: "Unknown"

#### Detail Preview Popup

Hovering an item shows a preview popup with diff information (where available):
- Displays up to 3 field changes with old → new values
- Shows count of additional changes beyond those displayed
- Flips to left side if would overflow right viewport edge
- Commands without preview data show "No details"

#### Scrolling

- Fixed viewport height of 220px (uses `height`, not `maxHeight`, to maintain consistent container size regardless of item count; the number of visible rows varies because descriptions wrap up to 3 lines)
- Auto-hide scrollbar (appears on hover)
- Smooth scroll behavior

#### Index Semantics

- **Index 0 = most recent action** (top of stack, first to undo/redo)
- Clicking item at index N executes N+1 undo/redo operations
- Example: `undo_to(3)` undos items at indices 0, 1, 2, 3 (4 total undos)

#### Close Behavior

- Dropdown **stays open** on:
  - Clicking the main undo/redo button (performs one step and refreshes the item list)
  - Global undo/redo keyboard shortcuts while open (`Ctrl+Z`, `Ctrl+Y`, `Ctrl+Shift+Z`, or configured bindings), unless the stack empties or becomes unavailable
- Dropdown **closes** on:
  - Clicking a dropdown item (executes `undo_to`/`redo_to` and closes immediately)
  - Mouse leaving the button/dropdown area (100ms buffer)
  - Pressing Escape key
  - Clicking outside the dropdown
  - Stack becoming empty or unavailable after an action (auto-close)

#### Action Behavior

When an action is performed while the dropdown is open:
- A loading indicator (spinner with "Processing..." text) appears at the top of the dropdown
- The item list refreshes after the action completes
- Keyboard navigation and scroll position reset to the top (first item)
- Detail preview popup is dismissed immediately on any action
- Rapid clicks are queued and executed sequentially with a refresh after each
- If the stack becomes empty after an action, remaining queued actions are discarded and the dropdown closes
- On error, the dropdown stays open, the stack is refreshed to reflect backend state, and an error dialog is shown with title, message, and stack trace (if available from a caught exception)
- Ctrl+Z/Y/Shift+Z keyboard shortcuts are intercepted by the dropdown (capture phase) to prevent the global handler from causing a double-undo/redo
- Keyboard shortcuts are NOT intercepted when focus is in a text input, textarea, select, or contentEditable element (native text editing undo/redo is preserved)

### 6.5 Tools

The tool set is the `ToolType` union in `src/store/uiStore.ts`; per-tool click and
drag handling lives in `src/hooks/useMapTools.ts`. Shortcuts below are the
defaults from `src-tauri/crates/core/src/config/defaults.rs` and are all rebindable.

| Tool | Shortcut | Click Station | Click Shot | Click Empty | Drag |
|------|----------|---------------|------------|-------------|------|
| **Select** | S | Open detail panel | Open shot details | Deselect | Pan map |
| **Pan** *(hidden by default; `map.controls.show_navigation_tools`)* | P | Pan | Pan | Pan | Pan map |
| **Zoom** *(hidden by default; `map.controls.show_navigation_tools`)* | Z | Zoom in | Zoom in | Zoom in | Zoom area |
| **Merge** | M | Select for merge | - | - | Pan map |
| **Measure** | R | Start measurement | Measure from/to a point along the shot | Start measurement | Pan map |
| **Move Station** | T | Pick up an unanchored station | - | Drop what is being carried | Pan map |
| **Move Shot** | G | - | Pick up one shot: both endpoints plus any co-located stations | Drop what is being carried | Pan map |
| **Move Segment** | V | Pick up the whole connected branch (lines joined by merges and aligned closures) | Same, grabbed on a shot | Drop what is being carried, else deselect | Pan map |
| **Comment** | C | Open the comment editor on the station | Open the comment editor on the shot | Close the editor | Pan map |
| **Move Comment** | Shift+C | Pick up the comment; second click moves it (swap dialog if the target already has one) | Same, for shot comments | Cancel | Pan map |

There is no Draw or Delete tool. Shots are added from the map context menu:
**Add Shot Before/After** at the ends of a line, or **Insert Station...** on
any shot, which splits it in two (also available from the data table's row
menu). Deletion is select plus Delete/Backspace, or the context menu. The same
menu restructures lines without deleting anything: **Split Line Here** on
a mid-line station or a point along a shot, and **Combine Line With
<name>...** (or, at a junction, **Combine Lines...**) on an end station where
another line ends (see 7.11).

Panning is not a tool either. A plain left-click-drag pans the map under every
tool in the table except **Zoom**, whose drag draws its zoom box, and in
placement mode, which confirms on press rather than on release. The single
predicate is `mapGestureMode` in `src/utils/mapGestures.ts`. The move tools are
click-to-pick-up and click-to-drop throughout: a drag pans even while geometry is
being carried, leaving the ghost on the cursor, and only a press that stays put
drops it. **Pan** and **Zoom** survive as
an accessibility fallback for anyone who cannot drag or scroll: they are hidden
from the toolbar, and their P/Z shortcuts inert, unless
`map.controls.show_navigation_tools` is on (Settings -> Map -> Controls).
Turning that setting off while one of them is active drops the map back to
Select.

The three move tools are documented in detail in [move-tools.md](move-tools.md).

### 6.6 Map Features

#### Display Toggles (Right-click or menu)
- Stations (dots)
- Line names (labels)
- Station IDs or Station names (labels; one or the other, never both). Station
  IDs label every station with its project-unique Station ID
  (`SurveyData.stationIds`), never its position. Station names label every
  station with its name (unique within its line, e.g. its MNemo station
  number); a name that is empty once control characters are stripped draws no
  label.
- Station comments, shot comments
- Shot data (azimuth, length, depth)
- Errors: one label per shot with how far its readings disagree (Δaz azimuth in
  vs out, Δinc inclination in vs out, Δi/d recorded inclination vs the one the
  length and depth change imply, ΔL recorded length vs the one the depth change
  and inclination imply - only on shots steeper than 15°), and one per loop
  closure ("Loop 2.1% 0.84m"). A part that rounds to zero or whose warning was
  ignored is left out. Where labels collide the worst error is shown. Saved per
  project; off by default
- Reference shots (faded, semi-transparent lines)
- Zero datum (enlarged golden station dot)
- Grid overlay (theme-aware; spacing chosen by the user from 1, 5, 10, 25, 50, 100 m - default 10 m)
- Scale bar (always shown; not a toggle)
- Satellite imagery
- Depth color gradient, and the distance gradient: palette and Levels range from the legend cog (docs/color-palettes.md)
- Survey Issues coloring: each shot graded by its worst disagreement, green
  (agree) -> yellow (at the warning threshold) -> red (3x the threshold, or an
  error); unresolved errors are red, other unresolved warnings at least yellow.
  The legend cog sets the palette, worst or average, the errors that count and
  per-error Min / Warn / Max levels (map only; never the validation thresholds)
- While the Warnings tab is open (setting "Highlight warnings on tab switch"),
  Survey Issues and Errors are on. Changes made then last until the tab is left
  and are never saved; leaving restores the saved display settings
- LRUD passage walls (future)

#### Map Interactions
- Pan: Click-hold-drag anywhere, middle mouse drag, or Ctrl+drag
- Zoom: Scroll wheel, pinch, double-click, +/- keys, F to fit
- Select: Left click
- Multi-select: Shift+click (add), Ctrl+click (toggle) - **Cmd+click on macOS**,
  where Ctrl+click is a secondary click and opens the context menu instead, so
  no `click` event ever reaches the toggle. Both modifiers are accepted by the
  handler (`useMapTools.ts`, the `ctrlKey || metaKey` branch); it is the
  platform that decides which one arrives
- Context menu: Right click
- Snap to station: Automatic when within threshold (configurable)

### 6.7 Visual Indicators

| Element | Appearance |
|---------|------------|
| Regular shot | Solid colored line (line color) |
| Reference shot | Solid line at reduced opacity (~0.28) |
| Station | Filled circle |
| Selected station | Highlighted ring |
| Zero datum | Golden station circle at 2x radius |
| Validation warning | Survey Issues mode: green -> yellow -> red by how far the readings disagree; ⚠ icon in the table and Warnings panel |
| Marked as resolved | No map highlight; dimmed and struck through in the Detail Panel |
| Loop closure line | Dashed line with error percentage |

### 6.8 Dialogs

#### DMP Import - Connection Wizard (DmpNewImportDialog)

After line selection, the primary import flow uses a connection wizard that auto-detects overlapping shots between lines and places them with a single batch import. The wizard handles overlap treatment (interpolation, import data, existing data, keep both), doubly-anchored guards to protect closure/datum constraints, and atomic updates to existing line shots. See [DMP Import Wizard](dmp-import.md) for full architecture documentation.

#### DMP Import - Line Selection (DmpSelectionDialog)

Each MNemo section in the file is offered as one line. After selecting lines, the workflow continues into zero-datum setup (if needed) and the connection/placement wizard.

##### Step 1: Line Selection (DmpSelectionDialog)

```
┌─ Import DMP File ────────────────────────────────────────────────┐
│                                                                  │
│  File: cave_survey_2024.dmp                                     │
│  Parsed: 3 lines, 156 shots total                               │
│                                                                  │
│  Default Values (apply to all lines):                           │
│  Surveyor: [J. Smith____________] (remembered for session)      │
│  Date:     [2024-01-12__________]                               │
│                                                                  │
│  ┌─ Lines ──────────────────────────────────────────────────────┐│
│  │ [✓] AAA - Main Line (42 shots, 187.3m)           [Preview]  ││
│  │ [✓] AAB - Side Passage (28 shots, 94.5m)         [Preview]  ││
│  │ [ ] ZZZ - Test Data (86 shots, 412.1m)           [Preview]  ││
│  └──────────────────────────────────────────────────────────────┘│
│                                                                  │
│  70 shots | 281.8m | Depth: 2.1-15.4m                            │
│                                                                  │
│  ⚠ File may have been imported before (same hash detected)     │
│                                                                  │
│  [ Cancel ]                              [ Continue (2 of 3) ]   │
└──────────────────────────────────────────────────────────────────┘
```

**Step 1 Behavior:**
- Select/deselect lines for import
- Set default surveyor and date (inherited by all lines)
- Surveyor remembered for session (not persisted)
- File hash tracking detects duplicate imports
- Preview button shows line outline in popup
- Selection stats update in real-time when lines are checked/unchecked
- Shows "0 shots | 0.0m | Depth: --" when no lines selected

**Selection Stats Formatting:**
- Format: `X shots | Y.Ym | Depth: A.A-B.Bm`
- Units read from project config (length and depth independently)
- Values converted to feet when config is set to feet (shows `ft` suffix)
- 1 decimal place precision for length and depth
- Pipe separators between stats
- "Depth: --" shown when no depth data available
- ARIA label provides screen reader description (e.g., "Selection statistics: 70 shots, 281.8m total length, depth range 2.1-15.4m")

##### Step 2: Connection + Placement Wizard (DmpNewImportDialog)

```
┌─ Configure Line: AAA - Main Line ────────────────────────────────┐
│                                                                  │
│  Line: 1 of 2                       [◀ Previous] [Next ▶]       │
│                                                                  │
│  ┌─ Parameters ─────────┐  ┌─ Preview ──────────────────────────┐│
│  │ 42 shots | 187.3m |  │  │                                    ││
│  │ Depth: 3.2-17.8m     │  │        ●──●──●                     ││
│  │ ─────────────────────│  │           \                        ││
│  │ Name:    [Main Line] │  │            ●──●                    ││
│  │ Surveyor:[J. Smith ] │  │   (pan/zoom enabled)               ││
│  │ Date:    [2024-01-12]│  └────────────────────────────────────┘│
│  │ Color:   [████ ▼]    │                                        │
│  │ Direction:[IN ▼]     │                                        │
│  └──────────────────────┘                                        │
│                                                                  │
│  ┌─ Placement ───────────────────────────────────────────────────┐│
│  │ (○) From existing station                                    ││
│  │ (●) Manual placement     Station [Station 0 ▼]               ││
│  │ (○) Do not place                                             ││
│  │     Its lines are not imported                               ││
│  │ [ Place on map ]                                             ││
│  └───────────────────────────────────────────────────────────────┘│
│                                                                  │
│  ┌─ Shot Table ──────────────────────────────────────────────────┐│
│  │ ID │ Len  │ Azi  │ DepIn│DepOut│ L  │ R  │ U  │ D  │ ⚠ │ ✕ ││
│  │ 1  │ 3.2  │ 45.0 │ 5.1  │ 5.8  │1.2 │0.8 │2.1 │1.5 │   │ x ││
│  │ 2  │ 4.1  │ 52.3 │ 5.8  │ 6.2  │1.0 │1.1 │1.8 │1.2 │ ⚠ │ x ││
│  │ [+ Add Row]                                                  ││
│  └───────────────────────────────────────────────────────────────┘│
│                                                                  │
│  Statistics: 42 shots │ 187.3m total │ Depth: 3.2m - 17.8m      │
│                                                                  │
│  [ Cancel ]                                     [ Place segment ]│
└──────────────────────────────────────────────────────────────────┘
```

**Step 2 Behavior:**
- Per-line editing with navigation between lines
- Parameters panel with line stats at top:
  - Shows shot count, total length, depth range for current line
  - Stats reflect current shot table state (including edits and deletions)
  - Grayed out when line is excluded
  - Subtle separator line below stats
- Parameters panel: name, surveyor (inherited), date, color, direction
- Interactive preview with pan/zoom and click-to-select-station
- Placement modes (exclusive radio group): **Suggested connection** (when one was
  skipped), **From existing station**, **Manual placement** (click on map), **Do
  not place** (its lines are not imported, and a suggested connection to one of
  them is no longer offered)
  - Moving on to a segment with Place segment, Next or Skip selects its
    suggested connection if it has one, otherwise manual placement. Coming back
    from the map with Esc selects manual placement
  - **Skip (place later)** moves the segment to the back of the queue and opens
    the next one. It is offered while more than one segment is waiting
  - GPS placement is not a mode here: if the import needs a zero datum, it is
    set beforehand via the separate line-selection and configuration
    dialogs (§7.10)
- Shot table with:
  - Azimuth as single column (shows average, edits set both in/out)
  - Warning column (⚠) for azimuth/pitch discrepancies
  - Right-click context menu: insert before/after, delete
  - Keyboard navigation (Tab, Enter, Escape)
- Line created on "Place segment" click
- Warnings inform but don't block; errors block import

**Line Stats Formatting:**
- Format: `X shots | Y.Ym | Depth: A.A-B.Bm`
- Units read from project config (length and depth independently)
- Values converted to feet when config is set to feet (shows `ft` suffix)
- 1 decimal place precision for length and depth
- Pipe separators between stats
- "Depth: --" shown when no depth data available
- Stats exclude deleted shots (those marked with delete checkbox)
- ARIA label provides screen reader description (e.g., "Line statistics: 42 shots, 187.3m total length, depth range 3.2-17.8m")

**Design Decisions:**
| Decision | Rationale |
|----------|-----------|
| Lines created on placement | Enables granular undo, immediate persistence |
| Exclusive placement modes | Simpler UX, clearer mental model |
| Warnings don't block, errors block | Warnings inform, don't impede workflow |
| Session-only surveyor memory | Respects privacy, not persisted to config |
| Azimuth as average column | Cleaner table, edit sets both in/out |

##### Create Line Dialog (Manual Entry)

**New line** (`ImportDialog`, dialog id `import`): name, date, colour, Section,
people, a shot table that starts empty, and **Starts at**, which answers where
station 0 goes before the line exists (#920). The same form opens from Survey
and Data.

**Starts at** (`LineStartField`) takes one of four answers, plus an immediate
map-pick trigger (the inline crosshair button beside the field, or **Pick start
on map now...** in the list):

| Answer | What Create Line does |
|--------|-----------------------|
| A station | `create_line_and_merge`: station 0 joins it (by physical node, so a clicked loop-closure end joins that exact end). No map step. |
| Map point | `create_line` with `placement` at the spot clicked during **Pick start on map now...**. No second map step. |
| Map center / Not joined | `create_line` with a `placement` at the middle of the map, or the nearest spot around it at least 5 m from every shot, so the line does not look joined. No map step. |
| Place line on map after entering shots... | The button reads **Place on map...** and deferred placement mode follows on Survey's map with the full shot preview: a click on a station joins it, a click on open space is the `placement`. |

- The **first line** of a project has nothing to join and is answered already
  (Map center). A **later line** starts unanswered in both Survey and Data and
  Create Line waits for an answer: neither a join, "Not joined", nor deferred
  map placement is ever a silent default.
- **Pick start on map now...** (or the inline crosshair button) enters placement
  mode (`purpose: 'pick-start'`) immediately, even with zero shots or
  incomplete rows. Clicking a station or open space fills **Starts at** and
  reopens the form (returning to Data when opened from Data) with all drafts
  and dirty-state baselines intact; Escape or right-click restores the previous
  start.
- Stations are found by name, line name, both (`23:12`, `Traverse 23 / 12`) or
  Station ID (`#512`) (`utils/stationSearch.ts`). A shared station is listed once,
  on its own line, and found under every line through it. Text that names one
  station outright is taken on Enter or on leaving the field; anything else has to
  be picked. Typing withdraws the previous answer.
- Each row shows the station's depth and marks the ones at the first shot's
  Depth In. Once picked, the form compares the two depths: a difference is a note,
  never a block, and past 0.5 m (the backend's `JUNCTION_DEPTH_SPREAD_M`) it asks
  to check the station.
- Every way is ONE command and one undo step, the Section included.
- Escape (or right-click) in the map step reopens the form with everything typed,
  over the workspace it was opened from. So does a refusal, with the reason.
- `Ctrl+Enter` creates from anywhere in the form. What is still being typed (an open
  shot cell, a person, a station) is taken in first; a value the column refuses keeps
  its cell open and creates nothing. `Alt+Enter` is the line break in a comment here.
- A station or picked-point answer holds only for the copy of the project it was
  given in: after the survey was reloaded (Take the SpeleoDB version) the form
  asks again.

**Where the user ends up** (`showNewLine`). Started in Data: back in Data, with
station 0 of the new line as the active row and the keyboard in the table, its row
selected in the Sections panel and the line framed on the map pane when that is
open. Every row of it shows even when a filter, the row type, a collapsed line or
the find would hide it (`addedLineId`), and a chip names what would ("Traverse 51
just added - the Lines filter would hide it") with **Hide** to let it apply. That
lasts until the filters change or the find starts to narrow the rows. Started in
Survey: Survey, with the line selected and framed unless the user placed it by hand.

#### Reverse Line Dialog (ReverseLineDialog.tsx)

Confirms reversing a line end-to-end, so the far end becomes station 0.

```
┌─ Reverse Line ───────────────────────────────────────────────────┐
│                                                                  │
│  Renumber this line end-to-end, so the last station becomes      │
│  station 0.                                                      │
│                                                                  │
│   • Main Line (station 0 → 14, station 14 → 0)                   │
│                                                                  │
│  The cave does not move: every station keeps its position on     │
│  the map, and merges, loop closures, zero datums and comments    │
│  stay on the station they were set on.                           │
│                                                                  │
│  [ ] Swap left/right passage measurements                        │
│      Tick this if LRUD was recorded facing along the survey      │
│      direction, so what was on the left is now on the right.     │
│                                                                  │
│  [ Cancel ]                                     [ Reverse ]      │
└──────────────────────────────────────────────────────────────────┘
```

**Semantics.** Reverse is a one-shot action, not persisted state. Geometry is
invariant - every station keeps its world coordinate, and `reverse(reverse(s))`
is the identity in exact arithmetic. In f64 it is only *bit*-exact when the
`+180` shift is representable (`17.5` round-trips exactly; `0.1` comes back a
couple of ulps out), which is why the undo entry records the flip's
exceptions (the cells a re-flip would not give back bit for bit) rather than
trusting the transform to invert itself. Per shot:

| field | operation |
|-------|-----------|
| shot order | reversed with the chain (the line's stations in the opposite order); session ids stay attached to positions, `uuid` travels with the record |
| `azimuth_in` / `azimuth_out` | reciprocated (`+180`) **and** swapped |
| `depth_in` / `depth_out` | swapped |
| `pitch_in` / `pitch_out` | swapped **and negated** |
| `left` / `right` | swapped only when the user opts in |
| `up`, `down`, `length`, `marker_index`, `comment`, `kind` | unchanged |

`azimuth_in`/`azimuth_out` are two **forward** readings and geometry uses their
circular mean, so swapping them alone is a no-op - the reciprocal is what
actually turns the shot around. The exception is a pair exactly 180 degrees
apart (a gross reading blunder): its circular mean is undefined, and
reciprocating maps the pair to itself, so such a shot is **swapped** instead.
That keeps both recorded values and flips the arbitrary tie-break the mean is
resolved with, which is what turns the bearing around.

**Azimuths are stored in `[0, 360)`.** The circular mean wraps with `rem_euclid`,
not Rust's `%`: `%` is *truncated*, so for a reading pair more than 540 degrees
apart it left the intermediate difference outside `(-180, 180]` and returned the
**antipode** of the true bearing. Nothing about a stored value changed meaning -
an azimuth is still degrees clockwise from north and the old rendering was simply
wrong - so, unlike the v11 to v12 pitch flip, the fix must not rewrite readings to
preserve the old geometry. Instead the ambiguity is taken out of the file:
schema **v14** normalises every stored reading into `[0, 360)`, and
`DmpShot::to_shot_data` now does the same at import (Compass and TML already did),
so no build can reach the truncation case again. Normalising is a no-op for
geometry - `600` and `240` are the same reading - so the same `.stalx` renders
identically either side of the fix. Affected data is narrow and already flagged:
both readings inside `[0, 360)` put their difference in `(-360, 360)`, so a shot
that could be misread always has an out-of-range reading, which
`Validator::validate_shot` reports as `INVALID_AZIMUTH`.

Beyond the shots, the line's chain is reversed: its start becomes the old last
station and every shot ends at the station it used to start from. Stations are
entities, so every merge (junction), loop closure, zero datum, hand move and
comment stays on its physical station with nothing to remap. What the backend
cannot reach are positional `StationRef`s held outside the model: the gas plan's
pins (origin, endpoint, way points, marked points, stage-drop overrides) and the
UI's selection. The plan's pins are mirrored frontend-side so the plan stays on
the physical stations the diver picked; selection and merge staging are cleared.

Pins inside a *saved* `.plnx` need **no** rewriting: a plan names a station by
the two shots it sits BETWEEN and by its Station ID, and a reverse changes
neither. (The older `AfterShot(uuid)` form, still read from older plans, would
resolve to the station next door after a reverse, since the anchoring shot
travels with its record; a plan pin's own shots vouch for its Station ID, so
the id wins where it can.)

A station at the END of a line has only one neighbouring shot; its Station ID
says which end it is. The one case that cannot be tracked by shots alone is
splitting that shot: the split keeps the original UUID on the shortened tail,
so afterwards no shot in the file has that station as an endpoint, and the
Station ID still names it.

Ignored warnings are keyed by shot uuid, which travels with its shot, so an
ignore stays on its shot through a reverse.

`CommandResult.reversed_lines` names the lines a command renumbered -
on the forward reverse, on a batch of them, and on an undo or redo of either
(undoing a reverse re-reverses the numbering). A reverse keeps every station's
world position, so there is nothing in the geometry for a consumer to diff; the
field exists so the frontend mirrors its positional refs exactly instead of
inferring a reverse from moved stations, an inference that cannot tell a
reversed line from one that was reversed *and* moved in the same action. It
is omitted from the payload entirely when nothing was renumbered.

The line's `direction` (In/Out) is metadata and is deliberately **not**
flipped - it records how the survey was swum, which a renumbering does not
change. Nothing in the geometry pipeline reads it.

Frozen shots do not block a reverse: the physical line is preserved exactly, so
the frozen invariant still holds. Undo is one changeset entry: the reversed run
plus the flip's exceptions.

**Entry points.** Sections-panel, map-station and map-shot context menus
("Reverse Line", plus "Reverse N Lines" when several lines are
multi-selected), and a button in the Edit Line dialog that is disabled while
that dialog has unsaved edits.

A multi-line reverse is **one action**: it goes through `execute_batch`, so
either every selected line reverses or none does, and a single Undo restores
them all.

**On import.** `ImportLineConfig.reverse` applies the same transform before
the line is created. `placement` indices must already address the final
(reversed) order - only the wizard knows which side of a line-to-line
connection this batch renumbers (`src/utils/reversePlacement.ts`) - while
`station_comments` indices are given in the file's original order and mirrored
backend-side. Left/right is never swapped on the import path (no dialog to ask).
The toggle is offered by the DMP wizard only; the TML, Compass, Walls and GPX
importers build their configs with `reverse: false`.

Ticking the toggle changes numbering only, never where the passage lands.
Connections to an existing or same-batch station make that station part of the
line (a junction) and datum-based placements place it by the datum; `Origin`
and `Manual` place the FILE's first station (the reversed line's last) at the
chosen point, so the reversal cannot move the line a full end-to-end
displacement away.

Both sides of a connection renumber independently. A wizard connection whose
target is created **by the same batch** has its target index mirrored too - and
that includes a target the wizard rewrites into a `from_existing` placement
because it was already created earlier in the run. A connection to a line
that was already in the project keeps the index the user picked.

#### Merge Stations Dialog

Shown when merging two **unconnected** stations (different line groups).

```
┌─ Merge Stations ─────────────────────────────────────────────────┐
│                                                                  │
│  Keep (the station kept is shown on every line):                 │
│  (o) Far Room / 2 (Station ID 31)                                │
│  ( ) Upstream / 0 (Station ID 40)                                │
│                                                                  │
│  Upstream will show Far Room / 2.                                │
│  Upstream / 0 is archived.                                       │
│  Detach Line from Station brings Upstream / 0 back.              │
│                                                                  │
│  Far Room / 2 is already where Far Room and Main Line meet.      │
│  Upstream moves 24 m onto Far Room / 2's position.               │
│  Depths 4.0 m (Upstream), 12.5 m (Far Room), 12.5 m (Main Line)  │
│  become 9.7 m: the joined station takes the mean of its depth    │
│  readings.                                                       │
│                                                                  │
│  [ Cancel ]                                      [ Merge ]       │
└──────────────────────────────────────────────────────────────────┘
```

The dialog says what the merge does before it does it, from the merge check
(`ConnectivityResult.merge_preview`, the merge run on a copy): the lines of the
piece that moves (named, up to three, then counted: "Upstream and Upstream
Side move 24 m", "A, B, C and 2 more move"; demo finding N-13), how far (not said below 1 cm, nor after a snap-to-merge drag,
which already moved it; when both pieces are placed by their own GPS the datum
notice says it instead), and onto whose position; that a picked station is
already a junction, and of which lines (`MergePreview.junctions`, the picked
slot's line first; demo finding V-2); and, when the two stations' depths
differ by more than 0.5 m (`JUNCTION_DEPTH_SPREAD_M`), every depth reading the
joined station's mean takes, each with its line (`MergeDepths.readings`: A's
line, the other lines at A, B's line, the other lines at B), and that mean (as
0.6.0 computed a merged station's depth). At a junction the two stations'
depths alone do not add up to it: "Depths 4.0 m and 12.5 m become 9.7 m" read
12.5 m twice, once on each line through the junction. Every merge-tool pick
that can merge opens this dialog, so no merge happens without it.

The **Keep** radios choose the kept station (4.2), one per station, each its
pill (line, own name, Station ID; a station a loop closure shows as another
adds "shown as K through a loop closure"). Preselected is the station holding
a zero datum or GPS fix when only one does, else rule K's; when a loop closure
between the two already shows them as one, its kept end is kept and the dialog
says why. Under them, from the preview of each keep (`MergeKeepPreview`): the
lines that will show the kept station, that the other "is archived" ("with its
comment" when it has one), that Detach Line from Station brings it back, the
stations archived inside it that stay inside it, each name a line will show
twice (its own station and the dotted junction), every other comment the merge
hides, and a row per collision with its two answers.

If the two stations are already connected (same line group), MergeStations is rejected and the frontend should show the Closure Dialog instead.

#### Closure Dialog (ClosureDialog.tsx)

Shown when creating a loop closure between two **connected** stations.

```
┌─ Create Loop Closure ────────────────────────────────────────────┐
│                                                                  │
│  Station A: Line "Main Line" #14 (depth: 12.3m)                 │
│  Station B: Line "Side Passage" #0 (depth: 12.8m)               │
│                                                                  │
│  Path length: 156.2m                                             │
│  Misclosure: 2.4m (1.5%)                                        │
│  Horizontal: 2.1m  Vertical: 0.5m                               │
│                                                                  │
│  Closure strategy: Batch (distribution deferred)                │
│                                                                  │
│  [ Cancel ]                              [ Create Closure ]      │
└──────────────────────────────────────────────────────────────────┘
```

When the backend would refuse the pair (#737), the connectivity check carries the
reason (`ConnectivityResult.closure_refusal`) and the dialog shows it above the
station details in an error box (`closure-refusal`) with **Create Closure**
disabled. The one refusal is a closure that would join the two ends of one shot
(directly, or through merges and other closures): "This closure would join the two
ends of one shot (A:1 to A:2) and squeeze that shot to zero length. Pick two
stations that are not the ends of a single shot." A pair that other merges and
closures already tie together is still accepted. The backend refuses the same
pairs regardless of the dialog. See [closures.md](closures.md#create-loop-closure).

#### Export Workspace (ExportPanel.tsx)

Export is a workspace, not a dialog, and it is not in the mode switcher. It is
entered from any mode in the switcher by the project menu's **Export** row or
Ctrl+E, and it remembers that mode (`uiStore.exportReturnMode`).

```
┌─ Export ─────────────────────────────────────────────────────────┐
│                                                                  │
│  Export Type: [Map Image ▼]                                     │
│    • Map Image (PNG, SVG, PDF)                                  │
│    • Survey Data (CSV, JSON, TML)                               │
│                                                                  │
│  Format: [PNG ▼]                                                │
│                                                                  │
│  Options:                                                        │
│    [ ] Include station comments                                 │
│    [ ] Include shot comments                                    │
│    [ ] Include station IDs                                      │
│    [ ] Include station names                                    │
│    [ ] Include line names                                       │
│    [ ] Include shot data (azimuth, length, depth)               │
│                                                                  │
│  Resolution: [High (300 DPI) ▼]                                 │
│                                                                  │
│  [ Cancel ]                                      [ Export ]      │
└──────────────────────────────────────────────────────────────────┘
```

The dialog and Export mode both start from Settings > Export (format, PNG
resolution, penetration-distance labels). The dialog starts over each time it
opens. Export mode keeps its options until another project is opened: a default
changed meanwhile applies there too, except to an option already changed for
this project.

When the file is written the dialog closes and a success toast names it
("Exported to demo-cave.tml"); a failed export shows an error toast and keeps
the dialog open; a cancelled save picker shows nothing (demo finding I-13).
In a read-only file the TML notice about lines without a zero datum does not
suggest setting one, since that edit is turned off there (I-10).

---

## 7. Workflows

### 7.1 First Launch

1. Application opens to Global View (empty)
2. Empty state title: "Open or drop any survey file"
3. Two controls: a drop zone [Open or drop a file] and [Start a new project instead]
4. No tutorial - interface should be self-guiding

### 7.2 Creating New Project

1. User clicks [New Project]
2. Dialog: Enter name, optional location description
3. Project created, opens in Single System View
4. User can now import lines or add manually

### 7.3 Importing DMP File (Wizard Flow)

**Step 1: Line Selection (DmpSelectionDialog)**

1. User clicks [Import] or drags .dmp file onto application
2. DMP parsed, Step 1 dialog opens showing each MNemo section as a line
3. User sets defaults:
   - Default surveyor (remembered for session)
   - Default date
4. User selects which lines to import (checkboxes)
5. If file hash matches previous import, warning shown
6. User clicks [Continue] to proceed

**Step 1b: Zero Datum Setup (ZeroDatumSelectionDialog / ZeroDatumConfigDialog)**

Runs only if the project has no zero datum yet:

7. ZeroDatumSelectionDialog shows the selected lines as cards; user picks
   the one that should carry the datum, or clicks Skip - lines still get
   placed in Step 2 below, just with no real-world GPS anchor until a datum
   is set later (see §7.10)
8. Picking a line opens ZeroDatumConfigDialog: choose the station, enter
   its GPS coordinates, and optionally edit the line's metadata and shots
9. Confirm creates the line with its GPS-derived position and proceeds to
   the connection wizard for the remaining lines

**Step 2: Connection + Placement Wizard (DmpNewImportDialog)**

10. Step 2 dialog opens with the next selected line
11. User configures each line:
    - Edit metadata (name, surveyor, date, color, direction)
    - Review/edit shot data in table
    - Azimuth shown as average; editing sets both in/out
    - Warning icons for azimuth/pitch discrepancies
12. User selects a placement method (exclusive): Suggested connection (when one
    is offered), From existing station, Manual placement, or Do not place
13. User clicks [Place segment]
14. Line created in backend immediately
15. User navigates to next line or clicks [Done]
16. Each placed line is auto-saved

**Undo/Redo within Import:**
- Local undo/redo tracks changes within the dialog
- After placement, the line becomes part of project undo stack
- Closing app during import prompts confirmation to discard

**Error Handling:**
- Warnings (e.g., azimuth mismatch) are shown but don't block
- Errors (e.g., invalid data) block the Place segment button

### 7.4 Manual Data Entry

1. User clicks **Add line** (Sections panel, Data toolbar, or the empty Data
   workspace), or **Add Line to Section...** in a Section header's menu, which
   fills that Section in
2. The New line form opens with an empty shot table
3. User enters metadata and shot data row by row
4. Quick entry mode: Tab advances cells, Enter advances rows
5. User says where the line starts: a station to join, joined to nothing, or a
   click on the map (see [Create Line Dialog](#create-line-dialog-manual-entry))
6. The line is created and shown in the workspace it was started from
7. Auto-saved

### 7.5 Connecting Lines (Merge vs Loop Closure)

The Merge Tool connects two stations. The behavior depends on whether the stations are already in the same connected group:

**Merging unconnected stations** (different line groups):
1. User activates Merge Tool (M)
2. Selects two stations from different, unconnected line groups
3. MergeDialog appears with the Keep choice, what moves and how far
4. Confirm → the two stations become ONE station, a junction of their lines:
   the piece that moves (the free one onto the placed one; between two free
   pieces the first pick's) lands on the other. The station chosen under
   **Keep** is shown on every line through it; the other is archived in it
   with its own Station ID, name and comment (nothing is joined), and the
   lines whose own station it was show the kept station in the kept
   station's home-line colour. Which station is kept moves nothing
5. Picking another slot of the same station clears the pick, as clicking the
   same slot does: they are already one station

**Detaching a line** (the inverse; "Detach Line from Station..." in the station
menu, or a line's button in Station details) follows the three cases of 4.2,
and nothing moves: a line whose own station a merge archived gets that station
back, or, when a later merge archived it inside another junction, that junction
(its Station ID, name and comment), together with every line it or a station
archived inside it names (they were one station before the merge; the dialog
names them), the stations inside it staying inside it (detach one of their
lines again to take it off on its own); a native line whose other lines all
show the junction through archived stations keeps the junction (its Station ID,
name and comment), and the other lines come off together on ONE station, the
archived station a picker chooses ("The lines that come off show:", default
rule K), with the other archived stations inside it; any other line gets a new
station with the junction's own name and no comment. The datums and closure
ends that came from the lines that come off (their `via`) move with them; the
orphan-closure sweep then promotes a closure left as the only connection of the
detached piece. On a hub of three or more lines the dialog asks "Choose what
comes off" and says, under the choice, what every line ends up with there, name
and Station ID, from the backend's per-line preview (`DetachLinePreview.lines`,
the detach run on a copy; demo finding V-1): "Far Room: 0, Station ID 19 (comes
off with Upstream)", "Upstream: 0, Station ID 19 (comes off with Far Room)",
"Main Line: 8, Station ID 8 (stays)", and that Upstream's own station (Station
ID 22) stays archived inside the one they get back, for a second Detach of
Upstream to bring back. The row of a line that keeps the junction reads as what
comes off ("Far Room and Upstream, together (Main Line keeps this station)"),
so the history row, which names the lines that come off, names what the user
picked. The dialog preselects the line clicked when it comes off alone with its
own station back (an archived station names it); otherwise the first such other
line, which is the likely intent (demo findings I-7, V-1); with none, the line
clicked. It shows the comment that comes back ("With its comment: ..."), a row
per collision of the returning station's name with a native station of its
lines, with two answers ("Rename the station that comes back (Side / 0, Station
ID 15) to 0a", "Rename the 0 that is on Side now (Station ID 29) to 0a"), and,
when a line already shows the name with a letter, that a letter given earlier
because of the junction stays.

When the choice does not change the result there is no choice (demo finding
N-2): on a junction of two lines where one keeps the station when detached
and the other gets back exactly the station it had, both choices leave the
same two stations, so the dialog asks for both lines' previews first, then
says in one sentence what happens ("North Passage comes off: it gets back 0
(Station ID 9); Main Line keeps station 3."), with the comment it gets back
when it has one, and Detach / Cancel. Detach then detaches the line that
comes off, whichever slot the dialog was opened on. Everywhere else the list
of lines stays. The history row always names the line that comes off, never
the one that keeps the station, and the station as `Line / name` on a line
that stays on it (demo finding V-6: another line may show its own station 0):
a detach of the keeping line (the other lines come off with the station they
had) reads `Detach line "North Passage" from Main Line / 3`, and on a hub
`Detach lines "B" and "C" from Main / 4`.

**Creating a loop closure** (already connected stations):
1. User activates Merge Tool (M)
2. Selects two stations that are already in the same connected group
3. ClosureDialog appears with closure preview data (path length, misclosure, error %),
   and says why the merge became a closure: "These stations are already
   connected, so merging them would make a loop. A loop closure is created
   instead." The "Checking merge compatibility..." toast leaves as the
   dialog opens (demo finding I-9)
   - If the two stations are the two ends of one shot (directly or through
     junctions and other closures), the dialog says why and Create is disabled:
     the closure would squeeze that shot to zero length (#737)
4. User selects error distribution method, and under "Both ends show:" which
   end both ends show, or "Keep both names": by default rule K's end, or, when
   that is not allowed (the other end is already another closure's loop end,
   or the kept end already shows it), "Keep both names", with a note saying why
5. Confirm → Loop closure created, shown as dashed line on map; the end not
   kept becomes a loop end (4.2), which Remove Closure brings back, with a
   row per name it would then repeat on its lines
6. Closure stations show `closures_with` references (direct + transitive, derived)
7. Detail Panel shows "Loop Closures" section for involved stations

**Connecting Lines with Reference Shots:**
1. User imports/creates new line with the connection survey
2. In data table, user cycles the connecting shots' J/R cell to Reference
   (click cycles blank -> J -> R -> blank; shift-click reverses; the fill
   handle stamps one kind down a whole run)
3. User places line using "From Station" to connect one end
4. User uses Merge Tool to connect other end to second line
5. If lines are unconnected → MergeDialog (simple merge)
6. If lines are already connected → ClosureDialog (loop closure with error preview)
7. Reference shots drawn faded (fainter than jumps)
8. Jumps and references toggle independently in display options

   Note (#27): this workflow ends with the run merged on BOTH ends, which is
   exactly what the import-time chain rule reads as a Jump. The rule cannot
   tell a swum jump from a tape tie, since both bridge two real points, so a
   run built this way needs its kind set explicitly in the data table.

### 7.6 Editing Existing Data

**Via Data Table:**
1. User expands Data Table panel
2. Selects line from dropdown
3. Clicks cell, edits value
4. Map updates in real-time
5. Auto-saved

A saved shot always has a length, an azimuth and two depths, and a station a
name, so no table (Survey's data table, the Data workspace) ever shows one of
them empty (#918). Delete on such a cell opens its editor to replace the value:
red, with the old value as a hint, and Escape, Enter, an arrow key or Undo keeps
it. Undo resolves an open cell editor before it touches the history. Delete on
several cells, and the row menu's Clear entry, clear the optional fields in one
undo step and name the readings they keep; the shot kind is left alone, since
"Normal" is a kind and not an empty value.

A comment of several lines (typed so, imported, or the two comments Combine
Lines' "Both" joins) shows its lines separated by " / " in its one-line cell
("T-junction, line arrow points out / Silt bank, low visibility"); hovering
the cell shows it whole, and the comment editor, the Station details and a
copy keep its line breaks (demo finding N-9).

**A paste is written whole or not at all (#917).** In the Data workspace and
Survey's data table every pasted value is checked against its cell first.
When all of them fit, the paste is written at once. When one does not, nothing
is written and the table shows a preview: the pasted values in place in the
accent colour inside a dashed frame, and each problem in red with the pasted
text in the cell. A strip above the table names the line and the rows, counts
the values and the problems, and holds **Next problem** (F8, Shift+F8 back),
**Paste** (Ctrl+Enter; off while a problem is left) and **Cancel** (Esc). The
first problem opens for editing with its reason beside it; Enter on a fix goes
to the next, and the last fix puts the keyboard on Paste.

- *Not valid*: text that is no number, a length that is not positive, an
  azimuth outside 0 to 360, an inclination past 90, a negative L/R/U/D, a
  distance past 1,000 km, or an empty cell where a reading is required.
- *Locked*: a frozen shot's geometry, a calculated column, or a column the row
  has no value in, when the pasted value differs from what the cell shows. Its
  only way out is **Keep**, which leaves that cell as it is.
- *Neither*: station rows between the shots of a paste (a line of readings goes
  to the next row that can hold it), and a value the cell already holds or the
  text it shows. So a row that went through a spreadsheet and comes back
  unchanged changes nothing, rounded digits and an old zero length included.
- After one cell is corrected, the same change is offered for the others
  written that way (F9): a unit after the number, a decimal comma, a dash for
  "not measured", keeping what is locked. A corrected reading is never offered
  for another cell.
- While the preview is open only its cells can be edited; sorting, filters and
  hidden columns keep its rows and columns on screen; Undo steps back through
  the corrections and then drops the paste; saving saves the project without
  it. Leaving the table keeps it and says so, and closing the project asks. A
  shot added or deleted meanwhile moves the pasted values with their rows; a
  newer copy loaded from SpeleoDB closes the preview and says so.
- Paste writes one batch, one undo step. (In Survey's table, rows a paste adds
  below the last shot are new shots, each created as it is when typed.) The
  preview closes once all of it is written: a refusal by the backend, or Cancel
  at the question whose station it is, keeps it open.
- An average pasted beside a change to one of its own legs gives way to the
  leg, and a message says so.

Refused text in **Add line** and in the shot editor (Edit Line, the import
tables) stays in its cell instead, since nothing there is saved yet: the cell is
red, the reason is beside it, and Create or Save waits. Add line's footer names
the row, column, text and rule, with **Go to cell**.

A typed value that is refused keeps its editor open with the rule beside it
until the value changes, also when the pointer or the focus goes elsewhere; Esc
brings the stored value back. A zero length says how to write a tie (0.001 m),
and a length that its decimals would show as zero keeps its digits everywhere a
shot's length is shown.

**Via Map:**
1. User clicks station/shot with Select tool
2. Detail Panel shows properties
3. User edits in Detail Panel
4. Map updates in real-time
5. Auto-saved

**Via Right-Click:**
1. Right-click station/shot
2. Context menu → Edit, Delete, Mark Reference, etc.
3. Dialog or inline edit as appropriate

**Pasting past the end of a line (Data workspace).** A paste never changes
another line than the one it starts on unless the user chooses that. Lines are
told apart by their id, not by header rows, so the rule holds with headers off,
in Shots only, past a collapsed or filtered-out line and in a sorted table.

- A paste that fits is written at once. One that would leave the line writes
  nothing: it is **staged**. The table draws old and new values in place, a
  fence marks where the line ends (sorted: where the paste leaves it), and a bar
  names the lines and row counts. Clipboard lines that are blank from there on
  are ignored.
- Whole shots pasted among station rows land on the shots. When two of the
  clipboard's lines with shot readings follow each other directly, it holds no
  station rows, and a blank or comment-only line in it is a shot without
  readings. Otherwise such a line is the station row it is in a copy of this
  table.
- Three modes, keys `1` `2` `3`: **Fit** writes the rows on the starting line;
  **Append** also creates a shot per extra row after the line's last one, with
  the names the stations will get; **Spill** also writes the next rows of the
  table, and names any line it passes over because its rows are hidden. The
  stage opens on Fit (on Append when nothing fits), never on Spill.
- Append needs survey order and every shot of the line from the start of the
  paste on screen, since an extra row could be the reading of a hidden shot. A
  value filling a selection across lines cannot append.
- `Enter` applies the mode as ONE `execute_batch`, so one undo step, creations
  included (see [undo-redo.md](undo-redo.md)). While a new shot lacks a length,
  an azimuth or a depth, or a pasted value is refused, it opens the next such
  cell instead. `Esc`, or Undo, drops the stage and touches no history. A
  pending cut survives a cancel.
- While staged, only staged cells can be edited, Replace is off, and the hidden
  columns the paste writes or a new shot needs are shown. Another paste replaces
  the stage, or fills the draft rows it starts on. The stage is dropped, with a
  notice, when the table shows other rows or becomes read-only. It outlives a
  switch to another mode.

Code: `model/stagedPaste.ts` (rules), `useStagedPaste.ts` (life cycle),
`gridPasteOverflow.ts` (what the grid hands over), all covered by
`e2e-playwright/data-paste-overflow.spec.ts`.

### 7.7 Deleting Data

**Deleting a Shot:**
1. Select the shot and press Delete, or pick Delete from its menu. Every way in
   (the map, the map menu, Shot details, Survey's table, Data) opens the same
   **Delete Shot** dialog; several shots next to each other open **Delete
   Shots**, which asks the same question. A line's only shot opens a confirm
   that names the shot and says the line goes with it, and every shot of a line
   opens the Delete Line confirm.
2. In the middle of a line the dialog draws both results side by side, each
   with its consequences under it, and nothing is picked: **Split into two
   lines** (key S) or **Close the gap** (key G). The sketch is a plan of a few
   stations either side of the shots, with moved and removed stretches dashed
   and an arrow from where a station was. Both sketches share one scale. The
   rows under them are the same for both choices, in one order: the stations
   after the shots (and those before them, when they move), the lines that come
   along, each connection, loop closure, zero datum and comment either choice
   changes, a station depth that changes (a depth is the mean of the readings
   there), names a junction gives back, and the lines left with their lengths.
   A distance or length never rounds to zero: a 0.04 m tie reads `0.04 m`.
   The facts are the backend's dry runs of the two deletes
   (`DeleteOutcome`), not read off the row order: with the only zero datum past
   the shot, it is the earlier stations that move. Without them (the preview is
   out, or failed: **Retry**) nothing can be deleted
3. Cancel has the focus at first in every delete dialog, so Delete then Enter
   leaves the survey as it was. S or G picks a choice, Enter confirms it, and
   the button names it (**Delete and Split**, **Delete and Close Gap**)
4. There is no choice to make, only the consequences and one button, when the
   shots are at an end of the line, or when the one shot's length is exactly 0,
   its depth does not change, and closing the gap moves nothing and takes no
   connection, closure, datum, comment or name with the station. A short
   positive tie always keeps the choice
5. **Close the gap** is off, with the reason in place of its sketch, when the
   shot is in a loop ("This shot is part of a loop") or the two sides reach
   different zero datums ("Both sides are anchored to a zero datum."); a shot in
   a loop gives only the loop reason, even when both sides reach the one datum
   through it (when the loop holds it rigidly the shot is locked, and no dialog
   opens: see below). A range whose two sides reach one datum through a loop closure
   says "Both sides are tied to the same zero datum through a loop closure."
   (demo finding I-8; 0.6.0 said "Both sides are anchored" in each case). A
   range at an end of the line that would take a zero datum is refused, naming
   the datum's station
6. **Split into two lines** names the halves in the same dialog, "<line> A" and
   "<line> B" by default, each made unique against the other lines (both
   editable; an empty name, another line's name or the two names equal is
   refused inline and disables the button). Half A keeps the line's colour;
   half B, a new line, gets the colour a new line gets (the next palette
   colour no line uses), as Split Line Here gives it. When the split leaves a
   loop closure as the only connection between the two halves' pieces, that
   closure becomes a junction and the piece past it moves onto it by the
   misclosure (as in 0.6.0); the rows say both
7. Closing a gap that leaves a loop closure spanning a single shot - e.g. closure
   A:1-A:4 after shots 1..2 are gone - removes that closure with the delete. The
   dialog says so before you confirm ("Removed: it would span a single shot"),
   and a warning toast says so afterwards ("Removed
   loop closure A / 1 to A / 4: closing the gap left its two stations at the two
   ends of one shot."). Both name the closure by its stations before the
   delete. One Undo restores the shots and the closure (#737)
8. A delete removes one station from the line (station 0 for the first shot,
   else the shot's end station). If that station is a junction it stays for the
   other lines, with its comment and datums, and the line simply leaves it; if
   the lines left all show it through archived stations (each was merged
   there), the archived station they name comes back as it (rule K among
   several, 4.2), its datums, closures and placement following, as Detach gives
   a line its own station back (the demo's I-1); the junction's comment moves
   to the restored station when that has none, and the confirm names a comment
   this hides; a station on no other line is deleted with its comment, datums
   and hand moves, and its closures are dropped. Then the orphan-closure sweep
   runs: a closure left as the only connection of two pieces becomes a junction
   ([closures.md](closures.md#when-a-closure-becomes-a-merge-promotion))

**Deleting a Station:** Not supported. Selecting a station and pressing Delete
opens the Delete Station dialog, whose Delete button is disabled; it tells the
user to delete the connected shots instead.

**Delete and Clear in the tables:** one rule (`deleteActionFor`) decides what
the Delete key does, which of the two entries comes first in the row menu, and
which one prints the shortcut:

- **Cells**: Delete clears their values. The menu still offers to delete the
  shots they are on. Clear is off, with the reason, when nothing there can be
  cleared (required readings, empty or read-only cells).
- **Whole rows**, however they were selected (the row label, Shift+Space, both
  extended with Shift+Arrow, a drag across every column, select-all): Delete
  deletes, and never empties the row instead. Where a table deletes without
  asking (the Cylinders table, the shot tables of the Edit Line and Create Line
  dialogs, unsaved rows of the Survey data table), only the row label and
  Shift+Space select rows; a drag or select-all there still clears cells. Unsaved
  rows between saved shots stay when those are deleted. One shot row, or several next to
  each other on one line, opens the dialogs above; the station rows between them
  are implied. In Data a line's header row opens the Delete Line confirm.
- **What can't be deleted** stays in the menu, off, with the reason under it,
  and Delete says the same in a toast and changes nothing: a station ("A station
  goes when you delete a shot next to it"), rows of more than one line, shots
  with others between them (a sorted or filtered table), a shot with locked
  geometry (`any_shot_frozen`: rigidly held to a zero datum on both sides over
  shots and snapped or tied closures, unless its whole line goes), a read-only
  project or view. The map menu, Shot details and the Delete key on
  the map refuse a locked shot the same way.

After a delete in Data the table stays where it was, on the row that took the
deleted one's place.

**Deleting a Line:**
1. Right-click line in Sections Panel → Delete
2. Confirmation naming the line: "Delete the line "Upstream Side" and its 2
   shots (13.0 m)?" (demo finding I-9; deleting a line's last shot names it
   too), plus a list of what goes with it: its connections to other lines
   (the shared station stays for them), the closures and zero datums on stations
   only this line passes, its map placement, and hand-moved station positions
3. Confirm → Line removed

### 7.8 Merging Cave Systems

1. User is in Global View
2. Multi-select two systems (Ctrl/Cmd+click)
3. Right-click → "Merge N projects"
4. Dialog:
   - Shows both system names and statistics
   - Enter new merged system name
   - Optional checkbox: "Archive original project files (rename to
     .stalx.archived)" - off by default
5. Confirm → Systems merged into a new version 2 file. Each source (version 2
   or an older SQLite file) is read like an open would read it, so the source
   files are only read - renamed only if you choose to archive them. A source
   made with a newer Stalagmight, or one that breaks the survey's rules, is
   refused with the open's message. Station IDs are offset, closure and Section
   ids re-minted, and no junction is made across sources.
   A system with a GPS zero datum is placed at its real position: the first
   one's datum station becomes the origin, and every later one lands at its
   GPS position relative to it. A system without a datum keeps its own layout.
6. Auto-switch to Single System View
7. User connects the systems using Merge Tool

### 7.9 Moving Unanchored Lines

Unanchored lines can be repositioned via the **Adjust Line Position** dialog (`LineAdjustDialog`; right-click line → "Adjust Position..."). Individual unanchored stations can be moved with the Move Station tool (T).

### 7.10 Setting a Zero Datum

The zero datum establishes the coordinate system origin and enables GPS-accurate positioning:

**Setting Zero Datum via Map:**
1. Right-click on a station → "Set Zero Datum"
2. The Edit Station dialog opens with "Set as Zero Datum" ticked and the GPS
   field focused: enter the coordinates in one field (DD, DMS, DDM, UTM, Plus
   Code or map URL; MGRS and What3words are recognized and validated but not
   converted - see 2.7)
3. Click Save
4. Station marked with the enlarged golden zero-datum station dot
5. Map auto-zooms to fit survey in new position
6. The station's piece is placed on the GPS (when this is the first datum, it
   becomes the frame and the survey is translated so it is at the origin)

A depth-reference input (meters below surface, alongside lat/lon) is not yet
built anywhere in this flow; it is tracked as an enhancement in #524.

**Setting Zero Datum during Import:**
1. If the project has no zero datum yet, the DMP wizard opens
   ZeroDatumSelectionDialog after line selection: pick which selected
   line should carry the datum, or Skip - lines still get placed
   (Origin/From Existing/Manual, per line, in the connection wizard) but
   the survey has no real-world GPS anchor until a datum is set later (see
   §7.3 Step 1b)
2. Picking a line opens ZeroDatumConfigDialog: choose the station and
   enter its GPS coordinates
3. Confirm positions that line using the GPS-to-local transformation; the
   rest of the import continues through the normal connection wizard

**What Happens Internally:**
1. A datum is stored on the station, with the slot's line as its `via` hint
2. GPS coordinates (WGS84) are converted to local ENU meters via the geodetic
   transformation
3. The first datum of a piece places it (its `Placement` is dropped); a later
   one in an already placed piece is a GPS fix and moves nothing in the Raw
   Data View
4. The frame datum's station is the (0,0) origin of the local coordinate system
5. Every station's position is re-derived from its piece's anchor (4.3)

**Updating an Existing Zero Datum:**
1. Right-click on the zero datum station → "Set Zero Datum" (reopens the Edit
   Station dialog)
2. Modify coordinates and confirm
3. A placement datum's piece moves onto the new GPS (its correction cleared); a
   new GPS on the frame datum's own station moves the other placed pieces by
   the change; a GPS fix's new GPS changes only its gap
4. Undo restores previous GPS coordinates

Changing only the accuracy of a datum (its GPS unchanged) moves nothing, for a
placement datum and a GPS fix alike; only a new GPS reading re-places a piece.
Set Zero Datum on a slot edits the datum that slot has: the first datum on the
station attached via the slot's line, else the station's first datum, else it
adds one. So on a junction it edits the station's existing datum instead of
adding a second. A station holds two datums only after a merge of two placed
pieces at stations that each had one, or from a migrated file.

**Removing a Zero Datum:**
1. Right-click the zero datum station → "Set Zero Datum", untick "Set as Zero
   Datum", and click Save
2. Station loses the enlarged golden zero-datum styling (back to a normal
   station dot)
3. If this was the only datum, coordinate system reverts to (0,0) origin
4. Undo restores the GPS coordinates

---

### 7.11 Splitting and Combining Lines

**Split Line Here** (station or shot context menu, Survey mode): cuts a
line in two at a mid-line station, or at a point along a shot (a station
is inserted there first; within 1 cm of a shot end the cut snaps to that end).
Nothing is deleted. The first half keeps the line id and ends on the split
station; the second half starts on **the same station**, which becomes a
junction of the two halves, and copies the line's direction, quality and north
reference (every shot keeps its own surveyors, explorers and date). The split
station keeps its Station ID, comment and zero datum, and both halves show it
by the name the line did, so there is no side to choose for them; a legacy hand move there is copied to the second
half, so it does not shift. Names default to `<name> A` / `<name> B` made
unique (` (2)`, ...; line names are required and project-unique, 4.1), each
half has a colour picker: A keeps the line's colour, B defaults to the colour
a new line gets (the next palette colour no line uses, never A's). The dialog
says the halves share the split station. The halves stay connected, so nothing
moves, no closure changes, and routes and gas planning continue across the
cut. Declared consequences (4.5): an edit to one half moves the other, Move
Segment on the second half is refused when the first half holds a datum, and
merging the halves' far ends goes to the closure dialog. One undo step.

The commands that can leave a loop closure on one point - Delete Shot, the
delete-and-split commands, Delete Line, Merge, Detach and Remove Zero Datum -
remove such closures in their sweep and say so in a toast, by the stations the
closure had before the edit ("Removed loop closure A / 0 to B / 3: the merge
made its two stations one point."). A version 2 file cannot hold a closure from
a station to itself (it breaks an invariant), so none is ever cleaned up on
open ([closures.md](closures.md)).

**Combine Lines** (an end station's context menu, or **Combine 2 Lines...**
in the line menu when exactly two lines are selected): the two chosen
lines meet end to end and
become one; other lines there stay attached as branches. They meet when an
end station of each is the same point: one station (a junction of the two
lines, the state a split leaves); two stations side by side, within 1 mm
horizontally; or tied by a loop closure, the survey's own statement that the
two are one point, apart by the loop's misclosure. Every other line through
the joined station stays on it, now a station in the middle of the combined
line (a branch, or a crossing); a line ending there on a station of its own is
left as it is, and the dialog says so. The station
menu offers, by how many lines end at the point: with one other, **Combine
Line With <name>...**, opening the dialog directly; with three in all,
**Combine Lines...** and a submenu of every pair ("A with B"); with four or
more, **Combine Lines...** > "A with..." > the lines A can be combined with.
Each pair says how the two meet (merged, side by side, or across a loop
closure), or is disabled with its reason; the line named first is the one
the dialog keeps by default. The dialog shows the name, colour, the kept
line and any choices; everything informational (what moves, what becomes a
loop closure, branches, depth, direction, credit) is folded under **Details**.
Two lines that meet at more than one end (a
loop of two) join at the end the station menu was opened on; the Sections panel
picks a junction first, then co-located ends, then a closure. The kept line (the
lower id by default; the dialog can swap) keeps its id, shot numbers, direction
and position; the other line is reversed first when the two meet end to end
or start to start. Every per-shot field travels, and every station reference
follows its station; the joined station is the kept line's join station
(its Station ID, name and comment, shown on every line through it). The other
join station is archived in it for the lines it was the own station of besides
the absorbed line, which show the joined station from then on (Detach Line
from Station brings it back with its comment, and the dialog says so); when it
was the own station of no other line it only keeps its Station ID reserved,
and the dialog asks which comment the joined station keeps when the two
differ. When a loop closure between the two join stations already shows them
as the other line's, that one is kept, and the dialog says why. Every other
station keeps the name its line showed it by.

Whatever stands in the way changes instead of blocking, and the dialog lists
it, for the line it shows as kept, before the user confirms:

- **A side moves.** Across a loop closure (or any other gap over 1 mm) the
  other line, and everything still connected to it, moves by the gap so the two
  ends meet. The kept side moves instead when a zero datum holds the other side
  and not the kept one, or, with no datum deciding, when the other side holds
  the station the Closures Computed View holds the survey at: moving it would
  shift the whole cave in Plan and Export. The dialog says which and why. Ends
  side by side move a side by their residual under 1 mm the same way: the two
  stations become one, so nothing is left a residual apart (#740). The dialog
  lists a move that small only when it turns a tie into a loop closure (a snap
  from the moving side, or, with zero datums on both sides, the moving line's
  junction), so the tie's listed reason has its cause beside it.
- **Ties become loop closures.** A junction or snapped (aligned) closure that
  would tie the combined line to itself, or keep the moving side tied to what
  stays, becomes an ordinary (`Batch`) loop closure: at a torn junction the
  moving line is detached from it (it gets a new station there, the old one
  stays with the lines that do not move) and the closure ties the two stations;
  the junction torn is the one nearest the moving line, so the least moves. A
  station both lines pass besides the join is torn the same way, since the
  combined line may not pass a station twice. The loop's misclosure moves to
  the new closure, and every closure's figures are recomputed. A snapped closure whose stations had come apart (more than 1 cm)
  counts as snapped when the combine brings them back together there, so it
  becomes an ordinary loop closure too rather than snapping again inside the
  combined line; Details name it as the loop closure left from a snap. So
  does a snapped closure the combine pulls apart, where the joined station
  keeps the other join station's position as shown, and Details say so
  (#736). When both sides are anchored by zero datums, the moving side's
  junction towards its own datum is torn into a closure too (a closure may tie
  two anchored groups; a junction may not). Where two loop closures end up tying the same two
  stations, one stays: the first that the Closures Computed View adjusts (the
  first of them when it adjusts none), so a legacy (proportional or equal) or
  snapped closure there gives way to an ordinary one, such as the closure a
  torn merge becomes (#749). A snapped closure that gives way no longer
  averages its two stations' depths. Details lists each closure that gives
  way and what takes its place ("This closure is replaced:"); two closures
  the Closures Computed View treats alike keep the first without a word.
- **Ties across one shot are removed.** A tie that, combined, would be a loop
  closure joining the two ends of one shot (for example the junction at the
  far end of a one-shot passage that meets both join stations) would only be skipped
  by the Closures Computed View, so the combine removes it instead (#746).
  Before the confirm the dialog says how many connections it removes, outside
  the folded Details, and Details list each under "This connection is
  removed:" (or "These N connections are removed:"), each with why: as a loop
  closure it would join the two ends of one shot. A warning toast names them
  afterwards, each station with its line's name, and the one Undo brings
  them back. A closure that already joined the two ends of one shot is left
  alone.
- **Bearings convert.** The combined line has one north reference, the kept
  one's: the other line's stored azimuths turn by the difference, so every
  station stays where it is.
- The kept line's quality factor wins; the fixed side's legacy hand move on
  the join station wins (the dialog says how far the other moves), and a line
  that meets the other join station moves with the joined station (#755; the
  dialog lists it); the other line's hand moves move to the kept line. Side by
  side, a zero datum or a GPS fix on the other join station keeps that
  station's own hand move instead, and so does the station the Closures
  Computed View holds the kept line's piece at when nothing has to move; the
  dialog says why (#773). Another hand move there would shift everything placed
  from it, or for a GPS fix bend that view near it. A GPS fix gives way when a
  line branches at the join station that stays, since a fix never moves the
  measured survey. A shared (merged) join station is on
  neither side: it stays where it is shown, whichever line it belongs to. A depth
  gap between side-by-side join stations is reported, whatever its size (the
  joined station's depth is the mean of its readings); a line with no shots is
  absorbed at its one station. Shot uuids are project-unique, so no shot gets a
  new identity.

Refused, with the reason in the menu row: both lines placed by their own zero
datum on one of their own stations (merge them first, so the later datum becomes
a GPS fix), two side-by-side join stations each holding a zero datum (the
combined station would hold two; remove one first; a junction that already
holds two keeps them), lines that
meet nowhere (merge two of their ends, or create a loop closure between them,
first), more than 99,999 shots, and a kept line that has used up its shot
numbers for the session. A line is never combined with itself. Every shot
keeps its own surveyors, explorers and date; the dialog summarises the combined
credit. Combining the two halves of a split gives the line back, with
whatever was merged at the split station still attached there. One undo step.
Rules and edge cases: [plans/2026-11-12_merge-split-sections.md](plans/2026-11-12_merge-split-sections.md).

## 8. Command System

### 8.1 Command Pattern

Persistent operations are variants of the `Command` enum, almost all executed
through `AppState::execute`: acquire the command lock, run the read-only gates,
record the entry's label and refs, snapshot the survey, apply the command
through its family's `apply`, validate (a violation rolls back), capture the
difference as one changeset, push it, stamp `modified_at`, mark the project
unsaved. Nothing is written to disk per command; the file is written on save.
Commands address stations by slot (`StationRef`), resolved to a Station ID at
execute time. Recipes that are several model steps (Split Line Here, Combine
Lines, the delete-and-split family, imports, Add .stalx, project settings,
surface elevation) are `AppState` methods that run the same pipeline with their
own label. `RepairIntegrity`, `UpdateProjectSettings` and `SetSurfaceElevation`
are not executable through `execute`, which rejects them with an error.

The variants cover project lifecycle (create/open/save/close/merge), lines,
shots, station merges and detaches, loop closures, zero datums, station names
and comments, the move operations, Sections, and a `Batch` wrapper that applies
a list atomically. The authoritative list - every variant with its fields - is
`src-tauri/crates/core/src/core/command.rs`; it grows with the feature set, so it is
deliberately not mirrored here. The pipeline is
[architecture.md](architecture.md#appstate-and-the-open-file) and
[undo-redo.md](undo-redo.md#the-execute-pipeline).

### 8.2 UndoEntry Structure

Each entry in the undo/redo stack (`core/undo.rs`) is a history entry plus its
canonical text:

```rust
pub struct HistoryEntry {
    pub timestamp: DateTime<Utc>,   // strictly increasing along the undo stack
    pub kind: String,               // the command kind, for the icon ("create_line", ...)
    pub label: String,              // worded at record time, names before the edit
    pub refs: HistoryRefs,          // stable ids it names: stations, lines, shot uuids, closures, Sections
    pub preview: RecordedPreview,   // rows the changeset cannot say (batch rows, a move's offset)
    pub changes: Changeset,         // the id-keyed before and after images
}
```

**Timestamp Handling:**
- Every entry is stamped when it is pushed, strictly after the newest undo
  entry and after the SpeleoDB inherited-history watermark
- Timestamps persist with the entry in the file's `history` member
- Format: ISO 8601 / RFC 3339 UTC with nanoseconds

### 8.3 Changesets

One payload type for every command: a `Changeset` of id-keyed before and after
images (stations by Station ID, lines and their shot runs by line id and shot
uuid, the lists as hunks, the project fields, the counters), captured
generically by diffing the survey before and after the edit, and applied either
way with preconditions: a step refuses, and changes nothing, unless the live
survey is exactly the recorded state on everything the changeset touches.
`src-tauri/crates/models/src/survey/changeset.rs` defines it;
[undo-redo.md](undo-redo.md) is the reference.

### 8.4 Stack Exposure Commands

The undo/redo stacks are exposed to the frontend via Tauri IPC commands:

| Command | Description | Returns |
|---------|-------------|---------|
| `get_undo_stack` | Get full undo stack with preview data | `Vec<UndoHistoryItem>` |
| `get_redo_stack` | Get full redo stack with preview data | `Vec<UndoHistoryItem>` |
| `undo_to` | Undo multiple steps to index N | `CommandResult` |
| `redo_to` | Redo multiple steps to index N | `CommandResult` |

**UndoHistoryItem DTO:**
```typescript
interface UndoHistoryItem {
  index: number;                // Position in stack (0 = most recent)
  description: string;          // Human-readable command description
  descriptionParts?: ProsePart[]; // Optional prose parts for name pills (absent when plain)
  timestamp: string | null;     // ISO 8601 or null for legacy
  commandType: string;          // For icon mapping: "create_line", etc.
  previewData: {                // Diff preview (or null)
    changes: Array<{ field: string; oldValue: string; newValue: string }>;
    additionalChanges: number;
  } | null;
}
```

**Multi-step undo/redo:**
- `undo_to(N)` executes N+1 undo operations (indices 0 through N)
- Operations execute sequentially (not transactional)
- Partial completion on failure is acceptable

**Failure behavior:**
- On single `undo()`/`redo()` failure (the survey is not the state the entry
  expects), nothing changes and the popped entry is pushed back to the original
  stack so no entry is lost
- On `undo_to(N)`/`redo_to(N)` failure, execution stops at the failing step; already-completed steps remain applied, and the failing entry is pushed back to its original stack
- `undo_to`/`redo_to` return an enhanced error message on partial failure: `"Undo failed at step {current} of {total}: {reason}"` (or `"Redo failed at step..."`)
- A `tracing::warn!` is logged whenever a popped entry is refused, with the step and the refusal (never a survey dump)
- Frontend shows an error toast with the failure reason (`result.error ?? 'Unknown error'`) using de-duplication keys `'undo-failed'` / `'redo-failed'`
- Frontend always calls `refreshProjectState()` on both success and failure (via `try/finally`) to sync UI with backend state

### 8.5 Command Execution

`AppState::execute` (`src-tauri/crates/core/src/core/state/commands.rs`) is the generic entry
point; the recipes have their own `execute_*` methods alongside it, and
`undo()`/`redo()`/`undo_to()`/`redo_to()` live in
`src-tauri/crates/core/src/core/state/undo.rs`. Lock ordering
(`command_lock`, then `project` -> `file_io_lock` -> `file` -> `undo_stack` -> `derived`) and the
batch rollback rules are documented in [undo-redo.md](undo-redo.md).

### 8.6 Transient Operations

These do NOT go through Command Executor:

- Pan/zoom map
- Hover highlights
- Drag preview (before release)
- UI panel resize/collapse
- Tooltip display

Managed entirely in Zustand store on frontend.

---

## 9. Configuration

All settings live in a single TOML file. Ground truth for the keys is the `Config`
struct in `src-tauri/crates/core/src/config/types.rs`, with the shipped values in
`src-tauri/crates/core/src/config/defaults.rs`; [configuration.md](configuration.md) is the
maintained reference for what each block does.

### 9.1 File Location

| Platform | Path |
|----------|------|
| Linux | `~/.config/com.stalagmight.desktop/config.toml` |
| macOS | `~/Library/Application Support/com.stalagmight.desktop/config.toml` |
| Windows | `%APPDATA%\com.stalagmight.desktop\config.toml` |

The directory is resolved through Tauri's path API (`src-tauri/crates/models/src/app_dirs.rs`)
rather than the `directories` crate, which returns nothing on Android.

### 9.2 Loading

`Config::load` reads that file if it exists and otherwise uses the compiled-in
defaults. There is no system-wide layer to merge: a file that is present is parsed
whole, then put through legacy-key migration and normalization. Unknown and
removed keys are ignored (no `deny_unknown_fields`), and the optional blocks
(`closure_adjustment`, `panels`, `cache`, `debug`, `global_view`, `appearance`,
`import`, `placement_suggestion`, `syntactic_highlighting`, `gas`, `speleodb`)
default when absent - but the core tables (`general`, `units`, `display`,
`section_colors`, `map`, `validation`, `export`, `logging`, `shortcuts`) and
their non-defaulted fields are required. (`section_colors` is `line_colors` in
code: `config.toml` keeps the pre-rename names, translated by
`src-tauri/crates/core/src/config/toml_names.rs`, so an older build still
parses the file.) A file that fails to parse is
discarded whole at startup (`Config::load().unwrap_or_default()` in
`AppState::new`) - the app runs on the full compiled-in defaults, not a per-key
merge. The Reload Config path instead surfaces the parse error and keeps the
current in-memory config.

---

## 10. Settings Dialog

### 10.1 Dialog Structure

Modal dialog with sidebar navigation, accessible via the Settings button in the Global View header or the Cmd/Ctrl+, keyboard shortcut.

**Layout:**
- Fixed size dialog: `min(800px, 95vw)` wide × `clamp(500px, 80vh, 800px)` tall
- Dimensions remain constant across category switches (no height/width shifts)
- DialogWrapper `fixedSize` prop overrides `size` and `maxHeight` when provided
- Left sidebar (150px) with category navigation
- Right content area with scrollable settings (overflow-auto)
- Scroll position resets to top on category switch
- Short-content categories show content top-aligned with empty space below
- Inner container minimum width: `min(500px, 100%)`
- Footer with About on left and Save/Cancel on right (on the SpeleoDB category, Connect/Disconnect act immediately and the footer shows Close instead of Save/Cancel)

### 10.2 Categories

The sidebar displays 12 settings categories, with a visual separator before the Advanced category:

| Category | Contents |
|----------|----------|
| General | Language/number/date formats, auto-save toggle/interval, recent projects limit, undo history/persist limits, shortcut feedback preference, splash screen and onboarding, telemetry opt-in (telemetry-enabled builds), "Update automatically" and the update track (Stable/Beta) |
| Appearance | Theme mode (dark/light/auto), day and night color theme selection with preview cards, 10 color themes |
| Units | Length/depth/angle units, decimal precision |
| Gas planning | Swim speed, jump RMV multiplier, whether reference legs count toward gas |
| Display | Grid/font colors, grid spacing, font size, measure-path color, line color palette |
| Map | Satellite provider/toggle/GPS origin, zoom settings, pan/zoom controls, station/shot appearance, snap settings, animation settings |
| Validation | Shot length min/max warnings, depth change warnings, azimuth deviation warnings, in/out difference thresholds |
| Export | What a map image export starts with: format (PNG/SVG/PDF), PNG resolution, penetration-distance labels |
| Shortcuts | Searchable shortcut editor with categories (File - 7 actions: New, Open, Save, Save As, Import, Export, Quit; Tools; Edit; View; Panels), primary/secondary binding slots, conflict detection, reserved shortcuts display |
| Cache | Tile cache statistics, clear cache button, cache enable toggle, max size, TTL days |
| SpeleoDB | Account Connect / Disconnect, API endpoint, token authentication, automatic transport policy, startup and manual refresh, "Purge all cached files" (keeps copies with un-uploaded changes unless their deletion is confirmed twice) |
| Advanced | Debug settings (hitboxes, hit detection logging), logging level/max size, placement suggestion heuristic constants, panel dimensions, reload config from disk |

### 10.3 Navigation

#### Keyboard Navigation

The sidebar implements the WAI-ARIA vertical tab pattern with manual activation:

| Key | Action |
|-----|--------|
| Arrow Up/Down | Move focus between categories (does not activate) |
| Home | Focus first category |
| End | Focus last category |
| Enter / Space | Activate the focused category |
| Escape | Close dialog (or close nested confirmation dialog if open) |

Focus is indicated with a ring outline. Active category has highlighted background.

#### Mouse Interaction

- Click any category to activate it immediately
- Focus follows click (roving tabindex pattern)

### 10.4 Behavior

- **Deferred save (ordinary categories)**: Changes are staged locally until Save is clicked. On the **SpeleoDB** category, Connect and Disconnect act immediately, and clicking **Close** validates and commits preference changes across categories without connecting (or switches to the first category with validation errors)
- **Dirty state tracking**: Tracks which fields have changed from original values
- **Save button disabled** when no changes or validation errors exist
- **Reset to Defaults**: Per-category reset button in content header; shows confirmation dialog
- **Modal**: Blocks background interaction; backdrop does not close dialog
- **Unsaved changes dialog**: When closing from a non-SpeleoDB category with unsaved changes, shows confirmation with **Cancel** and **Discard Changes** only (no Save button)

#### Validation

- Each category validates its fields on change
- Invalid fields prevent saving (Save button disabled)
- Categories with validation errors show a red error dot in the sidebar

### 10.5 Accessibility

#### ARIA Attributes

```html
<!-- Sidebar -->
<div role="tablist" aria-orientation="vertical" aria-label="Settings categories">
  <div role="tab" aria-selected="true|false" aria-controls="panel-id" tabindex="0|-1">
    Category Name
  </div>
</div>

<!-- Content -->
<div role="tabpanel" id="panel-id" aria-labelledby="tab-id">
  <!-- Category settings -->
</div>
```

#### Focus Management

- Tab cycles within dialog (focus trap)
- Initial focus on first category tab
- Roving tabindex on category tabs (only focused tab has tabindex=0)
- Return focus to trigger element on close

#### Screen Reader Support

- Live regions announce validation errors
- Error dots have `aria-label="Has validation errors"`
- All form controls have appropriate labels

### 10.6 Confirmation Dialogs

Two nested confirmation dialogs may appear:

#### Unsaved Changes Dialog

Shown when closing the settings dialog from a non-SpeleoDB category with unsaved changes:
- Title: "Unsaved Changes"
- Message: "You have unsaved changes. What would you like to do?" (with note: "Your changes will be lost if you discard them.")
- Buttons: Cancel (danger variant; stay in Settings), Discard Changes (primary variant; close without saving) - no Save button
- Role: `alertdialog` with `aria-modal="true"`

#### Reset to Defaults Dialog

Shown when clicking "Reset to Defaults" button:
- Title: "Reset to Defaults"
- Message: "Reset all [Category] settings to their default values?"
- Note: "This will only affect the current category. Changes are not saved until you click Save."
- Buttons: Cancel, Reset (danger variant)
- Role: `alertdialog` with `aria-modal="true"`

Both dialogs:
- Close on Escape key (captured before main dialog)
- Have semi-transparent backdrop
- Are centered in viewport

---

## 11. Accessibility

### 11.1 Focus Management

#### Modal Focus Trap
- Tab cycles within modal dialogs only
- Shift+Tab at first element goes to last
- Tab at last element goes to first
- Implemented via `useFocusTrap` hook with `dialogStack` for nested dialog support

#### Initial Focus Heuristic
On dialog open, focus is placed on the first matching element in priority order:
1. `[data-autofocus]` - explicit autofocus target
2. `input` / `select` / `textarea` - first form field
3. `[data-primary-action]` - primary action button
4. First non-close `button` - any button that is not the close/X button
5. Close X button - fallback to the dialog's close button

Confirmation dialogs: focus the primary action button (marked with `[data-primary-action]`).

#### Return Focus
- On dialog close, return focus to the element that triggered the dialog
- If the trigger element no longer exists in the DOM, focus is not forcibly moved (browser default applies)

#### Dialog Portal Architecture
- All dialogs render via a `DialogWrapper` component
- `DialogWrapper` handles focus trapping, initial focus placement, return focus, and Escape key
- Nested dialogs are managed via a `dialogStack` utility (`src/utils/dialogStack.ts`) that tracks open dialog layers
- Only the topmost dialog in the stack receives keyboard events

#### CSS Custom Properties for Focus Ring
```css
:root {
  --cc-focus-ring: #4ecdc4;
  --cc-focus-ring-offset: 2px;
  --cc-focus-ring-shadow: rgba(78, 205, 196, 0.5);
}
```
All `:focus-visible` outlines use `var(--cc-focus-ring)` and `var(--cc-focus-ring-offset)` instead of hardcoded values. The focus ring box-shadow uses `var(--cc-focus-ring-shadow)`. See also Section 11.4.

### 11.2 Keyboard Navigation

#### Table Navigation
| Key | Action |
|-----|--------|
| Arrow Up/Down | Move between rows |
| Arrow Left/Right | Move between cells |
| Home/End | First/last cell in the row |
| Ctrl+Home/End | First/last cell of the grid |
| Enter | Move down one cell (Shift+Enter up); cycles the active cell within a multi-cell selection |
| Space | Activate a button cell; otherwise start editing |
| F2 | Enter edit mode |

#### Tool Shortcuts
All shortcuts are configurable and can be cleared:
- S: Select, P: Pan, Z: Zoom, M: Merge, R: Measure
- T: Move Station, G: Move Shot, V: Move Segment
- C: Comment, Shift+C: Move Comment

P and Z act only when `map.controls.show_navigation_tools` is on; the Pan and
Zoom tools are hidden by default, and while they are hidden those two keys do
nothing at all.

### 11.3 Screen Reader Support

#### ARIA Live Regions
```typescript
<LiveRegion
  politeness="polite"  // or "assertive"
  clearAfter={5000}    // ms
/>
```

#### Announcement Events (Configurable)
- Tool selection changes
- Station selection changes
- Save status (saved, saving, error)
- Validation results
- Dialog open/close
- Error messages (assertive)
- Undo/redo dropdown refresh (announces remaining action count, e.g., "3 actions remaining.", or "No more actions remaining." when the stack empties)

### 11.4 Visual Accessibility

#### Focus Indicators
- Clear outline on all focusable elements
- Custom focus ring: `--cc-focus-ring`, `--cc-focus-ring-offset`, `--cc-focus-ring-shadow`
- Never suppressed with `outline: none`

#### Contrast Ratios (WCAG AA)
- Normal text: 4.5:1 minimum
- Large text: 3:1 minimum
- UI components: 3:1 minimum

### 11.5 Map Accessibility

- Map not keyboard navigable (too complex)
- Users use data table for keyboard access to survey data

---

## 12. Internationalization

### 12.1 Infrastructure (v1.0 Scope)

Library: react-i18next

```typescript
// src/i18n/index.ts
import i18n from 'i18next';
import { initReactI18next } from 'react-i18next';
import LanguageDetector from 'i18next-browser-languagedetector';
import en from './locales/en.json';
import { proseValue } from '../utils/proseTokenCore';

const isDev = import.meta.env.DEV;

void i18n
  .use(LanguageDetector)
  .use(initReactI18next)
  .init({
    resources: { en: { translation: en } },
    fallbackLng: 'en',
    interpolation: {
      escapeValue: false,
      alwaysFormat: true,
      format: (value: unknown) => (typeof value === 'string' ? proseValue(value) : value) as string,
    },
    returnNull: false,
    returnEmptyString: false,
    saveMissing: true,
    parseMissingKeyHandler: isDev ? (key) => `[${key}]` : () => '',
    missingKeyHandler: (_lngs, _ns, key) => {
      console.warn(isDev ? `[i18n] Missing key: ${key}` : `[i18n] Missing key in production: ${key}`);
    },
    detection: {
      order: ['navigator'],
      caches: [],
    },
  });
```

### 12.2 Namespace Structure

Representative excerpt from `src/i18n/locales/en.json`:

```json
{
  "common": {
    "actions": { "save": "Save", "cancel": "Cancel" },
    "labels": { "name": "Name" }
  },
  "dialogs": {
    "dmpSelection": { "title": "Import DMP File (Step 1)" },
    "export": {
      "succeeded": "Exported to {{file}}",
      "failed": "Export failed - try a different folder or file name"
    },
    "settings": { "title": "Settings" }
  },
  "toolbar": {
    "tools": { "comment": "Comment", "moveComment": "Move comment", "measure": "Measure" }
  },
  "validation": {
    "section": { "duplicateMarker": "Duplicate marker {{marker}}." }
  },
  "status": { "saved": "Project saved", "saving": "Saving..." }
}
```

### 12.3 Number/Date Formatting

```typescript
// Locale-aware formatting
export function formatNumber(value: number, locale: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

export function formatDate(date: Date, locale: string): string {
  return new Intl.DateTimeFormat(locale).format(date);
}
```

- Storage: Always ISO 8601
- Display: Localized based on user preference
- Units: display unit comes from the Units settings category (meters or feet), not from the locale; stored values are always metric

### 12.4 Missing Key Handling

- Development: Show key name (e.g., `[common.missing]`)
- Production: Show fallback or empty string
- Log missing keys for debugging

---

## 13. Performance

### 13.1 Targets

| Metric | Target |
|--------|--------|
| Startup time | < 3 seconds |
| Map FPS | 30 minimum |
| Shots per project | 10,000 |
| Memory usage | < 500 MB |

### 13.2 Map Rendering Optimization

#### Level of Detail (LOD)
| Zoom Level | Detail |
|------------|--------|
| < 10 | No labels (line names appear at z10, station/shot/comment labels at z14) |
| 10-14 | Normal paths, line labels only |
| 14-17 | Full detail, all labels |
| > 17 | Maximum detail |

#### Zoom-Dependent Thinning

Only labels are thinned by zoom: each label carries a baked reveal zoom that folds
the collision declutter together with a nested decimation band
(`labelReveal.ts` / `labelDecimation.ts`), and the shader draws a label only at or
above that zoom - see [map-renderer.md](map-renderer.md). Where labels compete for
the same space, a real-line label wins over a label that belongs only to jump or
reference shots, and a jump label wins over a reference one. Station markers
and shot lines follow the same order: where they coincide or overlap (a line of jump or
reference shots tied in at a real station, or surveyed along the real line),
the real-line marker or line is drawn on top and takes the hover and the click,
then jump, then reference. The selection's line (the selected line, or
the line of the selected station or shot) is drawn above all of them and
takes the hover and the click where it overlaps them; labels keep the rank
order. Shot
geometry itself is not simplified: no path simplification, no station merging,
no zoom-based hiding.

### 13.3 Data Table Virtualization

Library: TanStack Virtual, always on - there is no row-count threshold. The shot
grid virtualizes its rows at `ROW_HEIGHT` = 33 px (defined in
`src/components/common/SpreadsheetGrid/types.ts`) with `overscan: 8`
(`src/components/common/SpreadsheetGrid/SpreadsheetGrid.tsx`).

### 13.4 Auto-Save Debouncing

- Debounce after the last change: `general.auto_save_interval_seconds`, default 30
- Repeated changes reset the timer; a manual Ctrl+S cancels it
- Frontend-only (`src/hooks/useAutoSave.ts`) - the backend has no per-command save. See [saving.md](saving.md)

### 13.5 Tile Caching

Satellite tiles are cached in SQLite under two independent clocks
(`src-tauri/crates/persistence/src/cache/tiles.rs`). A tile is stored only when
the provider's response grants it via `Cache-Control` (`max-age` or `no-cache`;
responses without a directive are served without writing to disk):

- **Freshness** (`get`): a fresh cached hit is served immediately without
  contacting the provider, bounded by **both** the provider's `Cache-Control:
  max-age` (`expires_at`) and the effective retention TTL (`tile_ttl_days`, or
  `[cache.providers.<id>].ttl_days` when set), whichever expires first (entries
  marked `no-cache` are never served without revalidation).
- **Retention** (`get_stale`, eviction): a stored tile remains eligible past its
  provider `max-age` freshness window up to its effective retention TTL
  (physical deletion of expired rows happens at startup and on subsequent cache
  writes). Past `max-age`, requests go to the network and revalidate with the
  stored `etag`; the stored copy is served as a last resort (`stale-if-error`,
  RFC 5861) only when the provider fails with a transport error or HTTP 5xx
  (never on 4xx refusals, and never for `no-cache` entries on a failed
  revalidation):

```
~/.cache/com.stalagmight.desktop/tile_cache.db

-- Schema
CREATE TABLE tiles (
    id INTEGER PRIMARY KEY,
    provider TEXT NOT NULL,
    z INTEGER NOT NULL,
    y INTEGER NOT NULL,
    x INTEGER NOT NULL,
    data BLOB NOT NULL,
    content_type TEXT NOT NULL DEFAULT 'image/jpeg',
    size_bytes INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    accessed_at INTEGER NOT NULL,
    expires_at INTEGER,
    etag TEXT,
    no_cache INTEGER NOT NULL DEFAULT 0,
    UNIQUE(provider, z, y, x)
);
```

**Cache Flow:**
1. **Desktop**: MapLibre requests tiles directly through Tauri's native custom
   protocol (`register_asynchronous_uri_scheme_protocol`):
   `stalagmight-tiles://{provider}/{z}/{y}/{x}` on macOS/Linux, and
   `http://stalagmight-tiles.localhost/{provider}/{z}/{y}/{x}` on Windows
   (WebView2 cannot navigate a bare custom scheme; `src/utils/tileConfig.ts`).
2. **Android**: A JS-side MapLibre protocol (`registerTileProtocol` in
   `src/utils/tileProtocol.ts`) intercepts `stalagmight-tiles://{provider}/{z}/{y}/{x}`
   and calls `invoke('fetch_tile', { provider, z, y, x })` so tile requests run
   concurrently on the async runtime instead of serializing on WebView's IO
   thread.
3. Backend checks SQLite cache (`get`) -> returns immediately if fresh.
4. On miss or expired freshness: fetch/revalidate from the provider (falling
   back to a retained stale entry on network error when permitted) -> update
   cache if `Cache-Control` grants storage -> return.
5. LRU eviction when cache exceeds max size.

**Configuration** (in `[cache]` section):
- `tile_cache_enabled`: Enable/disable caching (default: true)
- `tile_cache_max_mb`: Maximum cache size (default: 500 MB)
- `tile_ttl_days`: Default maximum local retention days (default: 30; freshness is still bounded by the provider's `Cache-Control: max-age`, whichever expires first). Per-provider retention overrides live at `[cache.providers.<id>].ttl_days`

**IPC Commands:**
- `get_cache_stats`: Returns tile count, size, per-provider breakdown
- `clear_tile_cache`: Clears all or provider-specific tiles
- `fetch_tile`: Fetches a tile (cache-first, network fallback)
- `get_tile_providers`: Returns available tile providers with metadata (name, display_label, attribution, tile_size, min/max zoom, available flag)

---

## 14. Error Handling

### 14.1 Error Boundaries (Per-Panel)

```tsx
<ErrorBoundary panelName="Map">
  <Panel />
</ErrorBoundary>
```

Wrap each major panel:
- Map panel
- Sections panel
- Detail panel
- Data table panel

### 14.2 Recovery Options

| Option | Description |
|--------|-------------|
| Try Again | Clear the boundary's error state and re-render the panel |

### 14.3 Network Error Handling

```typescript
function useNetworkStatus() {
  const [isOnline, setIsOnline] = useState(navigator.onLine);
  // Listen for online/offline events
}
```

- Detect offline state
- Show offline indicator in status bar
- Serve an already-cached tile when the provider cannot be reached
  (`stale-if-error`; nothing is pre-fetched or stored for offline use)
- Auto-recovery when back online

### 14.4 File Corruption Recovery

#### Integrity Checks
- Version 2: every open decodes the file under the reader's limits and runs
  `Project::validate` (the invariants of 4.1); a file that is truncated, not a
  project, or breaks an invariant is refused with the recovery options below
- Legacy SQLite: the frozen 0.6.0 reader runs its own checks on open
  (`PRAGMA quick_check`, the schema guard), then the migration verifies the
  converted positions
- The open project always validates (every edit and undo step is checked), so
  there is nothing to repair in it: 0.6.0's integrity banner, its Review &
  Repair dialog and their `check_project_integrity` / `repair_project_integrity`
  commands are gone

#### Recovery Options (Always Ask User)
1. Attempt Repair
2. Restore from Backup
3. Export Salvageable Data
4. Cancel

#### Restore from Backup
The same list serves the damaged-file dialog's Restore from Backup and Recent
Projects' "Restore an earlier copy" (right-click a project). It
(`list_project_backups`, `core/state/project_restore.rs`) offers, each with its
kind (`BackupInfo.kind`):

- the files beside the project named after it plus a suffix that contains
  `.backup` ("Backup": `cave.stalx.backup`, `cave.stalx.backup.1`, the copy
  Attempt Repair keeps) or ends in `.tmp` ("Copy from a save that was
  interrupted": both the legacy `cave.stalx.tmp` and unique sibling temp files
  `<file>.<pid>.<seq>.<rand>.tmp` written by the current atomic writer, when
  not truncated for `NAME_MAX`);
- the copy the last restore kept, `<project>.stalx.pre-restore` ("The file as
  it was before the last restore"), so a restore can be undone;
- the SQLite original a project's first version 2 save kept in the app-data
  `backups/` folder (`<stem>.<path key>.<UTC stamp>.pre-v2.stalx`, "Original
  before the upgrade to the new format").

It offers only files that are a SQLite project or a complete version 2 file:
never a version 2 file a save tore before it finished, the project itself
(nor, on Unix, a hard link to it), SQLite's `-journal`/`-wal`/`-shm` files, or
an empty file (#720).

The dialog lists them newest first, each in words with its local date and
size; the file name is only in the row's tooltip. A click on a row selects
it and writes nothing. The sentence under the list says what Restore does:
"Replace `<file>` with this copy? The current file is kept as
`<file>.pre-restore` and is listed here, so you can switch back." (for the
damaged file: "Replace the damaged ...? The damaged file is kept as ... and is
listed here."), and for the copy the last restore kept "Put `<file>` back as
it was before the last restore? The two files swap places: ...". Restoring
any other copy while there is such a copy overwrites it, which a second
sentence says in the warning colour ("The copy kept by the last restore
(`<date>`) is overwritten and cannot be restored afterwards."). Restore is
disabled until a copy
is chosen; the footer is Cancel (Recent Projects) or Back (damaged file),
then Restore. The result names a pre-upgrade original in words, never by its
app-data path, and can be closed without opening the project.

A restore never writes into a file in place, and a restore that is refused or
fails changes nothing:
- Refused while the project, its `<project>.stalx.pre-restore` or the backup is
  open in the app, or while a project is being opened; when the backup is the
  project itself; when the backup does not open as a project the way a load
  opens it (empty, not a project, damaged too, or a torn version 2 file: "is
  incomplete: the save that wrote it never finished"); when an armed journal or
  a WAL with frames sits beside a SQLite project or `.pre-restore` copy (beside
  a version 2 file such sidecars are debris and are set aside); when one of
  those files, or such a sidecar, is not a regular file; and when the project
  or the backup was saved by a newer version.
- Otherwise the backup is copied beside the project and opened as a project
  first. A SQLite backup with an armed journal or a WAL with frames beside it
  is copied with them folded in (rolled back, read through, as an open does),
  so the restored file is the survey the pair opens as; the backup and its
  sidecars are only read. The previous `.pre-restore` copy is set aside, a copy of the project
  replaces it, and the backup copy replaces the project, each by rename. If the
  last step fails, the previous `.pre-restore` copy goes back. On Unix the
  restored file keeps the project's permission bits.
- Restoring the `.pre-restore` copy swaps the two files back.
- A restored pre-upgrade original that is saved again is not kept a second
  time: the upgrade keeps no copy when one with the same bytes is already kept
  for the project ([saving.md](saving.md#upgrading-a-legacy-file)).

#### Attempt Repair and Export Salvageable Data
Attempt Repair (`AppState::repair_project_file`, `core/state/project_salvage.rs`)
keeps the damaged original, as the next free `<file>.backup[.N]`, before it
writes; a repair that would not help writes nothing:

- **Version 2**: the file is read with salvage (`stalx_v2::decode_salvage`:
  dangling references dropped, an anchorless piece given a `Placement`, a cycle
  broken into a `Batch` closure, out-of-range counters lowered), the history is
  dropped, and the repaired project is written in place behind the save guard,
  so the dialog's Open reopens it and Recents and a SpeleoDB link keep pointing
  at it (a managed copy is marked unpushed). Every repair is listed. A file
  nothing can rebuild is left as it is; a sound file has nothing to do. Refused
  while the file is open, or for a file made with a newer version.
- **Legacy SQLite**: 0.6.0's repair (REINDEX, VACUUM, quick check), run on a
  private copy that includes the file's `-journal` / `-wal`. The copy replaces
  the original only when the open then accepts it and the original has not
  changed meanwhile. In every other case nothing is written, and the message
  says why. The backup is the original with its sidecars folded in, so it opens
  by itself. A file that opens is not touched ("Nothing to repair"), nor is one
  this version cannot convert although 0.6.0 opens it: that file is not damaged,
  and its open reports `CANNOT_CONVERT` ("This file needs converting ..., and
  this version cannot convert it: <reason>") instead of offering this dialog.

A SQLite file's schema is code: REINDEX, VACUUM and the quick check run what it
says. So the repair runs only on a verdict (`persistence/schema_verdict.rs`)
that the schema check finished and found nothing:

| Verdict | When | Attempt Repair | Export Salvageable Data |
|---|---|---|---|
| Clean | the check found only what the app creates | runs | runs |
| Hostile | it found something else, or an entry it cannot read in a sound file | refused | refused, nothing read |
| Unreadable | SQLite cannot read the schema | refused | salvages past the damage |
| Try again | busy, an I/O error, out of time | refused | refused |

Export Salvageable Data writes the project as version 2 JSON, which opens once
renamed to `.stalx`, with the counts and what is missing or was repaired. For a
SQLite file it never repairs the database: when the file does not open as it is,
the survey tables' rows are copied into a new database made with the app's own
definitions (`persistence/legacy_rebuild.rs`), and the frozen reader opens that.
Past an unreadable schema this needs SQLite's `writable_schema`, so every schema
entry is first checked to be a plain table or index stored under its own name.
The result has no SpeleoDB link and is only exported, never put in the project's
place: what is missing cannot always be named.

A SQLite project numbers its stations along the line, so a shot that is left out
would hand every later station its neighbour's name, and join two pieces of cave
that never met. The salvage cuts the line there instead
(`persistence/legacy_gaps.rs`): the rest becomes "<name> (part 2)", and names,
datums, comments, merges and credits go with their stations. A value of the wrong
type, or a column that is gone, costs that value only. The messages name each cut
line, each table the file should have and does not, and what converting the old
file changed.

A repair of either format leaves the `.tmp` files beside the project alone: what
an interrupted save left can be newer than the damaged file, and Restore from
Backup offers it.

### 14.5 Validation Error Recovery

- Per-warning: a "Resolve" button opens the resolution flow, which offers per-code
  fixes plus "Ignore (keep value, don't warn again)" for advisory warnings (errors
  are never ignorable); a resolved entry offers "Undo" to mark it unresolved
- "Resolve all" walks the unresolved warnings one at a time and ends in a
  resolved/skipped/remaining summary; resolved entries are hidden until the
  "Show resolved" toggle reveals them
- Auto-clear when field corrected
- Cleared errors stay cleared (don't re-validate automatically)
- Closure entries (#737): a loop closure that joins the two ends of one shot
  (`CLOSURE_ACROSS_ONE_SHOT`, one per closure, on that shot) is an error and
  resolves with "Remove this loop closure" (disabled while editing is blocked) or
  "Go to closure station", never Ignore. A part of the survey the Closures Computed
  View could not adjust (`CLOSURE_ADJUSTMENT_FAILED`) is a warning: it is listed
  once the computed view, Plan or Export has solved the current version and goes
  with the next edit, so it must not gate like an error; it resolves with "Go to
  station" or Ignore
- A piece of the survey nothing places (`SECTION_NOT_CONNECTED`, the code's
  pre-rename spelling, #814): a line, or lines joined at junctions (an aligned
  loop closure never ties an unplaced piece, invariant 7), with no zero datum and no such link to a piece that has one, in a
  project where some piece does. One warning per piece, on the first shot of its
  first line. An import whose connection could not be made leaves such a piece.
  Advisory (a separate piece may be kept on purpose); it resolves with "Go to
  station" or Ignore. The Ignore is kept on that shot, so if the piece later gains
  an earlier line the warning moves to that line's first shot and shows again. A
  project with no zero datum at all gets none
- A junction or aligned tie group whose depth readings disagree
  (`JUNCTION_DEPTH_SPREAD`): a merged junction, or stations joined transitively
  by rigid ties or aligned snaps (two or more slots sharing depth), whose
  readings (each incoming shot's depth out, each outgoing shot's depth in) span
  more than 0.5 m (`JUNCTION_DEPTH_SPREAD_M`, the threshold the Merge dialog
  uses to name the depths). The group's depth is their mean, so a reading off by
  metres moves it silently otherwise. One warning per group, on the shot
  arriving at it on its first slot in sorted order that has one, else on a shot
  leaving it under `JUNCTION_DEPTH_SPREAD_START` (so two groups never share an
  Ignore), naming the anchored slot's station, the spread and the mean. Non-
  finite readings raise `NON_FINITE_VALUE` instead of a spread row. Advisory; it
  resolves with "Go to station" (the anchored slot) or Ignore. The threshold is
  fixed, not a `settings.validation` key

---

## 15. Testing

### 15.1 Coverage Target

**80% code coverage** for both Rust and TypeScript.

### 15.2 Test Types

| Type | Framework | Purpose |
|------|-----------|---------|
| Rust unit + integration tests | cargo test | Backend logic |
| Unit / component tests | vitest | Frontend logic and components |
| Playwright E2E | Playwright | Frontend with mocked IPC |
| Agent harness | webdriverio + tauri-driver | Full app integration (`e2e/agent/` journeys + scenarios), on demand |

### 15.3 Test Requirements per Feature

Every feature requires:
- 3-10 specific test cases
- Playwright coverage, tagged `@smoke` when it belongs in the per-push tier
- Rust tests for backend logic

### 15.4 Test Data Identifiers

All testable elements must have `data-testid`:

| Element | Convention |
|---------|------------|
| Views | `<view>-view` |
| Buttons | `<action>-button` |
| Dialogs | `<name>-dialog` |
| Form inputs | `<field>-input` |

### 15.5 ARIA Requirements for Testing

All dialogs must have:
```tsx
<div
  role="dialog"
  aria-modal="true"
  aria-labelledby="dialog-title-id"
>
```

---

## 16. Logging

### 16.1 Log Levels

| Level | Usage | Example |
|-------|-------|---------|
| **ERROR** | Operation failed, requires attention | "Failed to save project: permission denied" |
| **WARN** | Suspicious but recoverable | "Shot length 0.05m below threshold" |
| **INFO** | Normal operations, audit trail | "Command: CreateLine { name: 'Main' }" |
| **DEBUG** | Detailed execution info | "Captured undo changeset: 5 entities modified" |
| **TRACE** | Very verbose, performance debugging | "Rendering 45000 line segments" |

### 16.2 Log File Management

- **Location**: see the Logging section of [configuration.md](configuration.md)
  (not the bundle-identifier dir - logging initialises before Tauri's path API)
- **Naming**: `stalagmight.log.YYYY-MM-DD`, rotated daily (not per session)
- **Filter level**: logging initializes in `lib.rs` before `config.toml` is
  loaded (`logging::init`), so the active filter comes from `RUST_LOG` or
  defaults to `info,stalagmight=debug`. The `[logging].level` setting is stored
  in config and editable in Settings, but does not drive the active tracing
  filter.
- **Size cap**: `[logging].max_directory_size_mb` is read from config and
  enforced during startup log cleanup.

### 16.3 Log Format

Structured JSON for machine parsing:

```json
{"timestamp":"2024-01-12T14:32:15.123456Z","level":"INFO","fields":{"message":"Command executed","command":"CreateLine","line_name":"Main Line","shots":24},"target":"stalagmight::commands"}
{"timestamp":"2024-01-12T14:32:15.125789Z","level":"DEBUG","fields":{"message":"Recorded undo changeset","kind":"create_line"},"target":"stalagmight::commands"}
{"timestamp":"2024-01-12T14:32:15.130421Z","level":"INFO","fields":{"message":"Project saved","path":"/home/user/caves/sistema.stalx","size_kb":245},"target":"stalagmight::persistence"}
```

The keys and their order are tracing-subscriber's JSON formatter defaults:
`timestamp`, `level`, a nested `fields` object holding `message` plus the event's
own fields, then `target`; events inside a span also carry `span` / `spans`.

### 16.4 Instrumentation Requirements

**All code must include appropriate logging:**

```rust
use tracing::{info, warn, error, debug, trace, instrument};

#[instrument(skip(state), fields(line_id))]
pub fn create_line(state: &mut State, cmd: CreateLineCommand) -> Result<Line> {
    info!(name = ?cmd.name, shots = cmd.shots.len(), "Creating line");

    // Validation
    if cmd.shots.is_empty() {
        warn!("Creating line with no shots");
    }

    for (i, shot) in cmd.shots.iter().enumerate() {
        if shot.length < config.validation.warn_shot_length_min {
            warn!(shot_index = i, length = shot.length, "Shot length below threshold");
        }
        trace!(shot_index = i, shot = ?shot, "Processing shot");
    }

    // Execution
    let line = state.add_line(cmd)?;
    debug!(line_id = line.id, "Line added to state");

    // Error handling
    if let Err(e) = state.validate_integrity() {
        error!(error = ?e, "State integrity check failed after line creation");
        return Err(e);
    }

    info!(line_id = line.id, "Line created successfully");
    Ok(line)
}
```

---

## 17. File Formats

### 17.1 Project File (`.stalx`)

A project is a single `.stalx` file in format version 2: one UTF-8 JSON object,
canonical (the same model gives the same bytes) and line-oriented (one record
per line), holding observations and user decisions only. The format is
specified for outside readers in [file-format.md](file-format.md): recognising a
file, the encoding and canonical rules, versioning (`version`, `requires`,
`conventions`), every member, the validity rules, unknown content, how to
derive positions, a Python reader, the limits. Saving builds the whole file in
memory, writes a length-bounded unique sibling temp file
(`<prefix>.<pid>.<seq>.<rand>.tmp`, at most 255 bytes), syncs it, checks that
the file on disk is still the one last read or written, places the temp over it
(atomic rename, or hard-link + unlink on Unix for a first save), sweeps stale
temp siblings (including any legacy `<name>.stalx.tmp`), and syncs the folder,
so an interrupted save never leaves a half-written project - see
[saving.md](saving.md).

- `requires` lists features a reader must understand: a file naming one this
  build does not know opens read-only ("made with a newer Stalagmight"), as
  does unknown content in a survey record; a higher `version` is refused with
  the newer-version prompt, and so is a file naming an unknown feature whose
  survey breaks a rule without it (the feature may relax the rule: it is not
  offered a repair).
- `summary` is a non-authoritative header (name, counts, length, bounds,
  SpeleoDB id) that Recents and Global View read without parsing the body.
- `speleodb` (the link, rides uploads) and `local` (per-machine state: display
  toggles, the SpeleoDB sync state) persist without rewriting the survey:
  SpeleoDB sync state is written synchronously by the local-only save, while
  display toggles update memory immediately and coalesce onto the background
  writer (`display_persist.rs`); `history` holds the undo and redo entries.
- The SpeleoDB server and its Python reader must accept version 2 before a
  managed project's upload can land (the rollout prerequisite of
  [plan 12.1](plans/2026-11-20_station-graph-model.md#121-rollout-prerequisites-outside-this-repository-called-out-in-the-pr));
  until then every upload fails with "This SpeleoDB server does not accept
  projects saved by this version yet", keeping the project dirty and locked,
  and Publish says the new server project stayed empty.

**Legacy files.** Files written before version 2 are SQLite databases with the
same extension. They are read by the frozen 0.6.0 reader (`crates/legacy`: the
schema migration chain up to v18, the side tables added without a version bump,
the load pipeline) and converted in memory by `persistence::migrate`, which
verifies every slot's position against 0.6.0's open; the first save writes
version 2 over the file after making the original whole (an old build's hot
journal rolled back, a WAL checkpointed) and keeping it in the app-data
`backups/` folder ([saving.md](saving.md#upgrading-a-legacy-file)). The
history of a legacy file is not kept. Only the frozen reader knows the SQLite
schema; the app never writes one.

The dive plan lives beside the project in its own `.plnx` SQLite sidecar
(`src-tauri/crates/persistence/src/persistence/plnx.rs`), not in the `.stalx`.
A sidecar whose schema could run its own SQL is refused; see
[gas-planning.md](gas-planning.md#saved-plans-plnx).

### 17.2 DMP File Import

Rewrite `pytool_mnemo_lib` parser in Rust. Key structures:

```rust
pub struct DmpFile {
    pub version: u8,  // 2-5
    pub lines: Vec<DmpSection>,  // one per MNemo section; each imports as a line
}

pub struct DmpSection {
    pub version: u8,              // DMP version for this section
    pub name: String,             // 3-character identifier
    pub direction: DmpDirection,  // In or Out
    pub date: NaiveDateTime,
    pub shots: Vec<DmpShot>,
    pub content_hash: String,     // SHA256 over name + direction + standard shot measurements
}

pub struct DmpShot {
    pub shot_type: DmpShotType,  // CsA, CsB, Standard, EndOfSurvey
    pub heading_in: f64,
    pub heading_out: f64,
    pub length: f64,
    pub depth_in: f64,
    pub depth_out: f64,
    pub pitch_in: f64,
    pub pitch_out: f64,
    pub left: f64,
    pub right: f64,
    pub up: f64,
    pub down: f64,
    pub temperature: f64,
    pub hour: u8,
    pub minute: u8,
    pub second: u8,
    pub marker_index: u8,
    pub comment: Option<String>,  // not parsed from DMP; defaults to None
}
```

The file carries no station numbers: MNemo numbers a section's (line's) start 0 and the
end of its N-th shot N, so the importer derives each station's number from the
shot's position (counting only the shots it imports - an assumption not yet
checked against a device) and records it as the station's name; see
[dmp-import.md](dmp-import.md#station-names).

### 17.3 Export Formats

**Map Image (PNG/SVG/PDF):**
- Render current map view with selected options
- SVG preserves vector quality
- PDF includes metadata
- Station labels are the station IDs or the station names (one choice, like
  the Display menu; unnamed stations get no name label, and a merged point is
  named by its first named station). If a caller sends both options, the IDs
  are drawn. Names are stripped of control and bidi characters and capped at
  24 characters.

#### DPI Scaling

The export system uses a scale factor to convert pixel values to SVG viewBox units:

```
viewBox_size = pixel_size / scale
```

where `scale = TARGET_SIZE / max(width, height)` with `TARGET_SIZE = 800px`.

Higher DPI settings produce proportionally larger raster images:
- 72 DPI: Base size (800px)
- 150 DPI: ~1667px
- 300 DPI: ~3333px
- 600 DPI: ~6667px

PNG exports are limited to 16384px maximum dimension to prevent out-of-memory errors.

#### Element Size Specifications

All SVG elements use pixel-stable sizing via the `px()` helper function. This ensures consistent visual appearance regardless of survey extent.

**Virtual legs are not drawn.** Neither Jumps nor References appear in an image
export, and they never have. This is not an oversight the per-kind opacities of
the on-screen map should be copied into: the exporter's whole layout model is
built on virtual shots being the *segmentation boundary* - a segment is a
maximal chain of non-virtual shots, and a tie is what links two segments through
a run of virtual ones. Drawing them would mean there is no boundary left, so
ties, anchors and the branching-threshold classification would all need
rethinking.

One asymmetry to be aware of, new with #27: a Jump *is* swum, so it counts in
the penetration distance the export labels, while its line is still not drawn.
An exported map can therefore report a distance routed through geometry it does
not show. Fixing that properly means teaching the exporter to draw jumps while
keeping references as the boundary - tracked separately, not attempted here.

| Element | Target Pixels | Notes |
|---------|---------------|-------|
| Shot stroke-width (thin) | 1px | `THIN_PX` - default segment stroke |
| Shot stroke-width (thick) | 2.5px | `THICK_PX` - segments whose branching factor reaches `branching_threshold` |
| Junction trim | 5px | `JUNCTION_TRIM_PX` (2 x thick) - gap where a tied segment meets its parent |
| Zero-datum star radius | 7px / 3px | `STAR_OUTER_PX` / `STAR_INNER_PX`; the star is the only station marker |
| Label font-size | 11px | `PEN_LABEL_PX` - shared by every label group (penetration, station, line, shot data, comments) |
| Label halo stroke-width | 3px | `PEN_LABEL_HALO_PX` - white outline so text stays legible over a line |
| Label offset | 9px | `PEN_LABEL_OFFSET_PX` - anchor point to label centre |

Non-zero-datum stations get no marker, and the exporter draws no grid and no
depth legend.

**Survey Data (CSV):**
```csv
line,from,to,from_id,to_id,length,azimuth_in,azimuth_out,depth_in,depth_out,left,right,up,down,kind,comment
Main Line,0,1,0,1,3.2,45.0,46.2,5.1,5.8,1.2,0.8,2.1,1.5,Permanent,
Main Line,1,2,1,2,4.1,52.3,53.0,5.8,6.2,1.0,1.1,1.8,1.2,Permanent,
```

A shot is identified by its line's name and its two stations' names (`from`,
`to`) and Station IDs (`from_id`, `to_id`); the internal line and shot ids are
not exported. Text cells (line, station names, comment) are formula-neutralised
and quoted (`export/csv.rs` `escape_csv`).

**Survey Data (JSON):**
```json
{
  "project": {
    "name": "Sistema Norte",
    "exported_at": "2024-01-12T14:32:15Z"
  },
  "lines": [
    {
      "name": "Main Line",
      "surveyor": "J. Smith",
      "date": "2024-01-10",
      "section": "Upstream",
      "shots": [
        {
          "from": "0",
          "to": "1",
          "from_id": 0,
          "to_id": 1,
          "length": 3.2,
          "azimuth_in": 45.0,
          "azimuth_out": 46.2,
          "depth_in": 5.1,
          "depth_out": 5.8,
          "lrud": [1.2, 0.8, 2.1, 1.5],
          "kind": "Normal"
        }
      ]
    }
  ]
}
```

---

## 18. Technical Stack

### 18.1 Overview

| Layer | Technology |
|-------|------------|
| **Runtime** | Tauri 2.x |
| **Backend** | Rust (stable) |
| **Frontend** | React 18+ with TypeScript (strict mode) |
| **State** | Zustand |
| **Map Rendering** | MapLibre GL JS 5.x, with a custom WebGL layer for survey geometry |
| **Virtualization** | TanStack Virtual (data tables) |
| **i18n** | react-i18next |
| **Storage** | The project: canonical JSON `.stalx` (version 2). SQLite via rusqlite: the tile cache, the `.plnx` dive plans, and reading legacy projects |
| **Logging** | tracing + tracing-subscriber |
| **Build** | pnpm + Vite + Tauri CLI |
| **Testing** | cargo test, vitest, Playwright; the agent harness for full-app runs |

### 18.2 Dependencies and Build Configuration

Exact versions drift with every upgrade, so they are not restated here:
`package.json` for the frontend, `src-tauri/Cargo.toml` for the backend. The
pnpm version is pinned by `packageManager` in `package.json` (corepack reads it
locally and in CI). `.nvmrc` pins node for CI and for developers whose version
manager honors it; locally the `engines` range is advisory - a newer node warns
but does not block.

TypeScript runs in strict mode with `noUncheckedIndexedAccess` and
`exactOptionalPropertyTypes` on top of it; `tsconfig.json` is the source of truth
and `pnpm tsc --noEmit` is a CI gate.

### 18.3 Project Structure

See [project-structure.md](project-structure.md) for the directory tree.

---

## 19. Beyond the Current Scope

There are no versioned roadmap buckets. Queued and in-flight work lives in the
GitHub issue tracker - currently slate-photo OCR import (#274), the remaining
release-pipeline work (#325), and continuing SpeleoDB work. [roadmap.md](roadmap.md) is the
historical record of the v1.0 phases, all of which shipped (one caveat: GPS
entry validates but does not convert MGRS and What3words - see 2.7).

Regularly asked about, and not currently being worked on: 3D visualization, a web
version, MNemo device communication beyond reading over USB, LRUD passage-wall rendering,
real-time collaborative editing (SpeleoDB's flow is single-writer file hand-off,
not live co-editing), and floating/dockable panels.

---

## Appendix A: Keyboard Shortcuts

| Action | Shortcut |
|--------|----------|
| Select Tool | S |
| Pan Tool | P |
| Zoom Tool | Z |
| Merge Tool | M |
| Measure Tool | R |
| Move Station Tool | T |
| Move Shot Tool | G |
| Move Segment Tool | V |
| Comment Tool | C |
| Move Comment Tool | Shift+C |
| Undo | Ctrl+Z |
| Redo | Ctrl+Y / Ctrl+Shift+Z |
| New | Ctrl+N |
| Open | Ctrl+O |
| Save | Ctrl+S |
| Save As | Ctrl+Shift+S |
| Import | Ctrl+I (configurable) |
| Export workspace: enter / close | Ctrl+E (configurable) |
| Quit | Ctrl+Q |
| Delete Selected | Delete / Backspace |
| Select All | Ctrl+A |
| Deselect (then close the Export workspace) | Escape |
| Zoom In | + / = |
| Zoom Out | - |
| Fit to View | F |
| Toggle Depth Gradient | Shift+D |
| Toggle Grid | Shift+G |
| Toggle Satellite | B |
| Toggle Station IDs | L |
| Toggle Shot Labels | Shift+L |
| Toggle Line Labels | Ctrl+L |
| Toggle Sections Panel | Ctrl+1 |
| Toggle Detail Panel | Ctrl+2 |
| Toggle Data Table | Ctrl+3 |
| Open Settings | Ctrl+, (Cmd+, on macOS) |
| Keyboard Shortcuts Overlay | ? |

**Note**: Import (Ctrl+I) and Export (Ctrl+E) shortcuts are user-configurable via the Settings dialog. Open (Ctrl+O) offers every supported file and routes it to the right open/import flow by extension (#407). Import (Ctrl+I) follows what "import" means at the time (#508, #674): with a project open it offers `.dmp` and `.stalx` (`inProjectImportFilters`: `.dmp` adds lines via the DMP wizard, and `.stalx` asks whether to open it as a project or add its data to the open project in one undoable step); with no project open it is the same unified picker as Open. The defaults shown above can be reassigned to any available key combination.

**Note**: P and Z act only when `map.controls.show_navigation_tools` is on (Settings -> Map -> Controls). The Pan and Zoom tools are hidden by default, and while they are hidden both keys behave like unbound keys. The scroll wheel zooms the map under every tool, and a plain drag pans under most tools except **Zoom** (dragging draws a zoom box) and **placement mode** (pressing drops the line; hold `Ctrl` and drag, or middle-drag, to pan while placing).

**Note**: When Pan (P) or Zoom (Z) tools are active, selection-related shortcuts (Ctrl+A, Delete/Backspace) are disabled to prevent accidental modifications while navigating the map. Hover effects and click selection are also disabled.

### Undo/Redo Dropdown Keyboard Navigation

When the Undo or Redo dropdown is open:

| Action | Shortcut |
|--------|----------|
| Open dropdown | Arrow Down (when button focused) |
| Navigate items | Arrow Up / Arrow Down |
| Jump to first item | Home |
| Jump to last item | End |
| Select item | Enter |
| Close dropdown | Escape |

Pressing Ctrl+Z or Ctrl+Y (or configured undo/redo bindings) while the dropdown is open executes the step and keeps the dropdown open (refreshing the list), closing only if the stack becomes empty or unavailable. Selecting an item from the dropdown list closes the dropdown immediately.

### Global View Keyboard Shortcuts

| Action | Shortcut |
|--------|----------|
| Open Selected | Enter |
| Remove from Recent | Delete / Backspace |
| Deselect All | Escape |
| Select All | Ctrl+A |
| Navigate to Nearest System | Arrow Keys (map view only) |

**Note**: Global View has limited keyboard shortcuts since the map-based interface is primarily mouse-driven. Arrow key navigation finds the nearest system in the specified direction using Euclidean distance. Escape also closes the context menu if open.

---

## Appendix B: Validation Rules

`{shot}` names the shot by its line and stations, `Main Line: 4 → 5`
(section 4.2), never by a positional id. The structured `lineId` /
`shotIndex` of a warning say which shot it is; the Warnings tab's Full level
turns the leading `Shot {shot}` into a shot pill, and every other station,
shot or line the message names into a prose pill (`messageParts`, RS-PROSE).

| Rule | Severity | Message |
|------|----------|---------|
| Shot length < 0.3m (default; configurable) | Warning | "Shot {shot} length {length}m below minimum threshold {threshold}m" |
| Shot length > 50m | Warning | "Shot {shot} length {length}m above maximum threshold {threshold}m" |
| Depth change > 10m per shot | Warning | "Shot {shot} depth change {change}m exceeds threshold {threshold}m" |
| Azimuth in/out difference > 20 degrees (default `azimuth_diff_threshold`; configurable) | Warning | "Shot {shot} azimuth in/out difference {dev}° exceeds threshold {threshold}°" |
| Inclination in/out difference > 10 degrees (default `pitch_diff_threshold`; configurable; only when both are recorded and in range) | Warning | "Shot {shot} inclination in/out difference {dev}° exceeds threshold {threshold}°" |
| Zero length shot | Error | "Shot {shot} has zero length" |
| Negative length | Error | "Shot {shot} has negative length: {length}m" |
| Negative LRUD | Error | "Shot {shot} has negative {direction} distance: {value}m" |
| Invalid azimuth | Error | "Shot {shot} has invalid azimuth_{in/out}: {value}° (must be 0-360)" |
| Shot length < depth change | Error | "Shot {shot} length {length}m is shorter than its depth change {dz}m (impossible: slope length must be at least the vertical change)" |
| Recorded inclination disagrees with length/depth (> inclination_depth_diff_threshold, default 15°) | Warning | "Shot {shot} recorded inclination {pitch}° disagrees with the {computed}° implied by its length and depth change (exceeds {threshold}° threshold)" |
| Non-finite field value | Error | "Shot {shot} has non-finite value(s) in: {fields}" |
| Inclination outside -90 to 90 degrees | Error | "Shot {shot} has an out-of-range pitch_{in/out}: {value}° (must be between -90° and 90°)" |
| GPS fix far from its surveyed position (gap > 15 m + 2% of the survey distance from the placement datum of its piece) | Warning | "The GPS position of this zero datum is {gap} m from where the survey puts it (bearing {bearing} degrees), more than the {threshold} m expected. ..." Ignore covers that GPS reading only: a new GPS on the datum brings the warning back, and undoing that change brings the Ignore back. |
| Duplicate station merge | Error | "These stations are already merged" |

---

## Appendix C: Color Themes

Stalagmight supports 10 color themes, selectable independently for day (light) and night (dark) modes:

| Theme | Type | Description |
|-------|------|-------------|
| `dark` | Dark | Default dark blue/purple with teal accent |
| `light` | Light | Default warm beige/paper with teal accent |
| `cave` | Dark | Very dark, desaturated with gold accent |
| `dracula` | Dark | Dracula-inspired with purple accent |
| `one_dark` | Dark | Atom One Dark-inspired with blue accent |
| `solarized_light` | Light | Solarized light with blue accent |
| `catppuccin_latte` | Light | Catppuccin Latte (light) with blue accent |
| `nord` | Dark | Nord-inspired with cyan accent |
| `catppuccin_mocha` | Dark | Catppuccin Mocha (dark) with blue accent |
| `kaleido_eink` | Light | High-contrast, pre-composited for e-ink displays; CSS transitions disabled to prevent ghosting |

Theme tokens are defined in `src/theme/tokens.ts` as CSS custom properties (`--cc-*`). Each theme provides tokens for UI chrome, map visualization, map controls, canvas preview, and opacity variants.

When `appearance.theme` is set to `"auto"`, the OS `prefers-color-scheme` media query selects between `day_color_theme` and `night_color_theme`.

```
Line Colors (auto-assigned):
#4ecdc4 - Teal
#ff6b6b - Coral
#95e1d3 - Mint
#f38181 - Salmon
#aa96da - Lavender
#fcbad3 - Pink
#a8d8ea - Sky Blue
#ffcb77 - Peach

Map Colors:
Grid: #333366
Zero Datum Station: #ffd700 (Gold; enlarged dot on the map, star in map exports)
Jump Shot: 50% opacity of the line color (#27)
Reference Shot: 28% opacity of the line color (#27)
Selection Highlight: #4ecdc4
Loop Closure Line: dashed, colored by error severity (#22c55e <1%, #eab308 1-3%, #f97316 3-5%, #ef4444 >5%)
```

## Immediate SpeleoDB connection settings

Connect saves changed preferences and authenticates immediately. Success closes
Settings and refreshes the project listing. Disconnect takes effect immediately,
clears the remote listing and stays on the SpeleoDB Settings tab. Neither action
requires a subsequent Save. While connected, the server endpoint and both reset
controls are disabled; backend requests to change instances are also refused.
Disconnect first, including when the current server is temporarily unavailable.

The SpeleoDB tab has a Close button instead of Save/Cancel. Closing validates and
saves preference changes, including changes in other categories, without connecting.
Connection and persistence errors keep Settings open. The ordinary Settings
unsaved-changes prompt offers only Cancel (red) and Discard Changes (blue).

HTTPS is required except for HTTP to the exact host `localhost`, the exact IPv4
address `127.0.0.1`, or valid IPv4 addresses in `192.168.0.0/16`. Valid ports are
allowed. For HTTP, other private ranges, IPv6, localhost aliases/subdomains, public hosts,
missing schemes and malformed addresses are rejected, without any DNS lookup. An
endpoint the policy refuses produces an error dialog when connecting, or when saving
a new server. `insecure_http` lifts only the HTTP rule (never certificate
verification) and is honored only in development builds (`cfg!(debug_assertions)`,
`INSECURE_HTTP_HONOURED`): release builds (betas and release candidates
included) hide the Settings switch and ignore any stored or passed
`insecure_http = true`, while keeping the field in the config file so existing
configurations load in every build. Certificate verification and redirect restrictions remain.
