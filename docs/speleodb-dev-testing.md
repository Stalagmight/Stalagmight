# SpeleoDB testing

Stalagmight uses the published `speleodb-api` dependency declared in
`src-tauri/Cargo.toml`. Its own Cargo workspace and lockfile remain independent.
The API adapter and its tests are in
`src-tauri/crates/speleodb/src/speleodb/client/` and `client.rs`.

## Configuration

Copy `.env.example` to `.env` at the Stalagmight repository root. The live Rust
suite loads this file automatically with dotenvy. An explicitly exported
variable takes precedence. These variables configure tests only; the desktop
application continues to use its saved endpoint and credential storage.

| Variable | Purpose |
| --- | --- |
| `SPELEODB_INSTANCE_URL` | Test server base URL |
| `SPELEODB_OAUTH_TOKEN` | Existing bearer token, validated independently |
| `SPELEODB_EMAIL`, `SPELEODB_PASSWORD` | Email login, followed by profile validation |
| `SPELEODB_API_TIMEOUT_MS` | Timeout in milliseconds, including file transfers; defaults to `120000` (120 seconds) |
| `SPELEODB_API_RETRY_COUNT` | Additional attempts for safe reads and token exchange; defaults to `3` |
| `SPELEODB_API_TEST_ENABLED` | Exactly `true` enables live requests; defaults to `false` |

Defaults apply when neither the exported variable nor `.env` supplies a value.
Set `SPELEODB_API_TEST_ENABLED=false` to disable live requests explicitly.
Both authentication paths are required when live testing is enabled. Missing,
blank or placeholder credentials skip before any network operation, naming only the
missing variable names. Diagnostics distinguish disabled, incomplete configuration,
and execution; authentication/API/assertion/cleanup failures after validation fail
the test. Credentials are never printed.
The live suite uses a 120-second timeout for API requests and uploads, and a
120-second read-idle timeout for downloads, overridden by
`SPELEODB_API_TIMEOUT_MS`. Downloads also enforce a separate fixed total
download ceiling (`DOWNLOAD_CEILING` in `client.rs`) that is not changed by
`SPELEODB_API_TIMEOUT_MS`. Connections retain the application's 30-second
timeout. Uploads are not automatically retried.

## Commands

Run from the standalone Stalagmight checkout:

```sh
# Offline SDK contracts and all application regression tests.
TELEMETRY_ENDPOINT=http://localhost/dummy SPELEODB_API_TEST_ENABLED=false \
  cargo test --manifest-path src-tauri/Cargo.toml --workspace --features telemetry

# Live native-file round trips using BOTH email login and the provided token.
SPELEODB_API_TEST_ENABLED=true TELEMETRY_ENDPOINT=http://localhost/dummy \
  cargo test --manifest-path src-tauri/Cargo.toml -p stalagmight-speleodb \
  --features telemetry live_used_api_calls_with_email_and_token -- --nocapture

pnpm typecheck
pnpm exec vitest run
pnpm test:mock-contract
pnpm typecheck:playwright
```

When checking registry resolution from inside an enclosing checkout with a Cargo
path override, run Cargo from an external temporary directory and pass the
absolute Stalagmight manifest path. For a standalone reproduction, copy this
checkout outside that enclosing tree and run its locked build there. Do not add
Stalagmight to the enclosing repository's workspace, overrides or submodules.

## GitHub Actions

Offline workspace tests run on every applicable PR and push, without credential
secrets. Both workflows set `SPELEODB_API_TEST_ENABLED=false` and explicitly skip
`speleodb::client::tests::live_used_api_calls_with_email_and_token`:

```sh
SPELEODB_API_TEST_ENABLED=false TELEMETRY_ENDPOINT=http://localhost/dummy \
  cargo test --manifest-path src-tauri/Cargo.toml --workspace --features telemetry \
  -- --skip speleodb::client::tests::live_used_api_calls_with_email_and_token
```

In `ci.yml`, the live test runs in a dedicated `live` job on `push`
(`github.event_name == 'push'`), compiling the test binary without secrets first
and executing only the prebuilt binary with the SpeleoDB credentials. In
`release.yml`, the live test runs after the deterministic checks and
release-profile compile check when `github.event_name != 'pull_request'`, using
the same secret-free compile step:

