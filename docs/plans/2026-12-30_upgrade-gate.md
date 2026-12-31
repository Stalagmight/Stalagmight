# Ask before upgrading an older-format project

Issue: #970. Status: design, decisions 1-8 made, no open questions. Code
references are to `release/0.6.0` at `36d1409ce`.

## Problem

Opening a `.stalx` in the older SQLite format migrates it in memory
(`project_load.rs:364`, the `OpenedFile::Legacy` branch). The first save,
autosave included, rewrites the file as version 2 (`project_io.rs:452`), which
Stalagmight 0.5 and earlier cannot open. The user is never asked. The
conversion verifies itself, but an unexplained mismatch is only a count in the
conversion notice (`conversion_notice.rs:160`). The pre-upgrade original is
kept in the backups folder (`legacy_upgrade.rs:480`, `keep`), and the app never
says so.

## Decided

1. **Ask at open.** An older-format project asks first: Upgrade, or Open
   read-only. Nothing is written until the user chooses Upgrade.
2. **An unexplained mismatch opens read-only.** The app says what differs and
   offers "Upgrade anyway" as a separate, deliberate step.
3. **Name the kept original**, with a way to show it.
4. **SpeleoDB-linked projects wait.** An older-format project linked to
   SpeleoDB opens read-only, with the reason, until SpeleoDB accepts version 2.
5. **Ask on every open.** "Keep read-only" is not remembered; the read-only
   banner keeps an Upgrade button. No per-file state is stored.
6. **Earlier 0.6 files get a notice, not a prompt.** A version 2 file from an
   earlier 0.6 build (`upgrade_pending`, `project_load.rs:350`) stays editable;
   after its first save a notice says it was upgraded and that earlier 0.6
   builds can't open it. 0.5 can't open it either way.
7. **Keep the original at Upgrade.** Accepting the upgrade writes the backup
   at once, before any save, so the notice can name and reveal the exact file
   and the copy exists even if the app stops before saving.
8. **SpeleoDB says which formats it accepts.** Every SpeleoDB API response
   carries `X-Stalagmight-Accepts-Formats`, a comma-separated list of the
   `.stalx` formats the server accepts on upload (`1` is the older SQLite
   format, `2` is version 2), e.g. `1,2`. A linked older-format project may
   upgrade only when the last successful response from its own server in
   this session listed `2`. No header, a list without `2`, or no server
   contact yet this session all mean "wait": the project stays read-only and
   the banner says why. An error response changes nothing. The value lives in
   memory only, per session, so it is never stale across restarts.
   - **Asking:** speleodb-api 0.9 drops the headers of the replies it decodes,
     so the app asks on its own: one authenticated `GET /api/v2/user/` to the
     linked server (`probe_accepted_formats`), on open and on the banner's
     re-check, at most once per server per 30 s, and only while signed in to
     that server. When the answer lets the upgrade through, the prompt opens
     again.
   - **Why a capability list, not a minimum client version:** a minimum says
     which clients the server refuses, which answers "does it accept version
     2" only if the server drops version 1 the same day. A list lets the server
     accept both formats while 0.5 users move over, and a future version 3 is
     one more entry, not a new mechanism. A minimum client version is still
     worth adding for its own job, refusing outdated clients; it is out of
     scope here.
   - **Server side** (SpeleoDB): send the header on every API response; list
     `2` once upload accepts version 2.

## Behaviour by case

```
file opened                         opens as      prompt
----------------------------------  ------------  ---------------------------------
older format, clean conversion      read-only     Upgrade / Keep read-only
older format, unexplained mismatch  read-only     what differs; "Upgrade anyway"
older format, linked to SpeleoDB    read-only     why it waits; no Upgrade button
version 2, earlier 0.6 build        editable      notice after the first save
version 2, newer Stalagmight        read-only     unchanged
```

## Mechanism

The project opens as a normal session that is read-only until the user
accepts. There is no decision step before the session exists.

- **Why:** one install path (`commit_opened`, `project_load.rs:416`) serves
  every caller of `read_project_file` (`project_load.rs:273`), and the
  read-only state already blocks every edit path. The backend guards are
  `commands.rs:335`, `undo.rs:56` and `warnings.rs:834`; the frontend gate is
  `useEditingBlocked.ts:48-56`.
- **Stopping the save:** `save_project` already refuses a read-only file with
  `READ_ONLY_FILE_CODE` (`project_io.rs:393`), for manual saves and autosave
  alike. Autosave shows `banners.autosave.readOnlyFile` (`saveFeedback.ts:236`).
- **New read-only reason:** `ReadOnly` (`stalx_v2/decode.rs:845`) only
  describes a newer file today. It gains a reason for "older format, awaiting
  upgrade", carrying `{ mismatch: Option<summary>, held_by_speleodb: bool }`.
  The refusal text at `project_io.rs:395` ("made with a newer Stalagmight")
  becomes reason-specific.
- **Accepting:** a new IPC command, `accept_format_upgrade { acknowledge_mismatch }`,
  keeps the original, clears the reason and saves through the normal save,
  which upgrades exactly as the first save did. It refuses when the reason has
  a mismatch and the flag is false, or when the project is held by SpeleoDB. A
  save that fails leaves the project editable on the old file, with the usual
  save-failure feedback.
- **Other writes wait too:** a SpeleoDB unlink of the open file is refused
  while it waits, and a Recents rename of a closed older-format file is
  refused with "open it and choose Upgrade first".
- **Prompt:** the frontend reads the reason with the existing
  `project_read_only_reason` (`projectFileStatusActions.ts:113`) after
  `loadProject` (`projectStore.ts:999`). It shows the dialog on open, and a
  banner while the project stays read-only. The conversion notice
  (`ConversionNoticeBanner.tsx:79`) supplies "what differs".
- **Showing the original:** `revealItemInDir` (`@tauri-apps/plugin-opener`,
  already used at `GlobalView.tsx:558`). `accept_format_upgrade` calls `keep`
  (`legacy_upgrade.rs:480`) and returns the kept path; the save's own `keep`
  then finds it already kept (`already_kept`) and writes no second copy. Before
  Upgrade, the prompt names the backups folder.

## Tests that pin the silent upgrade

These change with this design. The list came from a name search, not from
reading each test.

- `c0_foundation_tests.rs:676`
  `a_legacy_file_opens_in_memory_and_its_first_save_upgrades_it_with_a_backup`
- `closed_upgrade_tests.rs:55-492` (9 tests, including the SpeleoDB copy at
  `:347`)
- Likely: `project_io_tests.rs:845,912`, `earlier_version2_tests.rs:263,353`,
  `format_property_tests.rs:678-758`, `load_change_notice_tests.rs`,
  `conversion_notice_tests.rs`, `commands/project.rs:844`

## Out of scope

- Merge and Add read sources through a private copy and never upgrade them
  on disk (since #680; not re-checked on 0.6.0).
- Writing version 2 files that 0.5 can read (no downgrade path).
- Stripping the SpeleoDB link of a CLOSED older-format copy
  (`speleodb_remove_link_at`, the managed-file prompt's "Remove the SpeleoDB
  link") still upgrades it without a separate ask. Refusing would strand the
  user: that prompt intercepts the open, so the file cannot be opened locally
  to choose Upgrade first. The user chose to make it a plain local file, and
  the original is kept.
