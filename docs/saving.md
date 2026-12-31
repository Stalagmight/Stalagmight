# Saving

## Overview

A project is one `.stalx` file in format version 2: canonical, line-oriented
JSON ([file-format.md](file-format.md)). The app keeps no file handle open:
the survey lives in memory (`AppState::project`) beside what else the file
holds (`FileState`, `core/state/open_file.rs`), and every write builds the
whole file in memory and replaces the old one atomically. Older files are
SQLite databases with the same extension ("legacy"); they are read through the
frozen 0.6.0 reader and converted in memory, and the first save writes
version 2 over them after keeping the original (see
[Upgrading a legacy file](#upgrading-a-legacy-file)).

Saves are triggered manually (Ctrl+S), automatically via a frontend debounced
timer, or by the first import into a new project whose initial save was
deferred (`finalize_deferred_import` in `src-tauri/src/commands/import.rs`). A
failed deferred-import save degrades to a successful import carrying a
warning, never a hard failure, so the imported data stays in memory under the
close-guard. SpeleoDB sync changes use
[local-only saves](#local-only-durable-saves). Display toggles go to a
separate [per-machine store](#display-settings) and never rewrite `.stalx`.

Menu Save, Cmd/Ctrl+S and the SpeleoDB workspace's Save Changes action share
`dispatchProjectSave`. Local projects use the existing local save flow. For a
linked project that can upload right now (editing with write access while signed
in), Save opens the upload dialog, collects a required change description, saves
locally, and uploads only after fresh permission and editing-lock verification,
and only onto the revision the copy came from: when SpeleoDB's latest revision
is one this session did not upload (another session of the same account holds
the same lock, R3) nothing is uploaded and the divergence prompt opens (see
[SpeleoDB integration](SpeleoDB.md#save-switching-and-exit)). When upload is not
currently available (not holding the lock, signed out, locked by another user,
or lacking write access), `dispatchProjectSave` first saves the edits locally so
work is never left discard-only: if the lock can be acquired, it then opens the
upload dialog to acquire and upload; otherwise it shows a warning toast
explaining why the work stayed on this computer, and Save and Close proceeds to
close. Missing locks show an explanation and recovery controls; recovery never
uploads automatically. A clean linked project reports No changes to upload
(unless a legacy copy still has local SpeleoDB bookkeeping awaiting a local
save). Offline and uncertain uploads never report success.
Ordinary successful upload retains the editing lock. Save Changes, menu Save and
Cmd/Ctrl+S share a centered, app-blocking progress indicator during the upload,
after the required description and successful local save. The indicator expires
after 120 seconds and explains that the request may still finish. The dialog can
then be closed; the description is retained and duplicate submission stays disabled
while that request is pending. Failure removes the indicator and keeps retry details.

Autosave and failed-autosave retry are always local-only, including while an upload
dialog is open or cancelled. On the upload path, Save and Close releases and
closes only after confirmed success with no newer edits, and stops on an upload
that replaced a revision another session pushed meanwhile, so its banner is read
(when upload is unavailable, the local-fallback save above allows Save and
Close to proceed to close without uploading). Cancel, conflict, uncertainty and
release failure leave the project open. For plain Close, project switching, and
Quit: a clean session hands the lock back automatically (holder-checked); when
the lock is held over un-uploaded work (unsaved edits or saved un-uploaded
edits), the in-app exit prompt offers Upload, Keep the lock (saving unsaved
edits locally), Discard (removing the local copy and releasing the lock), or
Cancel - the backend never releases the lock over un-uploaded work without a
confirmed discard. Without the lock, unsaved edits get the unsaved-changes
dialog (Save on this computer / Discard / Cancel) and saved un-uploaded work
stays local. Unsent SpeleoDB form drafts (including an active upload
description, though not one parked with Resolve now) are asked about first,
in-app. See [SpeleoDB integration](SpeleoDB.md) for navigation, ownership and
offline behavior.

Switch to Read Only Mode requires a clean local file and no unuploaded work. It
refuses pending changes with Save Changes guidance and performs no implicit upload
or discard. Reload Project offers Discard changes / Cancel for unsaved or unuploaded
work and explains that saving first preserves it. Reload checks fresh revision
history and returns historical checkouts to the server version without acquiring a
lock or changing editing mode. Failure preserves current work. Consent and release
are guarded against project/account changes and newer edits.

Sign-in and connection management open application Settings on SpeleoDB. The Save
description and Save-and-Close intent survive recovery for the originating project
and account. Returning from Settings reopens confirmation; it never saves or uploads
automatically. Local settings has no SpeleoDB metadata or account controls.

Converting a local project through its SpeleoDB tab opens the creation form. Once
confirmed, publishing saves the latest survey into its managed cache and uploads
it. Only a clean confirmed upload is downloaded again from SpeleoDB and reopened;
newer edits and unconfirmed uploads remain protected for Save Changes. A failed
fresh download retains the already-created managed project for Reload Project,
so recovery does not repeat the server creation. The original local file remains
a separate local copy. Account recovery returns to the form without publishing.

Every import-into-new-project flow creates its project deferred, so the
`.stalx` appears on the first import rather than at the moment the name is
typed (#394 F14) - a wizard abandoned before then leaves no empty file and no
Recent Projects entry. Because that write happens on the BACKEND, the frontend
has to be told: `noteImportResolvedDeferredSave` (`projectStore.ts`) flips
`databaseOpen` (the store's name for "the project has a file") after any
successful import command unless the result carries the deferred save's own
`SYSTEM` failure. Without it only the DMP route knew - it goes on to call
`saveAfterImport` - and the TML/Compass/Walls/GPX dialogs, which finish
through `completeImportToSingleView`, left the file-backed surfaces (warning
resolution, dive-plan persistence) disabled over a file that existed.

## Opening a project

`project_load.rs` reads the file once, remembers its fingerprint (size,
modification time and SHA-256: the save guard below), and sniffs it
(`stalx_v2::sniff`):

- **Version 2.** `stalx_v2::decode` with the reader's size and count limits,
  checking framing, `version`, `solver`, `conventions` and `requires`, then
  `Project::validate`.
  - A higher `version` gets the existing "made with a newer version" prompt
    (`NEWER_SCHEMA`); the file is not touched.
  - An unknown `requires` feature, or an unknown key in a survey record, opens
    the project **read-only** (see [Read-only files](#read-only-files)).
  - A survey that breaks an invariant is refused through the corrupt route
    ("cannot be opened normally"), which offers Attempt Repair (see
    [SPEC 14.4](SPEC.md#144-file-corruption-recovery)). When the file also
    requires a feature this build does not know, the feature may be what
    relaxes the invariant: it gets the "saved by a newer version" refusal
    (`NEWER_SCHEMA`, `DecodeError::NewerFeatures`) and no repair offer.
    This exception never relaxes framing. Oversized feature names, late
    header members and any member after `end` remain invalid.
  - Each history entry is decoded; if any one fails, the whole history is
    dropped and the history-discarded banner says so (an entry of an earlier
    history version: "written by an earlier version"; anything else: "could
    not be read").
- **Legacy SQLite.** `migrate::migrate_path_for_app` opens a private copy
  through the frozen 0.6.0 reader (`crates/legacy`), with the user's
  least-squares config, converts it and verifies every slot's position
  against 0.6.0's. Validation thresholds the file never stored are seeded from
  the global config. The history is always dropped, with the
  "earlier version" banner. When the open changed the survey or what the user
  sees of it, a one-time conversion notice is kept (`AppState::take_conversion_notice`,
  `core/state/conversion_notice.rs`, shown as a banner). It hands the banner a
  `ConversionNoticeView`: one short clause per change, each only when its
  count is not zero and worded in the right number ("1 station moved by 0.40
  m", "N stations moved by up to X m", "... changed depth by ...", "... could
  not be placed"), a renamed station as "Side / 2 is now shown as 2a"
  (more than three are counted, "30 stations are now shown under another
  name", and listed behind Details), the joined comments; and the file's
  state. The banner reads "Converted from the old file format." then the
  changes, then one sentence on saving that is true now: before the
  converting save "It is saved in the new format the next time you save; the
  original file is kept and can be restored from Recent Projects (right-click,
  Restore an earlier copy)."; once saved (this session's save, or a Recents
  rename or link strip of the closed file before this open) "Saved in the new
  format; ..."; after a Save As elsewhere "Saved in the new format as a new
  file; the original file is unchanged." A legacy SpeleoDB revision is
  converted when it is downloaded into the cache, which is version 2 at once
  and keeps no local original, so its notice says "This computer's copy is
  already converted; the original revision is unchanged on SpeleoDB, in the
  project's Revision history." A move is a torn
  legacy merge collapsed into one station or an unexplained horizontal
  difference; a depth change is a snap whose derived alignment changed a
  depth tie, or an unexplained one; a slot with no finite position is never
  a move "by up to inf m". Computed View differences are logged and kept in
  the migration report, never in the notice (plan C4).
  - The verification compares with the project the frozen reader's own load
    settled, so it cannot see what that load changed. The reader reports it
    (`LoadReport::demoted_merges`, `promoted_closures`, `moved_lines`) and the
    notice leads with it (`migrate::LoadChanges`): a merge torn between two
    pieces that each hold their own zero datum became a loop closure ("the
    merge of Main / 4 and Side / 3, 12.04 m apart, is now a loop closure";
    nothing moves; Remove Closure, then Merge Stations joins the two again), a loop closure
    that was the only connection between its stations became a merge, or a
    line that had drifted from the station it is connected to by more than 5 cm
    moved back to it.
    Renamed shot ids, and closures between two stations that were already one,
    are bookkeeping no line shows: not in the notice.
  - Any of those, or a station that moved, changed depth or lost its place,
    is a change to the survey, so the project opens modified
    (`FileState::conversion_unsaved`, [Unsaved changes](#unsaved-changes)).
    An Add .stalx that reads such a file carries the note as a warning, so its
    receipt stays on screen; names shown differently stay a note.
  - A file the conversion refuses although it is not damaged (the migrated
    project breaks an invariant, an id space is exhausted, it is over the
    frozen reader's 1 GiB) opens as `CANNOT_CONVERT`: "This file needs
    converting from the Stalagmight 0.6.0 file format, and this version
    cannot convert it: <reason>. The file was not changed, and Stalagmight
    0.6.0 still opens it." Never `CORRUPT`: the recovery dialog and its
    Attempt Repair are for damage. The SQLite repair runs only on a file the
    open refuses for damage, and reports success only when the open then
    accepts the file (`project_salvage.rs`).

### What an open writes

Opening converts legacy data in memory and may seed
[display settings](#display-settings) in app data. Writing the converted
survey to disk waits for a save (or a Recents rename or link strip, below).
Three writes can affect the project file itself during an open.

- **A hot journal rolled back.** The app's open (`load_project_full`) first
  probes the file's SpeleoDB link (`speleodb_foreign`, the one-local-copy
  guard). For a legacy file an old build was killed writing, the read-only
  probe cannot read past the hot `-journal`, so it opens the original
  read-write, and SQLite rolls the journal back into it in place and deletes
  it, as 0.6.0's own open did. This happens before the fingerprint is read
  and before any backup: the original's bytes change, the survey 0.6.0
  committed does not. Where that read-write open is not possible (a
  write-protected file) the journal stays, and the first save's upgrade
  settles it (below).
- **A materialized undo mode.** A linked version 2 file whose `speleodb`
  member has no `undo_mode` (a file from another writer; this build always
  writes it) gets this machine's default, written at once by a local-only
  save ([below](#local-only-durable-saves)) that preserves the survey
  and history byte for byte. This also works for read-only files.
  A legacy file keeps the default in memory until the upgrading save.
  Closing without saving loses nothing because every open materializes
  the same default ([Unsaved changes](#unsaved-changes)). Only the exact
  string `"full"` enables history uploads. Unknown strings behave as
  `"disabled"` and survive rewrites verbatim. Non-strings fail decode.
- **A stale un-uploaded mark cleared.** A SpeleoDB copy marked un-uploaded
  whose survey is exactly its BASE revision's (the edit that set the mark was
  lost) opens clean, and the same local-only save writes the cleared mark
  ([The un-uploaded mark](#the-un-uploaded-mark-and-the-base-survey-digest)).

## Save Pipeline

### Backend (`save_with` in `project_io.rs`)

```
1. Lock the project and resolve the destination (the open file or an
   explicit path with the .stalx extension). Refuse a read-only project
   (READ_ONLY_FILE) or an unreachable folder (FS_PATH_NOT_FOUND).
2. Use a fresh UUIDv4 project.id for Save As to a different file and
   Save a Copy. On ordinary saves, assign a UUIDv4 if the id is missing.
3. Validate the project to encode. An invariant violation refuses the save
   ("Can't save: ...") and leaves the project in memory.
4. Build the bytes with stalx_v2::encode_validated_with_layout, the
   generator "Stalagmight <version>" and the persisted history window.
   DetachedCopy omits speleodb and local. Normal saves of a SpeleoDB copy
   whose survey matches BASE again clear its un-uploaded mark in these bytes
   (see The un-uploaded mark below).
5. Pick the guard: the open file must still hold what was last read or
   written; a project never written expects nothing at its path; an explicit
   Save As destination is overwritten (the dialog confirmed)
6. A write over a legacy file (the open file's first save, or a Save As onto
   another legacy file) goes through legacy_upgrade::upgrade, which settles
   the original in place, removes its sidecars and keeps it in the backups
   folder, then runs step 7 (see Upgrading a legacy file)
7. write_atomic: unique sibling temp file (<prefix>.<pid>.<seq>.<rand>.tmp),
   sync, guard check, place (rename, or hard-link + unlink for Guard::Absent on
   Unix), stale-temp sweep, folder sync. If mode is DetachedCopy (Save a Copy
   of a SpeleoDB project), seed the copy's display settings in app data
   when available, note it in recents and return unlinked_copy_path without
   touching the open project's path, guard or flags
8. Adopt the saved project.id and update file_path, fingerprint, origin
   (now version 2) and display keys.
   Clear dirty unless dirty_seq moved during the save. Clear local_pending
   and local_pending_asks, remember the saved history and release the locks.
   Flush pending display settings separately, best-effort.
9. Update recent projects in config
10. Rewrite a migrated project's 0.6.0 dive-plan pins (never fails the save)
11. Return CommandResult with saved_path (or unlinked_copy_path), and
    speleodb_unpushed_cleared when step 4 cleared the un-uploaded mark
```

Except on a legacy file, nothing is written before step 7, and step 7 either
replaces the file whole or leaves it as it was. Over a legacy file, step 6
writes first: it can rename a settled copy over the original (its bytes
change, its survey does not), remove its `-journal` / `-wal` / `-shm` and
write the backup, and a failure after the settle leaves the original settled,
with the session's guard following its new bytes.

The first implicit save of a project never written (a deferred new project's
reserved path) moves to the next free name (`<name>_1.stalx`, ...) when a file
appeared at that path meanwhile, and writes over an empty file there (Android's
document picker creates one before it returns the path).

### An unchanged project saves to the same bytes

The format is canonical: the same model gives the same bytes
([file-format.md section 8](file-format.md#8-canonical-form)), so saving,
opening and saving again with no edit writes the file byte for byte the same,
history included. SpeleoDB keeps a linear Git history. Editing a single
measurement changes a handful of lines (the shot row, `summary` if affected,
`project.modified` and `history`). Display toggles leave those bytes alone.
Times are RFC 3339 UTC with nanoseconds, kept in years 0001-9999 (a `.plnx`
matches its project by the `created_at` instant).

The format gates pin this: `persistence/stalx_v2/format_v2_canonical_tests.rs`
and `format_v2_roundtrip_tests.rs` on the codec, and the AppState-level
file-format gate (`core/state/format_property_tests.rs`, see
[Testing Recipes](testing-recipes.md#the-file-format-gate)) on save,
open and save again.

### Frontend (`saveProject` in `projectSaveActions.ts`)

```
1. invoke('save_project', { path })  (or 'save_project_overwriting', below)
2. If unlinked_copy_path in result: toast the copy's location and stop - the
   open project was NOT saved (a detached copy was written elsewhere), so
   file_path and isDirty are left untouched
3. If saved_path in result, update project.file_path in store
4. refreshUndoState() - lightweight, just fetches can_undo/can_redo booleans
5. Clear isDirty only if no newer edits arrived during the save
6. If speleodb_unpushed_cleared and no newer edits arrived, clear the speleo
   store's hasUnpushedEdits (the exit prompt reads it)
```

Save completion checks the original project identity and load generation before
updating paths or dirty state. A late result cannot repaint a replacement project.

A save never changes the survey (no save-time heals), so it needs no
`refreshProjectState()`; the store still refreshes after a save of a project
the integrity check had flagged, as a cheap safety net. On first save or
Save As, the backend returns `file_path` via `CommandResult.saved_path`.
When the save produced a detached copy instead
(see Save a Copy below), the path comes back in `unlinked_copy_path` and
`saved_path` is absent.

## Atomic Save (Temp File + Rename)

Every write of a project file, the local-only ones included, goes through
`stalx_v2::write_atomic` / `write_atomic_slices` (`persistence/stalx_v2/atomic.rs`):

1. Serialize in-process writers for the destination (`PathWriteLock`), pre-check
   destination metadata against the guard, and fail early if a directory blocks
   the legacy `<file>.tmp` path (preserving recovery/crash-test obstacles)
2. Create a length-bounded unique sibling temp file beside the destination
   (`<prefix>.<pid>.<seq>.<rand>.tmp`, at most 255 bytes so long UTF-8 filenames
   stay within `NAME_MAX`, opened with `create_new(true)` so concurrent writers
   never clobber each other and symlinks cannot be followed; mode `0600` on Unix
   before inheriting the destination's permissions), write the payload, and
   `sync_all` it: one data sync
3. Check the guard (below)
4. Place the temp onto `<file>`: `rename(<temp>, <file>)` - atomic on POSIX,
   nearly atomic on Windows; no handle on the destination is open across it. A
   first save (`Guard::Absent`: nothing may be there) instead hard-links the
   temp to `<file>` and unlinks the temp on Unix, so a file that appeared after
   the check in step 3 refuses the save (`Exists`) instead of being replaced.
   Where the volume has no hard links, and on Windows, it is the checked rename,
   with that brief window open. An unlink that fails after the link (or a crash
   between the two) leaves the temp as a second NAME of the saved file, not a
   copy. While it still shares `<file>`'s inode (before a later save replaces
   `<file>`), the recovery dialog skips it (`same_file_on_disk`). The
   post-placement sweep of the next save unlinks that name in the same process
   or on Linux (via dead-PID detection); on macOS, because the next save
   replaces `<file>` with a new inode before sweeping and dead-PID detection is
   Linux-only, a crashed prior-PID link is not swept automatically and can then
   appear in recovery as an older interrupted save
5. Sweep superseded temp siblings after successful placement: any leftover
   legacy `<file>.tmp` (if not a directory), plus stale unique temps from this
   PID, from dead PIDs on Linux (`/proc/<pid>`), or on Unix any hard link
   sharing the newly placed `<file>`'s `(dev, ino)`
6. Sync the folder (Unix; a failure is logged, not returned: the file is
   already in place. The warning is logged once per run, later failures at
   debug level, so a network or removable volume does not repeat it on every
   save)
7. On any failure before placement: delete the temp; the destination is
   untouched

A symbolic link at the project's path is replaced by the saved file, not
written through. A torn temp never reads as a project: the format's last
member is `"end":true`, so a truncated file is refused, and the recovery
dialog never offers one (it offers any complete `<file>*.tmp` sibling, including
both legacy `<file>.tmp` and unique `<file>.<pid>.<seq>.<rand>.tmp` files when
not truncated for `NAME_MAX`, which restores as the interrupted save).

The crash-timing gate (`src-tauri/crates/core/src/core/state/crash_property_tests.rs`,
see [Testing Recipes](testing-recipes.md)) holds this promise up: it builds the
exact files a kill at each step would leave, the legacy upgrade's steps
included, and asserts the destination comes back as EXACTLY the old project or
EXACTLY the new one, and that the next save succeeds.

## The external-modification guard

The open file's `FileState` remembers the fingerprint of the bytes last read or
written. Just before the rename, a destination whose length or SHA-256 differs
(another program, a sync client, a second Stalagmight wrote it, or it was moved
or deleted) refuses the save with `EXTERNALLY_MODIFIED: <path> was changed by
another program since it was opened`; nothing is written and the edits stay in
memory. A file that is gone (moved or deleted) is refused with
`EXTERNALLY_MODIFIED: FILE_MISSING: <path> was moved or deleted by another
program since it was opened` (`FILE_MISSING_MARKER`, `guard_refusal`). A
FIRST save (a project whose path was chosen free, `Guard::Absent`) that finds a
file at that path, at the guard's check or at the hard-link placement, is
refused with `EXTERNALLY_MODIFIED: FILE_EXISTS: <path> already exists`
(`FILE_EXISTS_MARKER`): that file is not this project's. A touch or a rewrite
with the same bytes is no change. The local-only saves are guarded the same
way.

The frontend asks (`SaveConflictDialog`, a modal: data is at risk):

- **Keep my version** ("Save it where it was" when the file is gone):
  `save_project_overwriting` writes over the changed file
  (`AppState::save_project_overwriting`, the guard skipped);
- **Save as a new file**: the Save As flow, which leaves the changed file alone
  and moves the session to the new one;
- **Use the file's version**: reopen the file as it is now, discarding the
  unsaved changes. Not offered for a file that is gone (`FILE_MISSING`; the
  prompt then says the file was moved or deleted), nor for a file that
  appeared where a first save goes (`FILE_EXISTS`; opening it would put a
  stranger's file in the project's place, and the prompt says "A file named
  ... appeared at this location"). It is ONE backend operation
  (`reload_project_full_binary`, `AppState::do_reload_project_full`, through
  `loadProject(path, { reload: true })`): the file is read and decoded (or
  converted) once, as a load reads it, and replaces the session only when it
  opened, in the load's own commit, which also refuses when the session moved
  during the read. Nothing is closed first, so a file that would not open
  keeps the session and the unsaved changes, with the reason shown in the
  prompt. (It used to check the file, close the session, then load it: a
  sync client writing the file between those reads, or a load the frontend
  turned away after the close, lost the edits);
- **Decide later**: keep editing.

While the prompt is open no autosave countdown runs (`useAutoSave` skips
arming and firing while `activeDialog` is `save-conflict`), so a background
save cannot fail behind the user's answer.

A SpeleoDB-managed copy gets only Keep my version: its reload belongs to the
sync. An autosave refused this way raises no modal: the autosave banner says
the file was changed by another program and autosave pauses until a save
lands; the banner's Save opens the prompt.

## Read-only files

A version 2 file this build cannot rewrite without losing something - an
unknown `requires` feature, or an unknown key in a survey record (stations,
lines, shots, datums, placements, closures, Sections) - opens read-only, with
the "made with a newer Stalagmight" banner. The backend refuses every edit,
undo, redo and save of it with `READ_ONLY_FILE: ...`; the frontend's
`useEditingBlocked` reports it as a project-level block, and autosave pauses.
An edit the frontend turns away before any command leaves (a key typed into a
data-table cell, F2, Delete on a selection) shows the same worded notice as a
refused Ctrl+Z (`notifyIfFileReadOnly`), once while it is on screen; the
Ariane export's notice about lines without a zero datum does not suggest
setting one (demo finding I-10). Saving it is never an error (demo issue
N-1): Save, Ctrl+S, Save As, Ctrl+Shift+S and Ctrl+I give that same notice
before any IPC or file dialog, and a save refused anyway (`surfaceSaveFailure`)
gets it too, never the "Save Failed" dialog. Save As is not offered either: a
copy would be written by this version's encoder, which drops what the newer
version stored, so the backend refuses every destination. The menu's Save,
Save As, Save and Close, Import and Import from MNemo are off; Save and Close
and Close Project close without saving or asking, since nothing of the user's
can be unsaved. A disabled menu row, these and the station menu's edit rows,
says why in the app's tooltip, and a click on it shows the notice (N-12);
Save and Close's reason points to the row that does what the user wants:
"Nothing to save: use Close Project." (V-4). The toolbar's Import, Undo and
Redo say why the same way (V-5). The status bar reads "Read-only" (N-7). Local-only
durable saves still copy the survey members byte for byte and preserve
unknown keys in `local`. Display settings work independently in app data.

## Upgrading a legacy file

The first save of a migrated legacy file (its origin is `Legacy` in
`FileState`) writes version 2 over it, through `legacy_upgrade::upgrade`
(`core/state/legacy_upgrade.rs`), as does every other write over a 0.6.0 file
of the user's (a Recents rename, a link strip, a Save As onto one). The one
write over a legacy file that keeps no backup is a SpeleoDB download
installed over a 0.6.0 copy in the pull cache (`install_cache_bytes`,
`Guard::Overwrite`): that copy's data is on the server. Until a save writes the open project (to
its own path, or a Save As elsewhere) the status bar reads "Old format:
converted when you save" instead of "Saved": the frontend asks
`project_file_is_legacy` with the rest of the file status, and the converting
save's `legacy_converted` clears it (demo issue N-6). A conversion that raised
no notice reads the same.

Kept stations are part of base v2. An empty or missing `requires` list
does not signal an upgrade. Only legacy station `aliases` identify an
earlier v2 file. With the compatibility token `"archived-stations"` present,
`aliases` counts as unknown survey content instead. For legacy aliases,
`Decoded::upgrade` converts the survey in memory on open and sets up a
pending upgrade (`FileState::upgrade_pending`). The status bar shows the
same old-format message. The conversion notice leads with "Upgraded from
an earlier version 2 file" and reports that history was dropped. On the
first save, `legacy_upgrade::upgrade` keeps the original in Recovery and
replaces it. A JSON file needs no SQLite sidecar handling.
Until then the file is still a version 2 file, so local-only rewrites work on
it; they copy `requires`, the body and the unread history, and the file stays
the earlier one. A Recents rename of such a closed file is a local-only
rewrite too. A SpeleoDB revision of that kind is converted on install, like a
0.6.0 revision.

A legacy file is not always one file. Beside a file an old build was killed
writing sits a HOT `-journal`: it holds the before-images of the pages the
interrupted write had already put into the file, so only the pair is the survey
0.6.0 committed. Beside a file another tool left in WAL mode, the `-wal` can
hold the newest commits. SQLite finds both by NAME. So the JSON file must never
appear beside one (an old build opening it would roll the journal's pages into
it), and the original must never lose one while it still needs it (the file
alone opens as another survey). The upgrade runs in this order:

1. Read the original and check the guard: a file that is not what the open read
   refuses with `EXTERNALLY_MODIFIED` before anything is written.
2. If a hot journal or a WAL with frames is beside it, **settle** it: fold them
   into a private copy (`persistence::legacy_settle`: a read-write SQLite open
   rolls the journal back and checkpoints the WAL, exactly as the frozen
   reader's open does on its own copy, so the result is the survey the open
   showed), write that copy beside the original under a hidden name, sync it,
   check the guard again, and rename it over the original. The original's bytes
   change, its survey does not.
3. Remove every `-journal` / `-wal` / `-shm` beside the original: none holds
   anything the file does not now.
4. Keep the original: write its bytes to `<app data>/backups/` under a hidden
   name, sync it, rename it to `<stem>.<path key>.<UTC stamp>.pre-v2.stalx`, sync the
   folder. The kept copy is one self-contained SQLite file, never a pair. When
   a copy of this project with the same bytes is already kept (the original
   restored from Recovery, then saved again), nothing is written: Recovery
   would only list the same original twice.
5. Write version 2 (`write_atomic`, above), guarded by what the original holds
   now.

A kill between any two steps leaves the project's path holding the survey the
user had or the complete version 2 file. Between steps 2 and 3 the settled file
sits beside the old sidecar: that is SQLite's own state after a rollback or a
checkpoint, and a replay leaves the file as it is. The Recovery dialog only
ever sees a complete kept original, and only once the original beside the
project needs no sidecar.

If a step fails, the original stays whole (settled, or as it was). When the
settle already rewrote it, the session's guard follows the new bytes, so the
next save works. A failed write removes the copy step 4 kept while the original
still holds the same bytes (never a copy an earlier upgrade kept), so an
autosave retried on a read-only folder does not fill the backups folder. The next upgrade of the same file removes what a
killed one left behind (the hidden settled copy, a partial backup). Nothing
else is ever removed from the backups folder: it is not pruned, so every
original an upgrade kept stays there (Recovery offers the ones of the
project's path) until the user deletes it. An original
whose unfinished changes SQLite cannot fold in (a damaged pair) is never
replaced, not even by Keep my version: there would be no whole copy of it. The
save says so ("the original's unfinished changes could not be finished") and
Save As still works.

Settling replaces the original by a rename, so it needs what the version 2
write needs (a writable folder) and nothing more: on Unix a write-protected
legacy file in a writable folder upgrades like any other and keeps its
permission bits. On Windows a rename cannot replace a read-only file, so the
upgrade of one is refused like its version 2 write would be; the staged
settled copy never carries the read-only attribute, so nothing is left beside
the original. On write-protected media the upgrade is refused with
`PERMISSION_DENIED` and changes nothing.

The Recovery dialog lists the kept originals with the project's own backups
(`list_project_backups`, as "Original before the upgrade to the new format"),
and Restore puts one back after the user confirms; the file it replaces is
kept as `<project>.stalx.pre-restore`, which the dialog lists too, so the
restore can be undone ([SPEC 14.4](SPEC.md#restore-from-backup)). The
converting save says so (`CommandResult.legacy_converted`: `saved` over the
file itself, `saved_as_new_file` for a Save As elsewhere, which leaves the
0.6.0 file as it was; set once, on the save that wrote the first version 2
file): the conversion banner, when it shows, turns its sentence on saving to
"Saved in the new format; ...", and with no banner showing (dismissed, or a
conversion that changed nothing visible) a success toast says "Saved in the
new format; the original is kept in Recent Projects". Until that first save
the file stays in SQLite format (see [What an open writes](#what-an-open-writes)
for hot-journal rollback). SpeleoDB changes wait in memory (`local_pending`)
for the upgrading save. See [Unsaved changes](#unsaved-changes) for which
changes prompt on close. Display toggles persist independently and never
trigger a conversion.

A SpeleoDB unlink (`persist_local_state_upgrading`) upgrades the file with the
survey it holds on disk (migrated again; the session's unsaved edits stay
unsaved) and the session's local state, the original kept like any other.
Save as an unmanaged file opens the detached copy right after the unlink, so
a pending unlink would be lost and the cache copy left linked. The migration
runs without the project lock, as an open's does, so other commands are not
held for the seconds a large file takes; the write happens under the lock
only if the project is still the one migrated (same file, same session,
still unconverted, the guard's fingerprint unchanged). A save of ours in
between makes it start over, as a local-only save of the now converted
file; another program's change is refused by the write's guard.

Other writes to a closed legacy file upgrade it the same way, with the same
backup: a Recents rename (`set_project_name_for_path`) and the removal of a
foreign copy's SpeleoDB link (`speleodb_remove_link_at`). Each owes what the
upgrading save does (`AppState::finish_closed_upgrade`): the `.plnx` beside
the file has its 0.6.0 pins rewritten with the record parity of the
migration that was written (step 10 of the save pipeline), and when that
conversion changed what the user sees, its notice is kept for the next open
of the file in this session. A Save As (or Save a Copy) onto a legacy file
other than the open one goes through the upgrade too: the JSON file never
lands beside that file's sidecars, and the 0.6.0 file it replaces is kept in
Recovery under the destination's name.

## Display settings

`DisplayStore` writes per-machine preferences atomically to
`<data_local_dir>/display-settings/<key>.json`. The app looks up a key
derived from `project.id` first, then one derived from the canonical file
path. If neither has settings, the app reads legacy `local.display` values
(strings or booleans) or the migrated SQLite settings as a one-time seed.
Committing a writable open seeds the store or promotes path settings to
the id key. A read-only open keeps the fallback in memory. An ordinary
save of an id-less file moves its preferences to the new id. The path
entry is removed best-effort after the id entry is durable. Files copied
through the OS share display preferences while they share a `project.id`.
Save As and Save a Copy mint a fresh `project.id` and copy the current
preferences so later changes leave the original alone. A detached copy
omits `local` entirely, so its preferences depend on a successful store write.
Creating a project at a reused path masks any previous path settings with
an empty entry for the new id.

SpeleoDB downloads retire a path entry only after the replacement file
and its id settings are durable. If the store write fails, the cache keeps
this machine's view in `local.display` even if the user closes without saving.
Local-only rewrites preserve the raw `local.display` object on
read-only files and while migration is pending. A writable save retries
migration and keeps the fallback in the file until the store write succeeds.

The store requires an absolute app-data directory. If none is available,
settings stay in memory. Loading and writing settings are capped at 1 MiB
per file. Before replacing a damaged or oversized file, the store checks
its version and fingerprint from the same read, capped at 4 MiB. It leaves
larger files, non-regular files and unsupported versions untouched.
Foreground and background writes share `store_io_lock`.

The UI command `save_display_setting` updates `FileState.display_settings`
immediately and schedules a background write (120 ms debounce, 400 ms
maximum wait). The worker holds only `store_io_lock` during disk I/O. It
skips a batch that returns to the persisted values. A new project keeps
settings in memory until its first successful save, even if it already has
an id or a reserved path. That save assigns the store key and writes the
current preferences. Discarding an unsaved project leaves no store entry.
A toggle never locks, hashes or rewrites the project file and never marks
it unsaved.

A normal project save flushes outstanding settings separately after
releasing the project locks. Close and switch also flush best-effort.
Exit and update restart bound the wait to 5 seconds
(`EXIT_LOCK_RELEASE_TIMEOUT`). A failed flush is logged.

## Local-only durable saves

`AppState::persist_local_state` rewrites the open file's `speleodb`, `local`
and `history` members and copies every other member of the file on disk
verbatim behind the external-modification guard (`stalx_v2::CachedV2` +
`stalx_v2::write_atomic_slices`). It rewrites from the pre-indexed slices the
open or last write kept (`FileState.saved_bytes`, used only while its
fingerprint matches the guard), streaming the immutable survey body directly to
a unique sibling temp file (`<prefix>.<pid>.<seq>.<rand>.tmp`) in a single pass
with zero body copies and zero JSON re-parsing,
while the guard stream-hashes the destination with a fixed 16 KiB buffer
(`Fingerprint::hash_file`). Without kept bytes it reads the file first, checked
against the guard.

This makes SpeleoDB state changes durable without saving the survey,
including push results, the Unwind chain and watermark, verification stamps,
history cuts and logout bookkeeping. The first edit writes the transition to
dirty immediately (`mark_remote_dirty`). Later edits restamp `last_edit_at`
in memory, where the push fence and `local_copy_state` read it. The stamp
reaches disk with the next save or local-only save.

A Recents rename of the open project is durable at once in the same way,
rewriting only `summary.name` and `project.name` via `CachedV2::rename_atomic`
behind the guard (`recent_projects.rs`); it is not an undo step, and unsaved
survey edits stay unsaved. Blocking
project-file IPC commands (`save_project`, `save_project_overwriting`,
`set_project_name_for_path`, `merge_projects`, and recovery commands) run off
the UI thread via `async fn` + `spawn_blocking`.

While the survey has unsaved changes, a local-only save writes the history the
file last held, never the in-memory stacks (they describe a body the file does
not have). It works on read-only files. On a legacy file or a project never
saved it marks `local_pending` for the next real save. See
[Unsaved changes](#unsaved-changes) for when this prompts on close. A legacy
SpeleoDB unlink upgrades the file at once, as described above. A caller
that already holds the `project` guard uses `persist_local_state_at`
(`Mutex` is not reentrant).

A local-only save refused after a push LANDED (the file was changed by another
program while the upload ran) is logged, never a push failure: the commit is on
the server, memory holds the new BASE and the clean dirty bit, the
clear-on-push still runs, and the next save writes them, after the save-conflict
prompt (`speleodb_record_landing`, review G-speleodb-7).

## The un-uploaded mark and the BASE survey digest

The dirty bit's flip is durable at the edit (`mark_remote_dirty`, above), so a
crash after an edit still knows there was work; the edit itself reaches the
file only with the next save. A crash, or a close with "Don't save", in between
leaves the mark over a file that holds exactly its BASE revision. 0.6.0 had the
same (one UPDATE per edit). Taken at its word, that mark made the next open
refuse to update the copy ("this project has local edits that were never
pushed") and the exit and sign-out prompts ask about work that did not exist
(the SpeleoDB protocol fuzzer's F2, fix S2).

So whether a copy has un-uploaded work is decided by the survey it holds
(`speleodb_base_survey.rs`):

- **Recorded.** `local.speleodb.base_survey` binds the survey digest to the
  BASE revision id. `stalx_v2::survey_digest` excludes `project.id`,
  `project.modified`, `counters`, the link's endpoint and name, and the
  non-survey members listed in [file-format.md section 12](file-format.md#12-how-stalagmight-saves).
  Undo leaves counters advanced, so an add followed by Undo can still
  match BASE.
  It is written at every install of bytes known to be the BASE revision's
  (`PreparedDownload::cache_bytes`, which records it only when the caller named
  the revision it downloaded and that revision is the link's BASE: a pull and a
  fast-forward name their pinned tip, a View or Restore the revision it fetched)
  and at every confirmed upload, from the bytes that went up (the 200 arm when it
  names the new revision, the 304 arm). A change of BASE or of project drops it
  (`FileState::set_speleo_link`). A Restore of an older revision rides on the tip
  and records none, whatever its mark says; a Restore of the tip records the
  tip's (F2-digest-1).
- **Vouched for.** `local.speleodb.base_survey_edit` is the `last_edit_at` this
  build vouched for: every edit it records (`mark_remote_dirty`) sets it to the
  new edit time, when it still equalled the old one; otherwise the digest goes.
  The digest counts only while the two are equal. A writer that does not know
  the digest keeps both keys as unknown keys, and an edit it records moves
  `last_edit_at` alone: that writer may have uploaded without dropping the
  digest (an older build, a third-party tool), so from there the mark is taken
  at its word (F2-digest-2).
- **Dropped at every upload.** The digest holds only while SpeleoDB holds
  nothing of this copy past BASE. An upload whose answer is lost may have
  landed (#193), and a survey taken back to BASE's is then a change to upload,
  not a clean copy, so the push drops the digest in the save it starts with
  (`speleodb_upload`): a crash during the upload cannot bring it back, and only
  a confirmed landing records one again. An upload that certainly landed nothing
  (never sent, or refused) puts the digest it dropped back, on disk too
  (`speleodb_put_back_base_survey`, #840 S8): SpeleoDB holds what it did before
  the attempt, also when the refusal ended the login. After a lost answer the copy goes without one until its next
  confirmed upload or download.
- **Read.** A marked copy whose survey on disk has that digest holds nothing
  to upload. The shared link probe (`probe_link`, `read_cache_file`) reads
  such a file whole and reports it clean, writing nothing: the listing behind
  the sign-out and held-lock prompts, the replace guard, the fast-forward arm
  and the offline open agree. Only a marked file with a vouched digest is read
  whole, and a copy found to hold real work is remembered by its length,
  modification time, digest and edit time, so the listing fetches that follow
  do not read and hash it again while it is unchanged (F2-digest-5). Only that
  answer is remembered: a stale entry can keep a mark, never clear one.
- **Cleared.** An open clears the stale mark and writes it with the open's
  local-only save; a save whose survey is BASE's again (an edit taken back,
  by hand or by Undo) clears it in the file it writes and tells the frontend
  (`CommandResult.speleodb_unpushed_cleared`). Only the mark is cleared:
  `last_edit_at` stays, and a landing sets the mark for an edit after the
  push started instead of leaving it as it was. A save while an upload runs
  has no digest to clear the mark with (above), so the copy cannot end clean
  over the new BASE.
- **Unknown stays marked.** A copy without a digest (a 0.6.0 copy, a version
  2 copy installed before the digest existed) keeps today's behaviour, as
  does a survey that differs from BASE's in any byte the digest covers (an
  ignore kept only for a shot the history can bring back, another writer's
  layout): the conservative answer is the mark.

## Unsaved changes

`AppState::has_unsaved_changes()` (IPC `has_unsaved_changes`) is the
backend's "changes no save has written": `FileState.dirty`, set by every
recorded edit, by undo and redo, and by an Ignore or Unignore of a warning
(ignored warnings are survey content: they ride the next save, and "Don't
save" discards them); on a legacy file not yet upgraded, a survey the open itself
changed (`conversion_unsaved`, below); and, on such a file, the local state
waiting for the upgrading save that a close would lose for good
(`local_pending_asks`), which 0.6.0 wrote in place at once and which "Don't
save" now discards. The rule (`FileState::local_pending_asks`): a deferred
change asks when a close that drops it changes what the user or the server
sees afterwards. So the SpeleoDB name fold (the next open would show the old
name), the link's sync state (the dirty bit, BASE, the Unwind chain pointer,
the inherited-history watermark) and the history a confirmed push pruned (the
next push would send it again) ask. A materialized undo mode and the lock
re-verification time wait for the upgrading save (`local_pending`) without
prompting. Losing either on close is harmless. On a v2 file, the app writes
sync changes synchronously. A normal save clears both pending flags and
clears `dirty` unless newer edits arrived mid-save. Display toggles use
`DisplayStore` independently of these flags on every file format.

A 0.6.0 file whose survey changed on open (a merge opened into a loop
closure, a line moved: the conversion
notice says which) is modified from the start, although every open of that
file repeats the change: otherwise it would be written with the next unrelated
save. Until a save writes the project the status bar reads "Unsaved changes",
the window title has its star, and leaving asks, in words that say the open
made the change ("You made no edits"). It never arms autosave, which would
convert a file the user only looked at: the frontend keeps it apart from
`isDirty` (`conversionUnsaved`, `selectProjectModified`), and the first edit
starts autosave as usual. A conversion that only shows names differently does
not count, nor does a SpeleoDB copy, whose file belongs to the sync and which
may only be open for viewing. The frontend keeps its own `isDirty` for
the indicator and autosave; it asks the backend after an Ignore, and never
marks the project unsaved for a display toggle. Every way out of a project
(quit and the window X, close, opening another project, local or from
SpeleoDB, New Project, an account change, and the saves "Keep the lock" and
"Quit now" make first), and an explicit Save of a SpeleoDB copy with nothing
to upload, asks `askOpenProjectUnsaved` (`src/utils/unsavedChanges.ts`):
`isDirty`, or else the backend's flag, read at that moment. So a 0.6.0 file's
`local_pending_asks` gets the unsaved-changes prompt (and Ctrl+S saves it on
this computer instead of saying "No changes to upload"), while it still never
arms autosave. The ask is bounded (`UNSAVED_ASK_BOUND_MS`, 2 s): a backend that
does not answer in time, or a failed ask, counts as unsaved, so the window X
still gets its prompt from a stalled backend. And the answer belongs to the
project it was asked about (its path, `created_at` and load): when a load or a
close lands during the ask, no exit acts on the old answer. Quit, New Project,
"Quit now" and an account change decide again for what is open now, an open
is routed again, and close and "Keep the lock" step aside.

## Failure classification

Every failing save goes through `save_failure` (`project_io.rs`), which logs the
whole `anyhow` chain at WARN and prefixes the `CommandResult.error` with the
marker that tells the frontend which remediation to show. `src/utils/saveErrors.ts`
mirrors the markers; `saveFeedback.ts` turns them into copy.

| Marker | Means | Surface |
|---|---|---|
| `FS_PERMISSION_DENIED` | The OS refuses a destination that IS there | `SavePermissionDialog` (folder-access guidance) |
| `FS_PATH_NOT_FOUND` | The folder is gone, or its drive is not connected | Error dialog, "the folder no longer exists or the drive is not connected" |
| `FS_PATH_TOO_LONG` | The path is past what the OS will open (Windows `MAX_PATH`) | Error dialog, "save to a shorter path" |
| `EXTERNALLY_MODIFIED` | The guard refused: the file changed on disk (`FILE_MISSING` after it: the file was moved or deleted; `FILE_EXISTS`: a first save found a file at its path) | `SaveConflictDialog` (manual save), the autosave banner (autosave) |
| `READ_ONLY_FILE` | The file was made with a newer Stalagmight | The read-only notice (warning toast, key `edit-disabled`), never the error dialog |
| (none) | Everything else - disk full, an invalid survey | Error dialog, backend message verbatim |

The version 2 writer reports typed I/O errors with the step that failed
(creating, writing or flushing the temp, checking the file on disk, moving
the new file into place), so a permission denial or a missing path classifies
from the error chain itself. The destination-folder probe (gone, refuses a
probe file, or accepts one) and the Windows `MAX_PATH` measure remain for an
error that names neither (#429).

## Save a Copy (SpeleoDB-managed projects)

A project carrying a SpeleoDB link lives at exactly one usable path: the
pull cache (`<cache>/speleodb/<project_id>/project.stalx` - see
`core/state/speleodb_foreign.rs` for the invariant). Save As on such a project
therefore does not relocate the session; it writes a detached copy
(`Mode::DetachedCopy`):

- The copy gets a fresh UUIDv4 `project.id`. It carries the survey and
  reachable ignored warnings and omits both `speleodb` and the entire
  `local` member. After writing the copy, the app seeds its separate
  `DisplayStore` entry from the current settings, best-effort.
- The copy drops inherited undo entries. With a watermark it keeps only
  the contiguous redo steps after that watermark starting at the next
  redo. If the inherited extent is ambiguous, both stacks are omitted.
- The session stays on the managed file: `project.file_path`, the guard and
  the dirty state are untouched. The backend reports the copy via
  `CommandResult.unlinked_copy_path` and deliberately leaves `saved_path`
  unset so the frontend cannot re-point itself at the copy.
- The copy is added to Recent Projects.
- An explicit destination that IS the managed file is an ordinary save of it.
- "Save my version as an unmanaged file" is this save followed by an unlink, a load of
  the copy and the removal of the managed file (see "A local file at the copy's place"
  in [SpeleoDB.md](SpeleoDB.md)). There the session does move to the copy.
- Implicit saves (Ctrl+S, auto-save, the pre-push flush) are unaffected: they
  carry the link forward as always.

Opening a linked `.stalx` from any non-canonical path is refused by
`do_load_project_full` with a structured `SPELEODB_MANAGED` error; the frontend
raises `SpeleoManagedFileDialog`, offering to open the managed copy from
SpeleoDB or to remove the file's link and open it as a local project.

## Auto-Save

Auto-save is handled entirely in the frontend via the `useAutoSave` hook (`src/hooks/useAutoSave.ts`). There is no per-command auto-save in the backend.

### How It Works

1. The hook subscribes to `isDirty` changes in the project store
2. When `isDirty` becomes true (any modifying command), a debounce timer starts
3. Each subsequent change resets the timer
4. When the timer fires, `saveProject()` is called
5. When the save clears `isDirty` to false, the timer is cancelled and "Saved" flashes briefly (if newer edits arrived mid-save or a detached copy was written, `isDirty` stays true and the status returns to `'idle'`)

### Guards

Auto-save only fires when all of these are true:
- `config.general.auto_save` is enabled
- The project has a `file_path` (either saved already or assigned a deferred reserved path)
- `isDirty` is true
- No save is already in progress
- It is not paused: a save refused as `EXTERNALLY_MODIFIED` or `READ_ONLY_FILE`
  pauses it (retrying would fail the same way) until a save lands or the
  failure banner is dismissed; an integrity save-block pauses it until the
  block clears
- No DMP import is under way (`isDmpImportUnderWay`). The wizard imports a file
  piece by piece, and every piece records the content hashes of the whole
  selection, so a save in between would leave a file that turns the missing lines
  away as duplicates. Edits already counting down when the wizard opens are saved
  at once, ahead of the import; the countdown starts again when it ends

### Configuration

```toml
[general]
auto_save = true                    # Enable/disable auto-save
auto_save_interval_seconds = 30     # Debounce delay in seconds
```

### Status Indicator

The `useAutoSave` hook exposes an `AutoSaveState` with:
- `status`: `'idle'` | `'pending'` | `'saving'` | `'saved'` | `'error'`
- `countdownStore`: subscribable store holding the seconds remaining until auto-save fires
- `cancelPending()`: cancel the current pending auto-save

A manual Ctrl+S while a timer is pending cancels the auto-save timer when it clears `isDirty`.

## Undo/Redo Persistence

Both stacks ride the file's `history` member
([file-format.md 5.15](file-format.md#515-history)), one entry per line, each
the canonical text the stack already holds (`UndoEntry`, `core/undo.rs`), so a
save copies text and re-encodes nothing.

- **What a save keeps** (`AppState::history_to_persist`): in Count mode (a local
  project or a SpeleoDB project in Disabled mode), up to the newest
  `general.undo_persist_limit` (default 20) entries of each stack, ALSO bounded
  by a combined 8 MiB persisted-JSON cap (`COUNT_MODE_PERSIST_BYTE_CAP`) across
  `undo + redo` - always reserving at least the newest 1 entry of each eligible
  non-empty stack when the limit is >= 1, and filling older `undo` entries
  before `redo` with the remaining budget. In Full mode (SpeleoDB), both stacks
  are persisted whole because their in-memory depth is already bounded by the
  4 MiB combined byte budget (`UNDO_BYTE_BUDGET_BYTES`, oldest evicted first,
  likewise always reserving at least the newest 1 entry of each non-empty stack
  even if a single large entry exceeds the budget).
  In memory, Count mode keeps at most `general.undo_history_limit` (default 100)
  entries per stack, ALSO bounded by a combined 32 MiB secondary byte ceiling
  (`LOCAL_UNDO_BYTE_BUDGET_BYTES`, again reserving at least the newest 1 undo
  entry and newest 1 redo entry when the limit is >= 1).
- **On open** every entry is decoded as untrusted input (size, version, strict
  layout, structural rules); one that fails drops the whole history with the
  banner, because an entry is only meaningful on the exact state the one
  before it left. An entry from the file has no session shot ids; its steps
  mint them.
- **Pushes** strip redo always and send undo only in Full mode, cut at the
  inherited-history watermark and then by bytes so the file fits the 5 MiB
  upload limit (newest entries kept).
- **A legacy file's** history is dropped on open (plan 7.2.8); a detached copy
  carries no history inherited from the server.
- On project close, stacks are cleared from memory.
- See [Undo/Redo](undo-redo.md) for the engine, the hybrid SpeleoDB mode and
  when the stack is cleared.

## Persisted names

The code calls a continuous run of shots a **Line** and a named grouping of
lines a **Section** (#327). The version 2 file uses the same words: `lines`
are lines and `sections` are Sections. A legacy SQLite file used the
pre-rename names (its `sections` table holds the lines, `cave_sections` the
Sections); only the frozen reader reads them now. Two places keep a pre-rename
spelling on purpose:

- **Display settings.** The Line names toggle is `showLineNames` in the
  frontend store. Its `DisplayStore` key stays `showSectionNames` so
  migrated settings keep their meaning (`src/store/displaySettingKeys.ts`,
  `core/loading.rs` and `core/state/project_create.rs`).
- **The dive-plan sidecar.** The `.plnx` JSON goes through `models::disk_names`
  (`core/state/dive_plan.rs`), which renames `line_id` <-> `section_id` and the
  other listed keys and tags on the way in and out.

## Legacy files and pre-release files

A legacy file is read by `crates/legacy` exactly as the 0.6.0 app opened it:
its schema migration chain, its side tables (station names and Station IDs,
per-shot credit, Sections, GPS fixes and accuracies) and its load pipeline,
then converted by `persistence::migrate` ([plan section 7](plans/2026-11-20_station-graph-model.md#7-migration-from-sqlite-legacy)).
The app never writes a SQLite `.stalx` (SQLite is used only for reading legacy
`.stalx` files, `.plnx` dive-plan sidecars, and tile caches).

**`.stalx` files written before the first release are test artifacts, and no
migration path is provided for them.** A pre-release file that the frozen
reader cannot read is expected to be re-imported from its source survey, not
repaired.

## CommandResult.saved_path

The `save_project` backend command returns the save path as a string in `CommandResult.saved_path`. This allows the frontend to update `project.file_path` without a full state refresh. A Save a Copy on a managed project returns `unlinked_copy_path` instead and leaves `saved_path` absent, precisely so this update cannot fire.

- Present on successful saves (regular save and save-as)
- Absent (`None`/`undefined`) on all other command results
- Serialized with `#[serde(skip_serializing_if = "Option::is_none")]` to keep other results compact

## Key Files

| File | Purpose |
|------|---------|
| `src-tauri/crates/core/src/core/state/project_io.rs` | Backend save, the guard choice, close |
| `src-tauri/crates/core/src/core/state/legacy_upgrade.rs` | The first write over a legacy file: settle, keep, write |
| `src-tauri/crates/persistence/src/persistence/legacy_settle.rs` | A legacy copy's hot journal or WAL folded into the file |
| `src-tauri/crates/core/src/core/state/project_load.rs` | Open: sniff, decode or migrate, commit |
| `src-tauri/crates/core/src/core/state/display_store.rs` | Per-machine display preferences and lookup keys |
| `src-tauri/crates/core/src/core/state/display_persist.rs` | Coalesced background display writes |
| `src-tauri/crates/core/src/core/state/open_file.rs` | `FileState`, the local-only durable save, `take_conversion_notice` |
| `src-tauri/crates/core/src/core/state/conversion_notice.rs` | The conversion notice and the banner's view of it |
| `src-tauri/crates/persistence/src/persistence/stalx_v2/atomic.rs` | `write_atomic`, `Fingerprint`, `Guard` |
| `src-tauri/crates/persistence/src/persistence/stalx_v2/encode.rs` | The serializer and its modes (normal, for push, detached copy) |
| `src-tauri/crates/persistence/src/persistence/migrate/mod.rs` | Legacy open and conversion |
| `src-tauri/crates/core/src/core/command.rs` | `CommandResult` with `saved_path` field |
| `src/store/projectSaveActions.ts` | Frontend `saveProject()` action and completion ownership |
| `src/components/Dialogs/SaveConflictDialog.tsx` | The prompt for a file changed on disk |
| `src/hooks/useAutoSave.ts` | Debounced auto-save hook |
| `docs/file-format.md` | The file format |
| `docs/undo-redo.md` | Undo/redo stack persistence details |
| `docs/configuration.md` | Auto-save config options |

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

### Confirmed project close

Hamburger Menu -> Close Project and the SpeleoDB workspace Close action share the
same close command. A clean close releases the lock only when SpeleoDB names this
account as its holder; over un-uploaded work the exit prompt decides (Upload / Keep
the lock / Discard / Cancel) and the backend never releases without the confirmed
discard. A close the backend reports as failed keeps the project open with a visible
error and pauses editing until the link status is refreshed. A release that fails
or is uncertain closes nothing: the claim stays unbound (editing paused) and the
in-app "Couldn't hand back the lock" dialog asks - Retry (the holder-checked
release again), Close and keep the lock (the lock waits for the next sign-in's
held-lock prompt) or Cancel (stay, read-only). Project switches and quits ask the
same question (see [SpeleoDB](SpeleoDB.md#save-switching-and-exit)). Local files
and saved unpublished changes remain intact unless Discard is confirmed. The API has no atomic
compare-and-release, so a server-side ownership change between the holder check and
the POST remains a protocol limitation.