| Event | Offline tests | Live tests |
|-------|---------------|------------|
| Fork, same-repository, or Dependabot PR | Required | Skipped |
| Master push | Required | Required |
| Release tag or manual rehearsal | Required | Required |

Only the live step receives `SPELEODB_INSTANCE_URL`, `SPELEODB_OAUTH_TOKEN`,
`SPELEODB_EMAIL`, and `SPELEODB_PASSWORD` from repository/organization secrets.
It sets `SPELEODB_API_TEST_ENABLED=true`, preserves telemetry and isolated config,
and runs exactly the test exercising both EMAIL and TOKEN authentication:

```sh
SPELEODB_API_TEST_ENABLED=true TELEMETRY_ENDPOINT=http://localhost/dummy \
  cargo test --manifest-path src-tauri/Cargo.toml -p stalagmight-speleodb --lib \
  --features telemetry speleodb::client::tests::live_used_api_calls_with_email_and_token \
  -- --exact --nocapture
```

Missing credentials visibly skip enabled verification; `--nocapture` exposes the
diagnostic. A skipped run is not live API validation. Live failures fail the job.
The manual runner benchmark stays offline. Each live run deletes its two synthetic projects.
Deterministic frontend regressions cover request supersession, warning cancellation,
and close-operation ownership using synthetic data and deferred promises.

## Coverage and cleanup

Only operations used by the application are exercised: token exchange, profile,
project list/detail/create/update, revisions, individual lock acquire/release,
and native upload/download at HEAD and at a revision. There are no collaborator,
team, release-all or archive endpoints in the suite. The SDK deletion endpoint is
used only by test cleanup.

Offline HTTP tests check request methods, paths, bearer headers, login payloads,
permission and mutex projection, nullable metadata patches, one multipart
`project.stalx` artifact (its content type sniffed from the bytes:
`application/json` for a version 2 file, `application/vnd.sqlite3` for a legacy
SQLite one), commit messages, upload SHA selection, status errors,
malformed successful responses, retry boundaries and bounded streamed downloads.
Core tests keep the existing local-edit fences, atomic cache replacement, the
download checks (a version 2 download decoded under the reader's caps, hostile
input refused, a newer version refused, a newer feature opened read-only, a
legacy revision migrated in memory), the push serialization (no `local`, no
redo, undo only in Full mode, cut at the watermark and to the 5 MiB limit),
revision fencing and lock-ownership races.
`edit_admission_tests` runs every mutation entry point from the same two starting
states, a finished lock check that found the lock gone and an interval that ran
out, against a loopback server that counts requests; the compiler holds a new
recorded edit to the check, and a source scan (`mutation_scan_tests`) holds every
other public method that changes the open project to it.
Credential-file tests cover malformed/unreadable input without resetting general
preferences, preservation during unrelated saves, rollback after a failed settings
write, owner-only permissions and token-safe diagnostics. Native installation tests
refuse a failed link write before replacing the cache.

### Lock claims of other accounts

`speleodb_foreign_claim_tests` (core) replays the protocol fuzzer's foreign-claim
trace (F4) against a loopback SpeleoDB that keeps the project's mutex and tells two
synthetic accounts apart by their tokens. The owner signs in, opens and locks a
project; the owner's other session hands the lock back; the collaborator signs in
without signing out, so the owner's claim stays; the collaborator locks the project
and then releases it. Every release must reach the server and free the lock: the
update restart, a close (reported as released, not "not held"), a project switch, a
delete (with no warning), Start Editing's unwind after a session boundary and the
stranded-claim cleanup (which must not lose its claim either). A unit case pins the
rule itself: only a claim of the account the release is for, under any email case,
stands a release down, whoever is signed in.

```sh
TELEMETRY_ENDPOINT=http://localhost/dummy cargo test --manifest-path src-tauri/Cargo.toml \
  -p stalagmight-core --lib speleodb_foreign_claim_tests
```

### A change of account (#840 S6)

`speleodb_account_switch_tests` signs two accounts in to one loopback server that knows
them by token and can hold one account's reply until the other has signed in. It pins
that a late 401 (and a 403 the whoami calls a dead token) for the first account leaves
the second one's session and saved token alone, that a 401 for the live token still
ends its session, and that the collaborator cache is dropped by another account, a
sign-out or a re-read settings file but kept by the same account. The frontend half is
`speleoStore.accountChange.test.ts` (what each kind of sign-in clears and keeps, late
status / listing / release replies) and `e2e-playwright/speleodb-account-change.spec.ts`
(Disconnect then Connect, and a sign-in over a live edit session, with the new
account's replies held back).

By hand: connect as A, open a project A may edit, disconnect, stop the network, connect
as B (or hold B's replies in a proxy). The SpeleoDB tab must not offer "Resume editing"
and Home must not list A's projects.

### Version 2 uploads and the server prerequisite

The app uploads the project file in format version 2 (canonical JSON,
[file-format.md](file-format.md)), written in the push mode: no `local`, no
redo, undo only in Full mode. A SpeleoDB server whose upload processor and
Python reader take only SQLite refuses it; that is the rollout prerequisite
outside this repository ([plan 12.1](plans/2026-11-20_station-graph-model.md#121-rollout-prerequisites-outside-this-repository-called-out-in-the-pr):
the server accepts version 2, its reader reads it, and ideally a
minimum-client gate for projects whose HEAD is version 2). Until then a push
fails with one dedicated error: the project stays dirty, BASE is unchanged and
the editing lock is held, as after any failed push.

SpeleoDB's upload view answers a refused file with a 400 whose `error` is
"An error occurred processing the file: [...]" around the file processor's
reason. A server without version 2 refuses the JSON part's type ("Invalid
file type received: `application/json`, expected one of:
['application/octet-stream', 'application/vnd.sqlite3']") or, for a body
sent as another type, its content ("Invalid STALAGMIGHT file: expected a
valid SQLite database."); a server that reads version 2 refuses a file it
finds invalid with its own reason ("Invalid STALAGMIGHT version 2 file:
..."). A status alone cannot tell the two apart, so the push reads the
status and that reason (`contract::upload_refusal`, review finding O3): a
400, 406 or 422 to a version 2 body whose reason names the file type, the
media type or SQLite, any 415, or a 5xx other than 503 and 504 whose reason
names them and after which the history (read right after it) shows nothing
landed, is `UploadFormatRefused`. Every push surface shows its one line,
"This SpeleoDB server does not accept projects saved by this version yet".
A refusal with any other reason shows the server's reason, framed like any
failed upload; a 5xx with another reason, a 5xx after a commit landed, a 503
and a 504 stay the ambiguous "could not be confirmed". An instance running
with Django's DEBUG on answers refusals with a 500 debug page, which names
no reason the client can read, so a manual test there sees "could not be
confirmed". Publish to a server without version 2 creates the project,
reports `upload_format_refused` (the server project is empty, the local copy
unchanged) and never creates a second one.
`core/state/speleodb_push_v2_tests.rs` pins this against a loopback server
that answers with SpeleoDB's bodies
(`a_confirmed_push_uploads_v2_json_and_is_durable_at_once`,
`every_refusal_of_the_content_is_the_one_format_error_on_every_push`,
`a_server_error_that_landed_nothing_is_the_same_refusal`,
`a_server_error_after_a_landing_or_a_busy_server_stays_unconfirmed`,
`a_refusal_with_the_servers_own_reason_shows_that_reason`,
`a_server_that_refuses_v2_uploads_leaves_the_project_dirty_and_locked`,
`publish_to_a_server_that_refuses_the_format_says_so_and_never_creates_twice`,
`clear_on_push_cuts_the_pushed_history_and_the_chain_on_disk`). A manual test
of the app against a server without version 2 support should expect that
refusal on every upload of an edited project; a legacy SQLite revision on the
server still downloads, and is migrated in memory.

### Lost replies and the offline open (F1)

A request whose reply is lost is classified from the typed error, never its text
(`client::transport_cause`, one classifier for the SDK's send and its body reads;
see [SpeleoDB.md](SpeleoDB.md)): `Refused` (no connection), `Dropped` (connected,
then closed or reset before the whole reply), `Timeout`, `Dns`, `Tls`, `Unknown`. An
open falls back to the cached copy on the first four (`got_no_reply`). Two offline
suites pin it, each against a loopback listener that loses its replies on purpose:

- `speleodb::client::tests::transport_causes` (the speleodb crate) drives the real
  SDK client: a connection closed before the reply, a reset before it, a reply head
  or body cut short, a reset in the body (each on the project, history and both
  download reads, which are tried three times), a port nothing listens on, an
  `https://` name under `.invalid` (one DNS lookup, never a server), a reply that is
  not HTTP (stays `Unknown`), a 403 whose body is cut short (`Dropped` on a JSON
  read, a reply on the download), and five writes (acquire, release, create, patch,
  upload) whose reply is lost: `Dropped`, sent once. The listener keeps accepting
  after the connections it expects, so a second send is counted
  (`a_write_sent_twice_is_counted_twice`). The TLS close (an early end of file from
  rustls) and an unreachable error on an established connection are pinned on
  hand-built error trees (`cause_of_tree`); no test here serves TLS.
- `core/state/speleodb_offline_open_tests.rs` runs the whole open path: a clean
  cached copy opens offline for each way of losing every GET under
  `/api/v2/projects/` (the fuzzer's seed 900366), untouched and without an owner
  record written; this account's un-uploaded work opens offline still marked as
  not uploaded, another account's read-only; a reply that is not HTTP, and a
  discard, never fall back; and a push whose upload reply is lost stays
  unconfirmed, dirty at BASE and locked, sent once; a Start Editing whose acquire
  landed while every read around it was lost leaves an unbound claim, which the
  close hands back once SpeleoDB answers; and an open whose history read answered
  but whose download was cut says whether SpeleoDB has a newer revision
  (`newer_on_server`). The acquire side is
  `speleodb_acquire_tests.rs` (`an_acquire_whose_reply_was_lost_is_adopted_when_the_lock_is_ours`).

To reproduce by hand, sign a development build in to the development instance
through a local forwarding proxy you control, open a project once so it is cached,
then make the proxy accept every connection and close it without forwarding: the
next open of that project shows "SpeleoDB is unreachable. Opened the last downloaded
copy; it may be out of date." and the copy opens read-only. Never do this against a
shared or real SpeleoDB server.

### One server, several spellings

Which addresses name one server is a rule of its own ([SpeleoDB.md](SpeleoDB.md),
Server identity). `speleodb/auth.rs` and `src/utils/__tests__/speleoEndpoint.test.ts`
run the same table of spellings; change both together.
`speleodb_offline_open_tests.rs` opens a copy linked under each spelling offline, and
refuses the copy of another scheme, host, port or path.
`speleodb_server_identity_tests.rs` covers the release consent, the BASE digest and
the source check that no comparison uses the text.

By hand, on the proxy above: sign in to `http://localhost:<port>/`, open a project,
disconnect, sign in to `http://localhost:<port>` (no slash), then lose the replies.
Opening the project opens the downloaded copy.

### Un-uploaded work is decided by content

An edit marks the copy un-uploaded at once; the edit itself reaches the file
with the next save. The mark over a copy that still holds exactly its BASE
revision's survey (the edit was lost: a crash, or Don't save) is stale, and
every reader treats it so
([saving.md](saving.md#the-un-uploaded-mark-and-the-base-survey-digest)).
`core/state/speleodb_base_survey_tests.rs` drives the real pull, open, edit,
save and push against a loopback server, with the protocol fuzzer's trace
(seed 900426) as its first test:
`an_edit_lost_in_a_crash_leaves_no_un_uploaded_work_behind`,
`a_crash_after_an_edit_reopens_clean`, `a_saved_edit_keeps_its_mark`,
`an_edit_taken_back_and_saved_counts_as_clean` (by hand and by Undo),
`after_a_confirmed_upload_a_lost_edit_leaves_no_un_uploaded_work`,
`an_edit_taken_back_during_an_upload_stays_un_uploaded` (the push fence) and
`a_copy_without_a_digest_keeps_its_mark` (a 0.6.0 copy and a version 2 copy
without the digest), and `the_digest_goes_with_its_base`. The digest itself
is pinned in
`persistence/stalx_v2/format_v2_digest_tests.rs`.

A manual check against the test server, with a synthetic project: open it from
the SpeleoDB browser, edit, and close with Don't save; open it again: it opens
without the "local edits that were never pushed" prompt, and Close asks
nothing. Edit and save, then Undo and save: the un-uploaded indicator goes
away and Close asks nothing. Edit, save and close: the next open still offers
the local copy.

### Two sessions of one account (R3)

SpeleoDB's lock belongs to the account, so the same account signed in twice (two
computers, two windows) holds it twice, and its revisions carry the same author
email. The verified API offers no conditional upload: the upload view takes no
parent or base, and the revisions list (`GET projects/{id}/revisions/`, each
commit with its `id`, `parent_ids`, `author_email` and stored `message`) is the
only way to see what HEAD is and what a landed revision sits on. The 200 upload
envelope names the new revision (`hexsha`) but not its parent.

So the client checks before every upload that HEAD is still the copy's BASE, and
the only thing it lets stand between them is this session's own upload whose
answer was lost (#193), recognised by `sync::OwnUploads` (the revisions its
uploads were answered with; the one unanswered upload's BASE and description, as
the server stores it), never by the email. After a 200 it reads the history once
more and `sync::replaced_by_upload` names what landed between the upload's BASE
and the new revision's parent: the race between the check and the upload, which
only a server-side conditional upload could close.

`core/state/speleodb_same_account_tests.rs` pins it against a loopback server that
keeps a real history (every accepted upload lands as a new revision on the tip,
authored by the account, with its description) and two `AppState`s of one account,
each on its own thread, cache root and config:
`a_second_session_of_the_same_account_is_refused_and_uploads_nothing` (Save
Changes and Done: `divergence_needed`, one upload on the server, B still dirty and
locked at BASE), `an_unanswered_upload_is_no_licence_to_adopt_another_sessions_revision`,
`our_own_unanswered_upload_is_adopted_on_the_retry`,
`a_push_whose_base_is_still_head_uploads`,
`a_revision_landed_between_the_check_and_the_upload_is_named_with_the_push`,
`done_names_the_replaced_revision_too` and
`the_status_shows_the_conflict_that_save_changes_will_report`. The pure rules are
unit-tested in `speleodb/sync.rs` (`ancestry_*`, `plan_push_*`, `status_verdict_*`,
`replaced_by_upload_*`), the frontend routing in vitest (`useSpeleoActions`,
`speleoStore`, `SpeleoBanner`, the exit and sign-out dialogs) and
`e2e-playwright/speleodb-same-account.spec.ts`. To try it by hand, sign in with one
test account in two app instances (two machines, or two config and cache roots),
open the same project in both, upload from one, then upload from the other: the
second shows the conflict prompt and SpeleoDB's history gains nothing.

An upload that never reached the server must leave nothing behind (#840 S8). The
same suite stops the loopback server between the push's last read and its upload, so
the upload's connection is refused, then brings it back on the same port:
`an_upload_that_was_never_sent_is_no_licence_to_adopt_an_identical_looking_revision`
(the other session pushes with the same description meanwhile: the status and the
retry report the conflict),
`a_retry_after_an_upload_that_was_never_sent_just_uploads`,
`an_upload_that_was_never_sent_keeps_an_earlier_one_that_may_have_landed`,
`attempts_that_sent_nothing_never_push_out_one_that_may_have_landed` and
`only_an_upload_proven_to_have_landed_nothing_is_taken_back` (every outcome). The
proof itself is pinned through the real client in
`speleodb/client/tests/transport_causes.rs`: a refused connection, an unresolved name,
a failed TLS handshake and a timeout while connecting sent nothing; a lost reply and a
timeout waiting for one may have. By hand: with two sessions as above, put a
forwarding proxy you control in front of one of them, make it close its listener
before answering the project read that follows the revisions read of a Save Changes,
and that upload is refused. Upload from the other session with the same description,
bring the proxy back and retry: the conflict prompt opens.

### Where the sync fixes meet

The F1, F2, F4 and R3 fixes above each have their suite;
`core/state/speleodb_fix_interactions_tests.rs` pins the paths where two of them
decide the same outcome
([the plan](plans/2026-11-21_speleodb-sync-fixes.md#how-the-fixes-meet)),
against one loopback server that keeps a real history and lock holder and can
lose its replies: an offline open of a copy whose mark is stale opens it clean,
a saved edit still marked (`an_offline_open_decides_un_uploaded_work_by_content`);
an edit taken back after an upload whose answer was lost is still uploaded, on
top of our own revision, because every upload drops the BASE digest
(`an_edit_taken_back_after_an_unconfirmed_upload_is_still_uploaded`), while one
that certainly landed nothing puts the digest back
(`an_edit_taken_back_after_an_upload_that_landed_nothing_is_clean`); a stale
mark is no conflict when another session of the account pushed
(`a_stale_mark_is_no_conflict_when_another_session_of_the_account_pushed`); an
exit upload refused for another session's revision keeps the lock through the
quit's release and the sign-out, and one that replaced a revision hands the lock
back once (`an_exit_upload_refused_for_another_sessions_revision_keeps_the_lock`,
`an_exit_upload_that_replaced_a_revision_hands_the_lock_back_once`). Run them
with
`cargo test --manifest-path src-tauri/Cargo.toml -p stalagmight-core --lib speleodb_fix_interactions`.

### The live test

The live test generates synthetic project files in temporary directories (the
SDK treats the bytes as opaque; they are written in the legacy SQLite format,
which every server accepts). For
each authentication path it creates a unique private `STALAGMIGHT` project, verifies
metadata and locking, uploads two native revisions, checks the unchanged-file
response, and compares downloaded bytes at HEAD and at the first revision. It
attempts lock release and deletion of only IDs returned by this run, after success,
returned failure or an assertion panic. Both cleanup operations are attempted even
if release fails; cleanup failures fail the test and are reported separately from
the original failure. It never sweeps by name/prefix. If creation completes remotely
but its response is lost, the project ID is unknown and cannot safely be deleted
automatically. All test content is synthetic; no private cave fixtures are used.

UI regression coverage must include:

- Opening a SpeleoDB project automatically attempts to acquire its editing lock.
  Read-only permissions, another editor's lock, and connection failures remain
  distinct. A failed acquisition leaves the project open read-only and explains
  why; a competing editor is identified by their email address.
- A project with unsaved local changes and no editing lock offers Save on this
  computer, Discard changes or Cancel before switching, closing or quitting.
  Cancelling performs no download, release or replacement.
- Closing, switching or quitting while holding the editing lock over work SpeleoDB
  has not seen (unsaved, or saved but not uploaded) raises the exit prompt:
  Upload, Keep the lock, Discard (confirmed) or Cancel. A clean project releases
  its lock silently. Signing out offers Upload and disconnect, Keep on this
  computer (the copy is kept, the lock handed back) or Discard (confirmed) for the
  open project's work; other copies with changes are always kept on this computer.
- Signing out or switching accounts sends no release, upload or discard before its
  last cancellable question is answered: cancel the unsaved-changes or unsent-input
  question after answering the sign-out dialog and check on the server that every
  lock is still held (`accountChange.test.tsx`, and "Cancel in the last question" in
  `speleodb-exit-prompt.spec.ts`). A wrong password on a switch releases nothing.
- Quitting while an upload, acquire, download or exit-prompt action is in flight
  waits for it with a toast and a waiting prompt (Keep Stalagmight open / Quit
  now behind a warning), then quits.
- Deferred open/create setup, remote downloads, and reconciliation cannot replay
  older selections over newer mutations. Cancelling a newer preflight warning does
  not strand an older already-dispatched load; it reconciles and settles loading.
  Stale successes and failures leave the newer loading state, link, dialog and
  telemetry intact. Backend session fences prevent late downloads from closing
  a newer same-cache open.
- Routine session refreshes do not abort close operations. Login/logout, project
  replacement, and dialog replacement invalidate close and older-version confirmation
  continuations before further side effects. Cancelled or superseded remote opens
  restore the owning prompt's controls without resetting replacement prompts.
- Manual SpeleoDB Save opens the upload dialog (requiring a commit message) when
  editing with write access while signed in; when upload is unavailable, it saves
  locally first (opening the upload dialog to acquire and upload if the lock can
  be taken, or warning that edits stayed on this computer). Creating a project
  uses `Project Creation` automatically and accepts an empty project description.
  Autosave remains local; failures keep the message and local edits available for
  retry.
- For switching projects, closing a project, or quitting: a clean session
  releases the editing lock automatically (a release that fails or is uncertain
  asks "Couldn't hand back the lock": Retry / Close and keep the lock / Cancel);
  when the lock is held over un-uploaded work (unsaved edits or saved
  un-uploaded edits), the in-app exit prompt offers Upload, Keep the lock,
  Discard, or Cancel (the backend never releases over un-uploaded work without
  confirmed discard); without the lock, unsaved edits get the unsaved-changes
  dialog (Save on this computer / Discard / Cancel). Switch to Read Only Mode
  refuses pending local or un-uploaded edits with Save Changes guidance rather
  than releasing the lock; Resume editing retries editing when it becomes
  available. A different holder is never
  released. Local release/acquire/refresh operations are serialized.
- Read-only users cannot acquire or upload; another user's mutex does not become
  a lock owned by this process. Offline/failed metadata checks never grant editing.

Use selected Playwright cases for the affected workflows, including
`window-close-protection.spec.ts` and `speleodb-managed-file.spec.ts`. The tests
mock IPC and therefore complement, rather than replace, the Rust HTTP contracts
and live round trips.

## Workspace acceptance

Use synthetic controlled projects. Check Sections-first default, logo + text at
narrow widths and UI zoom, Survey/Plan/Export navigation, keyboard tab arrows,
focus retention, pin/hover/collapse, resizing, and fullscreen table state. Check
metadata and connection drafts across tab/section/dock hiding, including invalid
drafts on switch, close, sign-out and Quit. Exercise upload, cancel, retry, missing
lock, contention naming the editor, sign-in recovery, conflicts, uncertainty and
release failure. Verify ordinary upload retains the lock, Save and Close waits for
confirmed upload/release, and autosave retry remains local-only. Inspect light and
dark themes. Record real-app and live-server results separately from mocked browser
checks in [the workspace acceptance record](plans/2026-11-08_speleodb-workspace.md).

For the reduced workspace, verify Save Changes, Reload Project, Close Project and History,
and absence of a Projects tab and metadata, rendering, undo-policy, account and admin forms. Sign-in
must open application Settings and preserve the originating description and
Save-and-Close intent without automatically uploading on return. Local settings
remains available and direct IPC cannot rename a linked project.

Acquisition tests must observe a live revisions request after acquire and no download
for equal revisions. Cover stale listing hints, verified descendants, ambiguous
history, failed downloads and status refresh never opening editing. Reload tests
must cover cancellation, acknowledged discard, historical checkouts, mode preservation
and safe failure. Direct read-only/reload calls and concurrent project/account/edit
changes must reject stale consent. Use only synthetic data. For focused verification,
run newly created or modified cases with explicit file and test-name filters, plus
static gates. Run the full suites when requested; selected acceptance does not imply
full-suite acceptance.

### Focused workspace verification (2026-11-09)

Selected new or modified cases passed: 23 Rust backend tests, 24 Vitest cases and
6 headless Chromium cases. The browser coverage includes the reduced workspace,
Close Project cancellation and return to the listing, lock release/resume, Save,
and Settings authentication preserving the description and close intent without
uploading. Backend coverage includes live revision verification, safe replacement,
pending-work guards and edits arriving during a reload's network request.

Main, agent and Playwright typechecks, all nine non-test lint gates, root and
workspace-member formatting checks, and workspace Clippy with telemetry and all
targets passed. Node 24 and the pinned pnpm were used. Existing repository/toolchain
warnings remain; no full-suite or live-server acceptance is claimed. One overly
broad Vitest rerun filter also matched one unchanged reload case, which passed;
subsequent filters were narrowed. No external fixtures were used or committed.

### Local conversion and transfer progress verification (2026-11-09)

Selected new or modified cases passed: 25 Vitest cases, 7 headless Chromium cases,
and one Rust integration test using a synthetic HTTP server and native SQLite
files. Coverage includes local conversion, fresh server reopening, partial failures,
Settings draft recovery, centered layouts at 1280px and 540px, and app-blocking
progress for publishing and uploads from menu Save, Ctrl+S and Cmd+S. Fake-clock
cases verify the exact 120-second expiration, preserved descriptions, and prevention
of duplicate submission. Layout and progress screenshots were inspected.

Main, agent and Playwright typechecks, all nine non-test lint gates, root and
workspace-member formatting, and workspace Clippy with telemetry and all targets
passed. Existing repository/toolchain warnings remain. No unchanged test cases,
external fixtures or live-server tests were run for this change; these selected
results do not claim full-suite acceptance.

### Full automated verification (2026-11-09)

At the user's request, verification was broadened to the full automated suites:

- Vitest: 408 files, 5,698 tests passed, including the IPC mock contract. Seven stale
  expectations from the first run were corrected before the clean full rerun.
- Rust workspace with telemetry: 3,590 tests passed, 41 ignored, including doc tests.
  Corrected retired telemetry entries, source inventories and old acquisition/load
  assertions; made accepted synthetic HTTP sockets explicitly blocking on macOS.
- Vendored Compass: 119 unit tests and 3 doc tests passed.
- Headless Chromium: all 1,135 cases executed, initially 1,127 passed and 8 failed.
  Updated dialog-scoped focus, retained-but-hidden workspace and two-row toolbar
  assertions, and disabled fling inertia in the painted pan-position test. All
  eight failed cases passed on targeted reruns. The three gas-planning cases
  passed unchanged after navigation interruptions in the initial run. A second
  full browser run was not performed.
- All three typechecks, all nine lint gates, all standalone JavaScript script-test
  files, root and workspace-member Rust formatting checks, and workspace Clippy
  with telemetry and all targets passed. The Playwright typecheck and parallel
  lint were repeated after the browser-test corrections.

Clippy retains existing repository warnings. Ignored and environment-gated checks
are not equivalent to executed coverage; native desktop UAT and live-server
acceptance were not separately verified. No external fixtures were added or
committed. Logs and browser failure artifacts are under `/tmp/stalagmight-*`.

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

The verification notes below record PR #668 as reviewed on its own branch. On
the reconciliation with the review-fixes branch its close-release retry context,
pending-close state and close serialisation were dropped in favour of the
holder-checked release model (docs/SpeleoDB.md), and the `insecure_http` field
stayed in the configuration; its close scenarios were ported onto that model.

### Connection workflow verification (2026-11-09)

Full Vitest: 408 files and 5,701 tests passed; an additional immediate-disconnect
regression test passed separately. Full Rust workspace with telemetry: 3,581
passed and 41 ignored, including documentation tests. The narrower transport
policy replaces the former address-classification and override tests. Seven
selected headless Chromium cases passed for the two-action discard prompt and
SpeleoDB Close saving the endpoint without connecting. All three typechecks,
nine non-test lint gates, root/member formatting checks and workspace Clippy
with telemetry and all targets passed. Existing repository warnings remain.
No full browser-suite or native desktop acceptance is claimed for this change.

### Focused adversarial review (2026-11-09)

Reviewed all five commits above master for connection settings and automatic
transport policy. Corrected ownership checks around preference persistence and
Connect, category navigation during authentication, late save success/error
handling, newer endpoint edits, and rebasing account-owned fields after logout.
Nine focused component regression cases passed across the connection panel and
Settings dialog. No full test suite or browser suite was rerun for this review.

All three typechecks, nine non-test lint gates, root/member Rust formatting and
workspace Clippy with telemetry and all targets passed. Existing Clippy warnings
remain.

### Hamburger Close Project release verification (2026-11-09)

Three selected headless Chromium cases exercise Hamburger Menu -> Close Project:
clean close, unsaved-work cancellation/discard, and visible release failure with
retry. They verify `close_project` is invoked with `releaseLock: true`. Four
focused Rust cases exercise the shared close backend using synthetic HTTP: confirmed
release, rejected release/retry, a 200 response still reporting the owned mutex,
foreign ownership, closed editing gates, missing credentials, local close and
unchanged detached/bounded cleanup. Project and command guards
remain held through release; saved file bytes remain unchanged. One focused Vitest
case verifies IPC rejection preserves project/export state and resets the close guard.
Close failures must not navigate to the project listing or silently drop the session.

One mistakenly broad Rust filter also ran 102 SpeleoDB module cases, all passing.
The final confirmation used explicit `confirmed_close_` and
`lifecycle_release_preserves_saved_unpublished_files` filters. No full suite ran.

### Twelve-commit adversarial review (2026-11-09)

Reviewed the twelve commits above master. Uncertain close-release responses now
pause editing and retain a project/account/session-bound retry context, including
inherited locks without acquisition provenance. Resume verifies ownership before
editing reopens; unreadable retry state refuses teardown. Failed recent-reference
persistence leaves both in-memory lists unchanged so manual retry persists the
removal without touching the original project file.

Five focused Rust cases and three focused Vitest cases passed. They cover lost
release responses, foreign successors, inherited ownership, retry-context identity
and poisoned session guards, verified resume, failed recent-save/retry, immediate
frontend read-only state, and stale account replies. No full suites were rerun.
All three typechecks, nine non-test lint gates, root/member formatting and workspace
Clippy with telemetry and all targets passed; existing repository warnings remain.
`prek run -a` was attempted and exited 2 because neither this repository nor its
parents contains a prek/pre-commit configuration. Existing validation commands
were executed directly.
