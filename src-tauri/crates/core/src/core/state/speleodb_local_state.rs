//! Reading what this machine holds LOCALLY for a set of SpeleoDB projects.
//!
//! The server-side scans (the held-lock scan behind the resume prompt, the
//! GlobalView remote project list) know only what SpeleoDB knows: who holds which
//! lock. They cannot answer the question the user actually has - "do I have a copy
//! of that project here, and does it have work I never pushed?" - because that
//! answer lives in the local pull cache. This module supplies that half of the
//! join, so the frontend can offer "push and release" instead of a bare "release".
//!
//! It also holds [`probe_link`], the ONE reader of a file's SpeleoDB link that
//! every link reader shares (plan 6.1): this listing, the replace guard, the
//! foreign-copy probe, logout's forget-recents, the access probe and the
//! fast-forward arm.
//!
//! Two rules shape the whole module:
//!
//! 1. **Cheap and read-only.** A version 2 `.stalx` is read through its header
//!    (`stalx_v2::probe_path`: the members before the survey body, from the first
//!    bytes); a legacy SQLite one through its `speleo_link` row
//!    (`persistence::legacy_link`: read-only, no integrity check, no migration).
//!    Never a full open: this runs over every cached project to paint a list, and
//!    it must not migrate, write to, or decode files the user did not ask to open.
//! 2. **One bad file never blanks the list.** A missing, unreadable, corrupt or
//!    link-less file degrades to a "nothing to act on" row and the walk continues.
//!    An unreadable one is degraded WITH `state_unknown` set, so the frontend can
//!    tell "there is no local copy" from "there is one and I could not read it" -
//!    the guard below fails closed on that same input, and the two must not
//!    silently disagree.
//!
//! The OPEN project is answered from its in-memory link (`FileState`, the
//! authority: every link change is made durable from it) instead of its file on
//! disk - see [`AppState::speleodb_local_project_states`].

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use super::open_file::FileState;
use super::speleodb_cache::LocalEditsPolicy;
use super::AppState;
use crate::models::SpeleoLink;
use crate::persistence::legacy_link::{self, ReadOptions};
use crate::persistence::stalx_v2::{Extras, Format};
use crate::speleodb::auth::same_server;
use crate::speleodb::models::SpeleoLocalProjectState;
use crate::speleodb::SpeleoDbError;

/// What one file on disk says about its SpeleoDB link (see [`probe_link`]).
#[derive(Debug)]
pub(super) enum FileLink {
    /// The file was read. `None`: it is not a managed project (no `speleodb`
    /// member, no `speleo_link` row, or an empty file).
    Read(Option<SpeleoLink>),
    /// Nothing is at the path.
    Missing,
    /// The file is there but its link could not be read: nothing is known about
    /// it, in particular NOT that it is free of un-uploaded edits. The text is
    /// for the log only (it can quote the file).
    Unreadable(String),
}

/// How [`probe_link`] treats a legacy SQLite file. A version 2 file is written
/// whole by an atomic rename and has no journal, so these only matter for the
/// SQLite copies older builds left on disk.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum LegacyRead {
    /// Read-only; a hot journal makes the read fail (`SQLITE_READONLY_ROLLBACK`).
    ReadOnly,
    /// A hot rollback journal beside the file makes it [`FileLink::Unreadable`]
    /// by rule, before any connection: its committed state is the file PLUS that
    /// journal, which is what a replace would otherwise throw away (see
    /// `speleodb_sidecars`).
    HotJournalUnreadable,
    /// Allow a hot rollback journal to be recovered on the private copy.
    Recover,
}

/// The SpeleoDB link of the `.stalx` at `path`, settling a stale unpushed mark
/// against its BASE digest when present.
pub(super) fn probe_link(path: &Path, legacy: LegacyRead) -> FileLink {
    probe_link_with(path, legacy, true)
}

/// Prefix-only SpeleoDB link probe for callers that only need link identity
/// (e.g. foreign-copy checks) and do not need full-body mark settlement.
pub(super) fn probe_link_header_only(path: &Path, legacy: LegacyRead) -> FileLink {
    probe_link_with(path, legacy, false)
}

fn probe_link_with(path: &Path, legacy: LegacyRead, settle: bool) -> FileLink {
    let probed = if settle {
        super::speleodb_base_survey::probe_settled(path)
    } else {
        crate::persistence::stalx_v2::probe_path(path)
    };
    let header = match probed {
        Ok(header) => header,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return FileLink::Missing,
        Err(e) => return FileLink::Unreadable(e.to_string()),
    };
    match header.format {
        Format::V2 if header.complete => {
            let mut extras = Extras {
                speleodb: header.speleodb,
                ..Extras::default()
            };
            if let Some(local) = header.local {
                extras.local = local;
            }
            FileLink::Read(
                FileState {
                    extras,
                    ..FileState::default()
                }
                .speleo_link(),
            )
        }
        Format::V2 => FileLink::Unreadable("the file's header could not be read".to_owned()),
        Format::Legacy => legacy_link_at(path, legacy),
        // An empty file holds nothing to lose (0.6.0 read one as an empty,
        // unlinked database); anything else is not a project we can read.
        Format::Unknown => match std::fs::metadata(path) {
            Ok(meta) if meta.len() == 0 => FileLink::Read(None),
            Ok(_) => FileLink::Unreadable("not a Stalagmight project".to_owned()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => FileLink::Missing,
            Err(e) => FileLink::Unreadable(e.to_string()),
        },
    }
}

/// [`probe_link`] for a legacy SQLite file.
fn legacy_link_at(path: &Path, legacy: LegacyRead) -> FileLink {
    if legacy == LegacyRead::HotJournalUnreadable && super::speleodb_sidecars::has_hot_journal(path)
    {
        return FileLink::Unreadable("a hot rollback journal is beside it".to_owned());
    }
    let read = legacy_link::read_link(
        path,
        &ReadOptions {
            recover: legacy == LegacyRead::Recover,
            ..ReadOptions::default()
        },
    )
    .map_err(|e| format!("{e:#}"));
    match read {
        Ok(link) => FileLink::Read(link),
        // `try_exists` rather than `exists`: an Err there (a permission denial on
        // a parent component) is itself "cannot tell", never "absent".
        Err(_) if !path.try_exists().unwrap_or(true) => FileLink::Missing,
        Err(e) => FileLink::Unreadable(e),
    }
}

/// The file inside each per-project cache directory.
pub(super) const CACHE_STALX: &str = "project.stalx";

/// `<cache>/speleodb/` - the root of the per-project pull cache, or `None` before
/// the app dirs are resolved (unit tests, pre-`setup`).
pub(super) fn cache_root() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(root) = TEST_CACHE_ROOT.with(|root| root.borrow().clone()) {
        return Some(root);
    }
    crate::app_dirs::cache_dir().map(|c| c.join("speleodb"))
}

#[cfg(test)]
thread_local! {
    /// [`cache_root`]'s answer on this thread while a [`TestCacheRoot`] lives.
    static TEST_CACHE_ROOT: std::cell::RefCell<Option<PathBuf>> =
        const { std::cell::RefCell::new(None) };
}

/// Test-only: [`cache_root`] answers a temporary directory on this thread while
/// this lives. Per thread, unlike `app_dirs::init_for_test` (a process-global
/// latch), so it reaches no other test.
#[cfg(test)]
#[must_use = "the override ends when this is dropped"]
pub(super) struct TestCacheRoot;

#[cfg(test)]
impl TestCacheRoot {
    pub(super) fn set(root: &Path) -> Self {
        TEST_CACHE_ROOT.with(|slot| *slot.borrow_mut() = Some(root.to_path_buf()));
        Self
    }
}

#[cfg(test)]
impl Drop for TestCacheRoot {
    fn drop(&mut self) {
        TEST_CACHE_ROOT.with(|slot| *slot.borrow_mut() = None);
    }
}

/// `<root>/<project_id>/project.stalx` - the cached copy's path under a given
/// cache root. Split from [`cache_root`] so the walk below (and its tests) can run
/// against any root.
pub(super) fn cache_path_in(root: &Path, project_id: &str) -> PathBuf {
    root.join(project_id).join(CACHE_STALX)
}

/// [`cache_path_in`] for an id that has not been validated yet: refused with
/// [`SpeleoDbError::InvalidProjectId`] unless it is a plain project UUID, so the
/// path cannot leave `root` whatever the id says (`..`, an absolute path, a
/// separator). The id often comes from the open file's own `speleo_link` row,
/// which a crafted `.stalx` controls; the cache path is where a pull, a revision
/// restore and the push snapshot write, so it is validated where it is built
/// rather than trusted to every caller.
pub(super) fn validated_cache_path_in(
    root: &Path,
    project_id: &str,
) -> Result<PathBuf, SpeleoDbError> {
    super::speleodb::validate_project_id(project_id)?;
    Ok(cache_path_in(root, project_id))
}

/// Whether `path` IS the cache copy for `project_id` under `root` - the canonical
/// home of a managed project. `same_file` so an alias spelling (a symlink, a `..`
/// segment, a Windows case variant) of the cache path still answers yes; when
/// either side does not exist it falls back to a literal compare, which is correct
/// because a file that is not there cannot be the file `path` names.
///
/// This is THE definition of canonical identity - every "is this file the managed
/// copy" decision must go through it so they cannot drift.
///
/// Identity, note, not writability: a symlink to the cache copy IS the cache copy
/// to read, yet writing through that name would rename a fresh file over the link
/// entry rather than over the cache copy. The one caller that goes on to write -
/// the load, via `speleodb_foreign::foreign_link_in` - swaps such a spelling for
/// [`cache_path_in`] before it opens anything.
pub(super) fn is_the_cached_copy(root: &Path, project_id: &str, path: &Path) -> bool {
    super::project_io::same_file(path, &cache_path_in(root, project_id))
}

/// What a read of one cached `.stalx` established.
///
/// The two consumers need OPPOSITE defaults when the read fails, which is why the
/// unknown case is a variant rather than a `default()`:
///
/// - the LISTING paints a row per project, so one bad file must cost only its own
///   row - it degrades to a "nothing to act on" row flagged `state_unknown`.
/// - the GUARD decides whether to overwrite the file, so the same absence of
///   information has to make it REFUSE. Reporting an unreadable file as clean let
///   the server copy be pulled over work that a read-write open would have
///   recovered: a hot journal after a kill or power loss cannot be rolled back by
///   a read-only connection (`SQLITE_READONLY_ROLLBACK`), and a transient
///   `SQLITE_BUSY` needs only another writer to be mid-commit.
enum LocalRead {
    /// The file was read. Includes "not a managed project" (no link row) and "not
    /// there at all", both of which genuinely have nothing to push.
    Known(SpeleoLocalProjectState),
    /// The file EXISTS but could not be read, so nothing is known about it - in
    /// particular NOT that it is free of un-pushed edits.
    Unreadable,
}

/// Read one cached `.stalx`'s SpeleoDB link state, read-only and best-effort.
///
/// A missing file is `Known` (there is nothing on disk to lose); an unlinked one is
/// `Known` too (a `.stalx` in the cache that is not a managed project has nothing
/// to push). Only a file that is present and unreadable is `Unreadable`.
///
/// A legacy copy with a HOT rollback journal beside it is `Unreadable` by rule,
/// before any connection is tried: its committed state is the file PLUS that
/// journal, and the journal is what a replace would otherwise throw away (see
/// `speleodb_sidecars`). A read-only open trips over the same journal, but the
/// guard's answer must not hang on that.
fn read_local_state_at(path: &Path) -> LocalRead {
    local_read_of(read_cached_link(path))
}

fn local_read_of(link: CachedLink) -> LocalRead {
    match link {
        CachedLink::Linked(link) => LocalRead::Known(SpeleoLocalProjectState {
            has_local_copy: true,
            has_unpushed_edits: link.has_unpushed_edits,
            last_edit_at: link.last_edit_at,
            is_open: false,
            state_unknown: false,
            lock_claimed_here: false,
            edits_on_other_server: false,
        }),
        CachedLink::Absent | CachedLink::Unlinked => {
            LocalRead::Known(SpeleoLocalProjectState::default())
        }
        CachedLink::Unreadable => LocalRead::Unreadable,
    }
}

/// The link row of one cached `.stalx`, read with the degradation rules every
/// reader of the cache shares (see [`read_local_state_at`]).
pub(super) enum CachedLink {
    /// The file was read and carries a SpeleoDB link.
    Linked(SpeleoLink),
    /// Nothing is there: no file, or an empty one.
    Absent,
    /// A project with no SpeleoDB link sits at the copy's path: the user's own
    /// file, which may hold work saved since it was unlinked. Nothing of it is
    /// SpeleoDB's to list, upload, remove or replace.
    Unlinked,
    /// The file EXISTS but its committed state could not be read (a hot journal,
    /// a corrupt or locked file): nothing is known about it, in particular NOT
    /// that it is free of un-uploaded edits.
    Unreadable,
}

/// Read one cached `.stalx`'s link, read-only. The single reader behind both
/// the local-state listing and the cached-copies listing, so the two cannot
/// disagree about what counts as unreadable; a legacy copy with a hot journal is
/// unreadable by rule ([`LegacyRead::HotJournalUnreadable`]).
pub(super) fn read_cached_link(path: &Path) -> CachedLink {
    match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return CachedLink::Unreadable,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return CachedLink::Absent,
        Err(_) => return CachedLink::Unreadable,
    }
    match probe_link(path, LegacyRead::HotJournalUnreadable) {
        FileLink::Read(Some(link)) => CachedLink::Linked(link),
        FileLink::Missing => CachedLink::Absent,
        FileLink::Read(None)
            if std::fs::symlink_metadata(path)
                .is_ok_and(|meta| meta.is_file() && meta.len() == 0) =>
        {
            CachedLink::Absent
        }
        FileLink::Read(None) => CachedLink::Unlinked,
        FileLink::Unreadable(error) => {
            tracing::debug!(
                path = %path.display(),
                error = %error,
                purpose = "report local SpeleoDB state for a project list",
                "speleodb: cached .stalx could not be read"
            );
            CachedLink::Unreadable
        }
    }
}

/// The row an unreadable file degrades to: nothing is claimed about it, and
/// `state_unknown` says so out loud.
///
/// `has_local_copy` stays FALSE - there is no state the caller can act on - but the
/// flag is what stops a consumer reading that as "clean". Without it the listing
/// (which fails open) and the replace guard (which fails closed) reported the same
/// file as clean and as unknown respectively, with nothing on the wire to reveal
/// the disagreement: the held-lock prompt then offered an irreversible "Release
/// lock" over a copy whose un-pushed work simply could not be read.
fn unknown_local_state() -> SpeleoLocalProjectState {
    SpeleoLocalProjectState {
        state_unknown: true,
        ..SpeleoLocalProjectState::default()
    }
}

/// [`read_local_state_at`] for the LISTING, which fails open: an unreadable file
/// degrades to a "nothing to act on" row so a single bad file costs only its own
/// row - flagged [`SpeleoLocalProjectState::state_unknown`] so the frontend renders
/// it as unknown rather than clean.
///
/// `server` is the session's, `None` when signed out.
fn local_state_at(path: &Path, server: Option<&str>) -> SpeleoLocalProjectState {
    let link = read_cached_link(path);
    let elsewhere = matches!(&link, CachedLink::Linked(link) if on_other_server(link, server));
    match local_read_of(link) {
        LocalRead::Known(state) => SpeleoLocalProjectState {
            edits_on_other_server: elsewhere && state.has_unpushed_edits,
            ..state
        },
        LocalRead::Unreadable => unknown_local_state(),
    }
}

/// Whether `link` names another server than the session's. Signed out there is no
/// server to compare with.
fn on_other_server(link: &SpeleoLink, server: Option<&str>) -> bool {
    server.is_some_and(|server| !same_server(&link.endpoint, server))
}

impl AppState {
    /// Per-project local state for the SpeleoDB project ids in `project_ids`, or -
    /// when that is `None` - for every project found in the local pull cache.
    ///
    /// Keyed by project id so the frontend can index the reply directly against a
    /// held-lock scan or a remote project list. Ids that fail the same UUID
    /// validation the edit verbs use are dropped rather than turned into a
    /// filesystem path (they arrive from the webview and are joined into a cache
    /// path); an explicitly requested id with nothing on disk still gets a row, so
    /// the caller can tell "asked, nothing here" from "never asked".
    ///
    /// Never fails: no network, no auth, and every per-file error degrades to a
    /// "no local copy" row - flagged [`SpeleoLocalProjectState::state_unknown`] when
    /// the copy is there and could not be read, so a consumer cannot mistake it for
    /// a clean one.
    pub fn speleodb_local_project_states(
        &self,
        project_ids: Option<Vec<String>>,
    ) -> HashMap<String, SpeleoLocalProjectState> {
        self.speleodb_local_project_states_in(cache_root().as_deref(), project_ids)
    }

    /// What this machine holds for ONE project at ONE path - the single-file form
    /// of [`Self::speleodb_local_project_states`], for the guard that stands in
    /// front of a download-replace (`AppState::guard_local_edits`). Takes the
    /// destination path explicitly because a replace already knows which file it
    /// is about to overwrite, and that file need not be reachable through the cache
    /// walk (nor the app dirs resolvable at all).
    ///
    /// Reads through the SAME `local_state_at` the listing uses - one reader, one
    /// set of degradation rules - and applies the same live-link rule: the OPEN
    /// project's in-memory link is consulted because the file on disk can be staler
    /// than the session.
    ///
    /// That consultation is gated on the live link being FIRST-HAND knowledge of
    /// `dest`: the right project id AND the very same file. The id alone is not
    /// enough, because the same project can be open from outside the cache - Save-As
    /// carries the `speleo_link` row forward - so id-only matching let one copy of
    /// project P speak for a different copy of P, and it was wrong in both
    /// directions at once:
    ///
    /// - a CLEAN live link waived the guard over an unreadable cache copy that a
    ///   read-write open might have recovered, and the replace went ahead;
    /// - a DIRTY live link blocked a perfectly clean cache copy, and did it while
    ///   naming `dest` and the other file's edit time - so the refusal described
    ///   work living in a file it did not name, and its "take the server copy and
    ///   discard my local changes" route would have destroyed the clean copy while
    ///   leaving the dirty edits untouched.
    ///
    /// When the live link does speak for this file the two are ORed rather than one
    /// winning (both are un-pushed work on the same file, and the guard must never
    /// under-report); `is_open`/`last_edit_at` then follow it, falling back to the
    /// file's. When it does not, `dest`'s own state is the whole answer.
    ///
    /// Returns `None` when the file at `dest` exists but could not be read AND the
    /// open project cannot vouch for it - the guard must refuse there rather than
    /// read the silence as "clean" (see [`LocalRead`]).
    pub(super) fn local_copy_state(
        &self,
        project_id: &str,
        dest: &Path,
    ) -> Option<SpeleoLocalProjectState> {
        let read = read_local_state_at(dest);
        // Both halves - this project AND this very file - or the live link does not
        // speak here at all.
        let live = self
            .speleodb_open_link()
            .ok()
            .filter(|l| l.project_id == project_id)
            .filter(|_| {
                self.open_project_path()
                    .is_some_and(|open| super::project_io::same_file(&open, dest))
            });
        let on_disk = match read {
            LocalRead::Known(state) => state,
            LocalRead::Unreadable => {
                // Nothing readable and nothing entitled to stand in for it: genuinely
                // unknown, so the guard fails closed.
                let live = live?;
                return Some(SpeleoLocalProjectState {
                    has_local_copy: true,
                    has_unpushed_edits: live.has_unpushed_edits,
                    last_edit_at: live.last_edit_at,
                    is_open: true,
                    state_unknown: false,
                    lock_claimed_here: self.speleodb_holds_claim(project_id),
                    edits_on_other_server: false,
                });
            }
        };
        let lock_claimed_here = self.speleodb_holds_claim(project_id);
        let Some(live) = live else {
            return Some(SpeleoLocalProjectState {
                lock_claimed_here,
                ..on_disk
            });
        };
        Some(SpeleoLocalProjectState {
            has_local_copy: true,
            has_unpushed_edits: live.has_unpushed_edits || on_disk.has_unpushed_edits,
            last_edit_at: live.last_edit_at.or(on_disk.last_edit_at),
            is_open: true,
            state_unknown: false,
            lock_claimed_here,
            edits_on_other_server: false,
        })
    }

    /// [`Self::local_copy_state`] from the file at `dest` alone: what is saved
    /// there, whatever the open session holds on top of it. `None` when it cannot
    /// be read.
    pub(super) fn saved_copy_state(dest: &Path) -> Option<SpeleoLocalProjectState> {
        match read_local_state_at(dest) {
            LocalRead::Known(state) => Some(state),
            LocalRead::Unreadable => None,
        }
    }

    /// [`Self::speleodb_local_project_states`] against an explicit cache root
    /// (`None` = the app dirs are not resolved, so only the open project can be
    /// reported). Split out so tests can point the walk at a temp directory.
    fn speleodb_local_project_states_in(
        &self,
        cache_root: Option<&Path>,
        project_ids: Option<Vec<String>>,
    ) -> HashMap<String, SpeleoLocalProjectState> {
        // The OPEN project's live link, read from memory. It is FOLDED IN below
        // rather than read from disk, because its dirty bit is set in memory on every
        // accepted edit and only then made durable - so it is at least as fresh as,
        // and (for a legacy file not yet upgraded) fresher than, that project's file
        // on disk.
        let session = self.speleodb_active_account().ok();
        let server = session.as_ref().map(|(endpoint, _, _)| endpoint.as_str());
        let open = self.speleodb_open_link().ok().map(|link| {
            let elsewhere = on_other_server(&link, server);
            (
                link.project_id,
                SpeleoLocalProjectState {
                    has_local_copy: true,
                    has_unpushed_edits: link.has_unpushed_edits,
                    last_edit_at: link.last_edit_at,
                    is_open: true,
                    state_unknown: false,
                    lock_claimed_here: false,
                    edits_on_other_server: elsewhere && link.has_unpushed_edits,
                },
            )
        });

        let explicit = project_ids.is_some();
        let mut out: HashMap<String, SpeleoLocalProjectState> = match project_ids {
            Some(ids) => ids
                .into_iter()
                .filter(|id| super::speleodb::validate_project_id(id).is_ok())
                .map(|id| {
                    // No cache root means the app dirs did not resolve, so we could
                    // not even look - which is NOT the same answer as "there is
                    // nothing here". `default()` gave a row byte-identical to a
                    // genuinely clean copy, and the held-lock prompt offers its
                    // irreversible Release on exactly that row: every listed lock got
                    // Release offered the moment the app dirs failed. Every other
                    // "could not establish it" path in this file fails to `unknown`;
                    // so does this one.
                    let state = cache_root.map_or_else(unknown_local_state, |root| {
                        local_state_at(&cache_path_in(root, &id), server)
                    });
                    (id, state)
                })
                .collect(),
            None => cache_root
                .map(|root| scan_cache(root, server))
                .unwrap_or_default(),
        };

        // The live state is folded in LAST. An open project that is not in the cache
        // at all (an adopted / published `.stalx` the user keeps elsewhere) still
        // joins the unfiltered listing; when ids were requested explicitly it does
        // not, because the caller asked about a specific set.
        if let Some((id, live)) = open {
            let cached = out.remove(&id);
            if !explicit || cached.is_some() {
                // MERGED, never overwritten. This row answers for the PROJECT, and the
                // open copy need not be the cache copy: Save-As carries the
                // `speleo_link` row onto whatever file the user picked, so one machine
                // can hold two copies of the same project. Letting the live row replace
                // the cached one published a clean, actionable answer over a cached copy
                // that was dirty - or that could not be read at all - which is precisely
                // the claim the replace guard ([`Self::local_copy_state`]) refuses to
                // make on that input. The two must not silently disagree: this listing
                // gates the held-lock prompt's irreversible Release, which has no
                // un-pushed-edits veto of its own.
                //
                // So the dirty bits are ORed (either copy's un-pushed work counts, as in
                // the guard, which must never under-report), and `state_unknown` only
                // clears when the live link speaks for the very file that could not be
                // read - the same first-hand-knowledge rule the guard applies.
                let merged = match cached {
                    Some(cached) => SpeleoLocalProjectState {
                        has_local_copy: true,
                        has_unpushed_edits: live.has_unpushed_edits || cached.has_unpushed_edits,
                        last_edit_at: live.last_edit_at.clone().or(cached.last_edit_at.clone()),
                        is_open: true,
                        state_unknown: cached.state_unknown
                            && !self.open_project_is_the_cached_copy(cache_root, &id),
                        lock_claimed_here: false,
                        edits_on_other_server: (live.has_unpushed_edits
                            || cached.has_unpushed_edits)
                            && [&live, &cached]
                                .iter()
                                .all(|c| !c.has_unpushed_edits || c.edits_on_other_server),
                    },
                    None => live,
                };
                out.insert(id, merged);
            }
        }
        // The claims of this run, joined last onto every row: whatever the disk
        // says, a row this run holds a claim on is a lock this computer took (or
        // inherited) and has not handed back. Only this run's, since claims are
        // not persisted: `false` is "no pointer here now", never "this computer
        // never took it" (a crashed run's lock has no claim after the restart).
        for (id, state) in &mut out {
            state.lock_claimed_here = self.speleodb_holds_claim(id);
        }
        out
    }

    /// The online open's FAST-FORWARD arm: a local copy whose un-uploaded edits sit
    /// directly on top of the server's current revision is opened as it is - no
    /// download, no "the copies differ" prompt.
    ///
    /// `Some` only when ALL of these hold, read from the same source
    /// [`Self::local_copy_state`] trusts (the live in-memory link when `dest` IS the
    /// open project, the file's own link otherwise, and also under a `policy` that
    /// gives the open project's unsaved changes up):
    ///
    /// - `tip` is known. An unknown tip (history failed, empty repository, an
    ///   unusable sha) proves nothing, so the caller falls back to the guarded
    ///   download - whose refusal prompt still offers "Open my local copy".
    /// - the copy is this project on this deployment, and it HAS un-uploaded edits
    ///   (a clean copy downloads exactly as before);
    /// - its `base_commit_sha` IS the tip: nobody has pushed since it was taken, so
    ///   the local work is a pure fast-forward and there is nothing to conflict
    ///   with. A base that differs is the real divergence, and it reaches the
    ///   refusal prompt;
    /// - its owner record (`owner.json`, see `speleodb_cached`) names the signed-in
    ///   account (`email` on `endpoint`). Un-uploaded work is the work of whoever
    ///   made it: another account's copy (or one recorded on another instance) is
    ///   never opened as this account's, and neither is a copy with no owner record
    ///   (downloaded before the record existed), since nothing tells whose edits
    ///   those are. Both fall back to the guarded download, whose refusal prompt
    ///   asks the user, and their owner record is left exactly as it is.
    ///
    /// Nothing is written: the dirty bit and the base stay exactly as they are. The
    /// lock is NOT decided here - the load's own Start Editing resumes a lock we
    /// hold, acquires a free one, and opens read-only behind someone else's.
    pub(super) fn speleodb_local_fast_forward_open(
        &self,
        project_id: &str,
        dest: &Path,
        endpoint: &str,
        email: &str,
        tip: Option<&str>,
        policy: LocalEditsPolicy,
    ) -> Option<crate::speleodb::SpeleoOpenResult> {
        let tip = tip?;
        let live = self
            .speleodb_open_link()
            .ok()
            .filter(|_| policy == LocalEditsPolicy::Protect)
            .filter(|link| link.project_id == project_id)
            .filter(|_| {
                self.open_project_path()
                    .is_some_and(|open| super::project_io::same_file(&open, dest))
            });
        let link = match live {
            Some(link) => link,
            None => match probe_link(dest, LegacyRead::ReadOnly) {
                FileLink::Read(Some(link)) => link,
                FileLink::Read(None) | FileLink::Missing | FileLink::Unreadable(_) => return None,
            },
        };
        if link.project_id != project_id
            || !same_server(&link.endpoint, endpoint)
            || !link.has_unpushed_edits
        {
            return None;
        }
        if link.base_commit_sha.as_deref() != Some(tip) {
            return None;
        }
        let ownership = super::speleodb_cached::copy_ownership(
            Some((endpoint, email)),
            dest,
            Some(&link.endpoint),
        );
        if ownership != super::speleodb_cached::SpeleoCacheOwnership::Mine {
            tracing::info!(
                project_id = %project_id,
                ?ownership,
                purpose = "never open another account's un-uploaded work as this account's",
                "speleodb: the local copy is not recorded as this account's; no fast-forward"
            );
            return None;
        }
        tracing::info!(
            project_id = %project_id,
            purpose = "open un-uploaded local work that sits on the server tip",
            "speleodb: the local copy is a fast-forward of the server; opening it without a download"
        );
        Some(crate::speleodb::SpeleoOpenResult {
            local_path: dest.to_string_lossy().into_owned(),
            offline: None,
            newer_on_server: None,
            has_unpushed_edits: Some(true),
            read_only: None,
            other_owner: None,
        })
    }

    /// Whether the OPEN project is the very file the cache walk read for `id` - the
    /// listing's half of the first-hand-knowledge rule [`Self::local_copy_state`]
    /// applies. Only then may the live link answer for a cached copy that could not
    /// be read; a same-id copy open from elsewhere knows nothing about that file.
    fn open_project_is_the_cached_copy(&self, cache_root: Option<&Path>, id: &str) -> bool {
        let Some(root) = cache_root else {
            return false;
        };
        self.open_project_path()
            .is_some_and(|open| is_the_cached_copy(root, id, &open))
    }
}

/// Every project directory under the cache root that holds a linked `.stalx` -
/// plus the ones whose `.stalx` is there but could not be read. Directory names are
/// validated as project ids (the cache is written by this app, but a stray
/// directory must not become a project row), and an unreadable cache root simply
/// yields nothing.
///
/// The unreadable rows are KEPT (flagged `state_unknown`) rather than filtered out:
/// dropping them told the caller "this machine holds no copy of that project",
/// which is exactly the claim the read failed to establish - and it is the claim
/// under which the held-lock prompt offers to release the lock.
fn scan_cache(root: &Path, server: Option<&str>) -> HashMap<String, SpeleoLocalProjectState> {
    let Ok(entries) = std::fs::read_dir(root) else {
        return HashMap::new();
    };
    entries
        .flatten()
        .filter_map(|entry| {
            let id = entry.file_name().into_string().ok()?;
            super::speleodb::validate_project_id(&id).ok()?;
            let state = local_state_at(&cache_path_in(root, &id), server);
            (state.has_local_copy || state.state_unknown).then_some((id, state))
        })
        .collect()
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "unit test fixtures fail loudly on setup errors"
)]
mod tests {
    use super::super::stalx_fixtures::{instant, link_on_disk, write_legacy_link_only, write_v2};
    use super::*;

    const ID_A: &str = "11111111-1111-1111-1111-111111111111";
    const ID_B: &str = "22222222-2222-2222-2222-222222222222";

    const SERVER: &str = "https://sdb.example/";
    /// The signed-in account the fast-forward tests open as.
    const ME: &str = "diver@example.com";

    /// A cached copy of [`ID_A`] on [`SERVER`] with the given base and dirty bit,
    /// recorded as [`ME`]'s.
    fn seed_based(root: &Path, base: Option<&str>, dirty: bool) -> PathBuf {
        let path = cache_path_in(root, ID_A);
        write_v2(
            &path,
            "Cached",
            Some(&SpeleoLink {
                endpoint: SERVER.to_owned(),
                project_id: ID_A.to_owned(),
                project_name: "Cached".to_owned(),
                base_commit_sha: base.map(str::to_owned),
                has_unpushed_edits: dirty,
                last_edit_at: dirty.then(|| "2026-11-09T10:00:00Z".to_owned()),
                last_verify_at: None,
                undo_mode: None,
            }),
        );
        AppState::new()
            .expect("state")
            .speleodb_record_cache_owner(&path, SERVER, ME, "Cached");
        path
    }

    fn owner_record(path: &Path) -> Option<Vec<u8>> {
        std::fs::read(path.with_file_name("owner.json")).ok()
    }

    fn link_at(path: &Path) -> SpeleoLink {
        link_on_disk(path).expect("linked")
    }

    #[test]
    fn local_edits_on_top_of_the_server_tip_open_locally_without_a_download() {
        // The live report: base 9fdc7da == tip 9fdc7da, one comment edit, and the
        // open offered only Cancel or "discard my changes". A pure fast-forward has
        // nothing to conflict with.
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        let state = AppState::new().expect("state");
        let opened = state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect,
            )
            .expect("opened locally");
        assert_eq!(opened.local_path, path.to_string_lossy());
        assert_eq!(opened.has_unpushed_edits, Some(true));
        assert_eq!(opened.offline, None);
        let link = link_at(&path);
        assert!(link.has_unpushed_edits, "the dirty bit is kept");
        assert_eq!(
            link.base_commit_sha.as_deref(),
            Some("9fdc7da"),
            "the base is kept"
        );
    }

    #[test]
    fn a_server_that_moved_past_the_base_is_the_real_divergence() {
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        let state = AppState::new().expect("state");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("abc1234"),
                LocalEditsPolicy::Protect
            )
            .is_none());
    }

    #[test]
    fn a_clean_copy_downloads_as_before() {
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), false);
        let state = AppState::new().expect("state");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
    }

    #[test]
    fn an_unknown_tip_or_base_never_guesses() {
        let temp = tempfile::tempdir().expect("temp");
        let state = AppState::new().expect("state");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    SERVER,
                    ME,
                    None,
                    LocalEditsPolicy::Protect
                )
                .is_none(),
            "no tip: fall back to the guarded download"
        );
        let path = seed_based(temp.path(), None, true);
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    SERVER,
                    ME,
                    Some("9fdc7da"),
                    LocalEditsPolicy::Protect
                )
                .is_none(),
            "no base: nothing proves a fast-forward"
        );
    }

    #[test]
    fn the_fast_forward_arm_needs_this_project_on_this_server() {
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        let state = AppState::new().expect("state");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_B,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                "https://other.example/",
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    "https://SDB.example",
                    ME,
                    Some("9fdc7da"),
                    LocalEditsPolicy::Protect
                )
                .is_some(),
            "endpoints compare the way the credential layer does"
        );
        let missing = temp.path().join("nowhere").join("project.stalx");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &missing,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
    }

    #[test]
    fn another_accounts_work_on_the_tip_is_never_opened_as_this_accounts() {
        // Pre-PR finding: the arm never read the owner record, so account B opened
        // account A's un-uploaded work as its own (and the pull then recorded B).
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        let state = AppState::new().expect("state");
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    SERVER,
                    "someone@example.com",
                    Some("9fdc7da"),
                    LocalEditsPolicy::Protect
                )
                .is_none(),
            "another account on the same instance"
        );
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    SERVER,
                    "Diver@Example.COM",
                    Some("9fdc7da"),
                    LocalEditsPolicy::Protect
                )
                .is_some(),
            "the owner's own account, however its email is cased"
        );
        state.speleodb_record_cache_owner(&path, "https://other.example/", ME, "Cached");
        assert!(
            state
                .speleodb_local_fast_forward_open(
                    ID_A,
                    &path,
                    SERVER,
                    ME,
                    Some("9fdc7da"),
                    LocalEditsPolicy::Protect
                )
                .is_none(),
            "the same email recorded on another instance is another account"
        );
    }

    #[test]
    fn an_owner_less_copy_with_un_uploaded_work_is_not_claimed() {
        // A copy downloaded before owners were recorded: nothing says whose edits
        // these are, so the open asks (the guarded download's prompt) instead.
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), true);
        std::fs::remove_file(path.with_file_name("owner.json")).expect("make it legacy");
        let state = AppState::new().expect("state");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
        assert_eq!(owner_record(&path), None, "nothing is recorded");
    }

    #[test]
    fn the_open_project_answers_from_its_live_link() {
        // Same source as `local_copy_state`: when the copy IS the open project, its
        // dirty bit is stamped into the open database on every edit.
        let temp = tempfile::tempdir().expect("temp");
        let path = seed_based(temp.path(), Some("9fdc7da"), false);
        let state = AppState::new().expect("state");
        assert!(state.open_project(path.clone()).success, "open the copy");
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_none());
        // The edit's dirty stamp, set IN MEMORY only (the file stays clean): the arm
        // must answer from the live link, which is at least as fresh as the file.
        state.with_file(|file| {
            let mut link = file.speleo_link().expect("linked");
            link.has_unpushed_edits = true;
            link.last_edit_at = Some("2026-11-09T10:00:00Z".to_owned());
            file.set_speleo_link(Some(&link));
        });
        assert!(
            !link_at(&path).has_unpushed_edits,
            "precondition: the file is clean"
        );
        assert!(state
            .speleodb_local_fast_forward_open(
                ID_A,
                &path,
                SERVER,
                ME,
                Some("9fdc7da"),
                LocalEditsPolicy::Protect
            )
            .is_some());
    }

    #[test]
    fn the_online_pull_asks_the_fast_forward_arm_before_downloading() {
        // The arm is only worth anything if the pull consults it AFTER resolving the
        // tip and BEFORE the download - and only under the protecting policy, so
        // "take the server copy" still replaces.
        let src = include_str!("speleodb_pull.rs");
        // The body lives in `speleodb_pull_or_open_local`; `speleodb_pull_project_to`
        // wraps it (the cache path is injected so tests can use a temporary cache).
        let start = src
            .find("fn speleodb_pull_or_open_local(")
            .expect("the pull is present");
        let body = &src[start..];
        let body = &body[..body.find("\n    }\n").expect("fn body terminates")];
        let tip = body.find("let tip = ").expect("tip resolution");
        let arm = body
            .find("speleodb_local_fast_forward_open(")
            .expect("the pull consults the fast-forward arm");
        let download = body.find("let download = ").expect("the download");
        assert!(
            tip < arm && arm < download,
            "tip, then the arm, then the download"
        );
        assert!(
            body[..arm].ends_with("if policy.protects() {\n            if let Some(local) = self."),
            "only the protecting open takes the arm"
        );
    }

    /// Write a cached `.stalx` for `project_id` under `root` with the given dirty
    /// bit, and return its path.
    fn seed_cache(root: &Path, project_id: &str, dirty: bool) -> PathBuf {
        let path = cache_path_in(root, project_id);
        write_v2(&path, "Cached", Some(&cached_link(project_id, dirty)));
        path
    }

    fn cached_link(project_id: &str, dirty: bool) -> SpeleoLink {
        SpeleoLink {
            endpoint: "http://x/".to_owned(),
            project_id: project_id.to_owned(),
            project_name: "Cached".to_owned(),
            base_commit_sha: Some("abc123".to_owned()),
            has_unpushed_edits: dirty,
            last_edit_at: dirty.then(|| "2026-07-26T00:00:00Z".to_owned()),
            last_verify_at: None,
            undo_mode: None,
        }
    }

    /// A copy of `project_id` open from outside the cache (the Save-As shape),
    /// named `name`, with the given dirty bit.
    fn seed_elsewhere(path: &Path, project_id: &str, name: &str, dirty: bool) {
        write_v2(
            path,
            name,
            Some(&SpeleoLink {
                endpoint: "http://x/".to_owned(),
                project_id: project_id.to_owned(),
                project_name: name.to_owned(),
                base_commit_sha: Some("abc123".to_owned()),
                has_unpushed_edits: dirty,
                last_edit_at: dirty.then(|| "2026-07-26T12:00:00Z".to_owned()),
                last_verify_at: None,
                undo_mode: None,
            }),
        );
    }

    #[test]
    fn edits_under_another_server_are_told_apart_but_still_reported() {
        // Injection: `on_other_server` answering false fails the `http://y/` rows;
        // dropping the edits themselves would let the held-lock prompt offer Release.
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let path = seed_cache(root, ID_A, true);
        seed_cache(root, ID_B, false);
        let state = AppState::new().expect("state");
        let row = |server: &str, id: &str| {
            {
                let mut session = state.speleodb_session_lock().expect("session");
                session.endpoint = (!server.is_empty()).then(|| server.to_owned());
                session.email = Some(ME.to_owned());
                session.token_store =
                    crate::speleodb::auth::TokenStore::from_in_memory_token("tok");
                session.rehydrate_attempted = true;
            }
            let row = state
                .speleodb_local_project_states_in(Some(root), Some(vec![id.to_owned()]))
                .remove(id)
                .expect("an asked id gets a row");
            (row.has_unpushed_edits, row.edits_on_other_server)
        };
        assert_eq!(row("", ID_A), (true, false), "signed out");
        assert_eq!(row("HTTP://X:80", ID_A), (true, false), "the same server");
        assert_eq!(row("http://y/", ID_A), (true, true));
        assert_eq!(row("http://y/", ID_B), (false, false), "a clean copy");
        assert!(state.open_project(path).success);
        assert_eq!(
            row("http://y/", ID_A),
            (true, true),
            "open and cached alike"
        );
        assert_eq!(row("http://x", ID_A), (true, false));

        // One copy with edits on this server is enough to make them this server's.
        let elsewhere = temp.path().join("elsewhere.stalx");
        seed_elsewhere(&elsewhere, ID_B, "Elsewhere", true);
        relink_to(&cache_path_in(root, ID_B), ID_B, "http://y/");
        assert!(state.open_project(elsewhere).success);
        assert_eq!(row("http://y/", ID_B), (true, false));
        assert_eq!(row("http://x/", ID_B), (true, false));
        assert_eq!(row("http://z/", ID_B), (true, true));
    }

    /// Rewrite the cached copy of `project_id` as one with edits, linked to `server`.
    fn relink_to(path: &Path, project_id: &str, server: &str) {
        let link = SpeleoLink {
            endpoint: server.to_owned(),
            ..cached_link(project_id, true)
        };
        write_v2(path, "Cached", Some(&link));
    }

    #[test]
    fn reports_dirty_and_clean_cached_copies() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        seed_cache(root, ID_A, true);
        seed_cache(root, ID_B, false);
        let state = AppState::new().expect("state");

        let all = state.speleodb_local_project_states_in(Some(root), None);
        assert_eq!(all.len(), 2, "both cached projects are reported");
        let a = all.get(ID_A).expect("dirty project reported");
        assert!(a.has_local_copy && a.has_unpushed_edits, "A is dirty");
        assert_eq!(
            instant(a.last_edit_at.as_deref()),
            instant(Some("2026-07-26T00:00:00Z")),
            "the dirty copy carries its edit time"
        );
        assert!(!a.is_open, "nothing is open in this fixture");
        let b = all.get(ID_B).expect("clean project reported");
        assert!(b.has_local_copy && !b.has_unpushed_edits, "B is clean");
    }

    #[test]
    fn missing_and_corrupt_files_report_no_local_state_without_failing() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        seed_cache(root, ID_A, true);
        // A corrupt cache entry for B: a file of the right name that is not a project.
        let corrupt = cache_path_in(root, ID_B);
        std::fs::create_dir_all(corrupt.parent().expect("parent")).expect("mkdir");
        std::fs::write(&corrupt, b"not a database at all").expect("write corrupt");
        let state = AppState::new().expect("state");

        // The scan still reports the good one - one unreadable file may never blank
        // the rest of the list.
        let scanned = state.speleodb_local_project_states_in(Some(root), None);
        assert!(
            scanned.get(ID_A).is_some_and(|s| s.has_unpushed_edits),
            "one unreadable file must not blank the rest of the list"
        );
        // UPDATED: the corrupt entry used to be DROPPED from the scan entirely, and an
        // explicitly-asked corrupt id used to be indistinguishable from an absent one
        // (`SpeleoLocalProjectState::default()`). Both claimed "this machine holds no
        // copy of that project" - which is exactly the claim the read failed to
        // establish, and exactly the claim under which the held-lock prompt offers an
        // irreversible "Release lock". So an unreadable file now keeps its row and
        // carries `state_unknown`.
        let corrupt_row = scanned.get(ID_B).expect("the corrupt entry keeps its row");
        assert!(
            corrupt_row.state_unknown && !corrupt_row.has_local_copy,
            "and says its state is UNKNOWN rather than clean: {corrupt_row:?}"
        );

        // Asked about explicitly, corrupt and absent are now DIFFERENT answers.
        let missing_id = "33333333-3333-3333-3333-333333333333";
        let asked = state.speleodb_local_project_states_in(
            Some(root),
            Some(vec![ID_B.to_owned(), missing_id.to_owned()]),
        );
        let corrupt = asked.get(ID_B).expect("an explicit id gets a row");
        assert!(
            corrupt.state_unknown,
            "a present-but-unreadable copy reports unknown: {corrupt:?}"
        );
        assert_eq!(
            asked
                .get(missing_id)
                .expect("an explicitly requested id gets a row"),
            &SpeleoLocalProjectState::default(),
            "an ABSENT copy is the genuine 'nothing here' - known, and not unknown"
        );
    }

    #[test]
    fn traversal_ids_are_dropped_before_they_become_paths() {
        let temp = tempfile::TempDir::new().expect("temp");
        let state = AppState::new().expect("state");
        let out = state.speleodb_local_project_states_in(
            Some(temp.path()),
            Some(vec!["../../etc/passwd".to_owned(), ID_A.to_owned()]),
        );
        assert!(
            !out.contains_key("../../etc/passwd"),
            "a non-UUID id never reaches the filesystem"
        );
        assert!(out.contains_key(ID_A), "valid ids are still reported");
    }

    #[test]
    fn open_projects_live_state_wins_over_the_cached_copy() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        // The cached copy of A is CLEAN on disk.
        seed_cache(&root, ID_A, false);
        // The open copy of A lives elsewhere and is dirty.
        let open_path = temp.path().join("open.stalx");
        seed_elsewhere(&open_path, ID_A, "Open", true);

        let state = AppState::new().expect("state");
        assert!(state.open_project(open_path).success, "open the fixture");

        let out = state.speleodb_local_project_states_in(Some(&root), None);
        let a = out.get(ID_A).expect("A reported");
        assert!(
            a.has_unpushed_edits,
            "the live open link wins over the clean file in the cache"
        );
        assert!(a.is_open, "and is flagged as the open project");
        assert_eq!(
            instant(a.last_edit_at.as_deref()),
            instant(Some("2026-07-26T12:00:00Z"))
        );
    }

    #[test]
    fn a_copy_open_from_elsewhere_does_not_speak_for_the_cached_one_in_the_listing() {
        // The LISTING's half of the rule the guard already applies: the open copy and
        // the cache copy can be different files (Save-As carries the `speleo_link`
        // row forward), so the open one's clean, known row may not be published as
        // the project's answer. It used to overwrite the cached row outright - with
        // `state_unknown: false` hardcoded - so an unreadable or dirty cache copy
        // read back as clean, which is exactly the report the held-lock prompt offers
        // its irreversible Release on.
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        // A's cache copy is present and UNREADABLE; B's is present and DIRTY.
        let cached_a = cache_path_in(&root, ID_A);
        std::fs::create_dir_all(cached_a.parent().expect("parent")).expect("mkdir");
        std::fs::write(&cached_a, b"not a project file at all").expect("write junk");
        seed_cache(&root, ID_B, true);

        // A CLEAN copy of BOTH projects cannot be open at once, so run the shape
        // twice - once per project - against a clean copy open from outside the cache.
        for (id, assertion) in [(ID_A, "unreadable"), (ID_B, "dirty")] {
            let open_path = temp.path().join(format!("my-copy-{id}.stalx"));
            seed_elsewhere(&open_path, id, "Mine", false);

            let state = AppState::new().expect("state");
            assert!(
                state.open_project(open_path).success,
                "open the clean copy from outside the cache"
            );
            let row = state
                .speleodb_local_project_states_in(Some(&root), Some(vec![id.to_owned()]))
                .remove(id)
                .expect("the id was asked for explicitly");
            assert!(
                row.has_unpushed_edits || row.state_unknown,
                "a clean copy open elsewhere must not report the {assertion} cache \
                 copy as clean-and-known: {row:?}"
            );
            assert!(row.is_open, "the project is still flagged open: {row:?}");
        }
    }

    #[test]
    fn an_unresolvable_cache_root_reports_unknown_rather_than_clean() {
        // `cache_root == None` = the app dirs did not resolve, so we could not even
        // look. That used to yield `SpeleoLocalProjectState::default()`, which is
        // byte-identical to a genuinely clean copy - and the held-lock prompt offers
        // its irreversible Release on exactly that row, for every lock in the list.
        let state = AppState::new().expect("state");
        let row = state
            .speleodb_local_project_states_in(None, Some(vec![ID_A.to_owned()]))
            .remove(ID_A)
            .expect("an explicitly requested id still gets a row");
        assert!(
            row.state_unknown && !row.has_local_copy,
            "we could not look, so nothing is claimed: {row:?}"
        );
        // The unfiltered walk has nothing to walk, which is a different statement -
        // it lists no projects rather than listing them as clean.
        assert!(
            state
                .speleodb_local_project_states_in(None, None)
                .is_empty(),
            "with no cache root there is nothing to enumerate"
        );
    }

    #[test]
    fn the_listing_fails_open_for_an_unreadable_file_but_the_guard_does_not() {
        // The two consumers need OPPOSITE defaults when a read fails, which is the
        // whole reason `read_local_state_at` reports `Unreadable` instead of a
        // `default()`:
        //
        // - the LISTING paints one row per project, so a single bad file may cost only
        //   its own row and must never blank the list.
        // - the GUARD decides whether to overwrite that very file, so the same absence
        //   of information has to make it REFUSE. Reporting an unreadable file as clean
        //   let the server copy be pulled over work a read-write open would have
        //   recovered (a hot journal after a kill cannot be rolled back by a read-only
        //   connection - SQLITE_READONLY_ROLLBACK; a transient SQLITE_BUSY needs only
        //   another writer mid-commit).
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let path = cache_path_in(root, ID_A);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, b"not a project file at all").expect("write junk");
        let state = AppState::new().expect("state");

        let out = state.speleodb_local_project_states_in(Some(root), Some(vec![ID_A.to_owned()]));
        let row = out.get(ID_A).expect("the id was asked for explicitly");
        assert!(
            !row.has_local_copy && !row.has_unpushed_edits,
            "the listing degrades to a 'nothing to act on' row: {row:?}"
        );
        // ...but it SAYS SO. The two consumers disagreeing is fine; disagreeing with
        // nothing on the wire to reveal it is not. The held-lock prompt offers an
        // irreversible "Release lock" for any row that reports clean, and the likely
        // cause of an unreadable copy - a hot journal from a kill or power loss - IS
        // the abandoned session that raises that prompt, so a row that merely looked
        // clean got Release offered over work that could not be read.
        assert!(
            row.state_unknown,
            "the listing must flag the row UNKNOWN, not clean: {row:?}"
        );

        assert!(
            state.local_copy_state(ID_A, &path).is_none(),
            "and the guard's reader reports UNKNOWN, so it can fail closed"
        );

        // A file that is simply not there is different: there is nothing to lose, so
        // the guard must still allow a first pull - and the row must NOT be flagged
        // unknown, or every never-pulled project would render as unknown.
        let missing = cache_path_in(root, ID_B);
        assert!(
            state
                .local_copy_state(ID_B, &missing)
                .is_some_and(|s| !s.has_unpushed_edits && !s.state_unknown),
            "an absent copy is KNOWN-clean, not unknown"
        );
        let absent_row = state
            .speleodb_local_project_states_in(Some(root), Some(vec![ID_B.to_owned()]))
            .remove(ID_B)
            .expect("the absent id was asked for explicitly");
        assert!(
            !absent_row.state_unknown,
            "and the listing agrees: absent is known, not unknown"
        );
    }

    #[test]
    fn a_legacy_cached_stalx_reads_as_a_known_local_copy_not_as_unreadable() {
        // A `.stalx` pulled by an older build is SQLite, often with a NARROWER
        // `speleo_link` table, and the link reader runs no migration - so a reader that
        // selected the newer columns failed it with `no such column` and the failure
        // landed in the Unreadable branch. That wedged the project permanently in both
        // directions at once: the guard refused every pull / adopt / revision-restore
        // with a factually wrong "has local edits that were never pushed", while the
        // cache scan claimed there was no local copy at all.
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let path = cache_path_in(root, ID_A);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        // The link table in its pre-v10 shape, as an older build wrote it.
        let conn = rusqlite::Connection::open(&path).expect("create the legacy copy");
        conn.execute_batch(
            "CREATE TABLE speleo_link (
                 id INTEGER PRIMARY KEY CHECK (id = 1),
                 endpoint TEXT NOT NULL,
                 project_id TEXT NOT NULL,
                 project_name TEXT NOT NULL,
                 base_commit_sha TEXT,
                 has_unpushed_edits INTEGER NOT NULL DEFAULT 0
             );
             INSERT INTO speleo_link (id, endpoint, project_id, project_name, base_commit_sha, has_unpushed_edits)
             VALUES (1, 'http://x/', '11111111-1111-1111-1111-111111111111', 'Cached', 'abc123', 0);",
        )
        .expect("narrow the table");
        drop(conn);

        let state = AppState::new().expect("state");
        let row = state
            .speleodb_local_project_states_in(Some(root), Some(vec![ID_A.to_owned()]))
            .remove(ID_A)
            .expect("the id was asked for explicitly");
        assert!(
            row.has_local_copy && !row.state_unknown,
            "a legacy cached copy is a KNOWN local copy: {row:?}"
        );
        assert!(!row.has_unpushed_edits, "and known-clean");

        assert!(
            state
                .local_copy_state(ID_A, &path)
                .is_some_and(|s| !s.has_unpushed_edits),
            "so the guard lets the re-pull through instead of refusing forever"
        );
    }

    /// A hot rollback journal beside a LEGACY copy makes it unknown by rule: its
    /// committed state is the file plus the journal. A version 2 copy is written
    /// whole by a rename and has no journal, so a stray `-journal` beside one (left
    /// from its SQLite past) means nothing and the copy reads as it is.
    #[test]
    fn a_hot_journal_makes_only_a_legacy_copy_unknown() {
        const JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];
        let journal_of = |path: &Path| {
            let mut name = path.as_os_str().to_owned();
            name.push("-journal");
            PathBuf::from(name)
        };
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let legacy = cache_path_in(root, ID_A);
        write_legacy_link_only(&legacy, &cached_link(ID_A, false));
        std::fs::write(journal_of(&legacy), JOURNAL_MAGIC).expect("armed journal");
        let v2 = seed_cache(root, ID_B, false);
        std::fs::write(journal_of(&v2), JOURNAL_MAGIC).expect("stray journal");

        let state = AppState::new().expect("state");
        let rows = state.speleodb_local_project_states_in(Some(root), None);
        assert!(
            rows.get(ID_A).is_some_and(|row| row.state_unknown),
            "the legacy copy with a hot journal is unknown: {rows:?}"
        );
        assert!(
            state.local_copy_state(ID_A, &legacy).is_none(),
            "and the guard fails closed on it"
        );
        assert!(
            rows.get(ID_B)
                .is_some_and(|row| row.has_local_copy && !row.state_unknown),
            "the version 2 copy reads as it is: {rows:?}"
        );
    }

    /// The probe the whole module stands on, on the shapes a link reader meets.
    #[test]
    fn the_link_probe_reads_both_formats_and_says_what_it_could_not_read() {
        let temp = tempfile::TempDir::new().expect("temp");
        let v2 = temp.path().join("v2.stalx");
        write_v2(&v2, "V2", Some(&cached_link(ID_A, true)));
        let legacy = temp.path().join("legacy.stalx");
        write_legacy_link_only(&legacy, &cached_link(ID_B, false));
        let plain = temp.path().join("plain.stalx");
        write_v2(&plain, "Plain", None);
        let empty = temp.path().join("empty.stalx");
        std::fs::write(&empty, b"").expect("empty");
        let junk = temp.path().join("junk.stalx");
        std::fs::write(&junk, b"not a project file at all").expect("junk");
        let truncated = temp.path().join("truncated.stalx");
        std::fs::write(
            &truncated,
            br#"{"format":"stalx","version":2,"solver":1,"requi"#,
        )
        .expect("truncated");

        let read = |path: &Path| probe_link(path, LegacyRead::ReadOnly);
        assert!(
            matches!(read(&v2), FileLink::Read(Some(ref l)) if l.project_id == ID_A && l.has_unpushed_edits),
            "{:?}",
            read(&v2)
        );
        assert!(
            matches!(read(&legacy), FileLink::Read(Some(ref l)) if l.project_id == ID_B && !l.has_unpushed_edits),
            "{:?}",
            read(&legacy)
        );
        assert!(matches!(read(&plain), FileLink::Read(None)));
        assert!(
            matches!(read(&empty), FileLink::Read(None)),
            "nothing to lose"
        );
        assert!(matches!(read(&junk), FileLink::Unreadable(_)));
        assert!(matches!(read(&truncated), FileLink::Unreadable(_)));
        for token in ["null", "123"] {
            let malformed = temp.path().join("malformed.stalx");
            let header = r#"{"format":"stalx","version":2,"speleodb":{"endpoint":"https://example.org","project":"p","name":"N","undo_mode":TOKEN},"end":true}"#;
            std::fs::write(&malformed, header.replace("TOKEN", token)).expect("malformed link");
            assert!(matches!(read(&malformed), FileLink::Unreadable(_)));
        }
        assert!(matches!(
            read(&temp.path().join("missing.stalx")),
            FileLink::Missing
        ));
    }

    #[test]
    fn a_live_link_only_vouches_for_an_unreadable_copy_when_it_is_that_file() {
        // The waiver the fail-closed guard had. In the Unreadable branch the live open
        // link stood in for the file we could not read, matched on the PROJECT ID
        // alone - never on the path. But the same project can be open from outside the
        // cache: Save-As carries the `speleo_link` row forward, so the user can have a
        // clean copy of project P open somewhere of their own while the CACHE copy of P
        // is the one that cannot be read. That clean live link then waived the guard
        // over a completely different file, and the re-pull overwrote it.
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        // The CACHE copy of A: present, unreadable, un-vouchable.
        let cached = cache_path_in(&root, ID_A);
        std::fs::create_dir_all(cached.parent().expect("parent")).expect("mkdir");
        std::fs::write(&cached, b"not a sqlite database at all").expect("write junk");

        // A CLEAN copy of the same project, open from elsewhere (the Save-As shape).
        let open_path = temp.path().join("my-copy.stalx");
        seed_elsewhere(&open_path, ID_A, "Mine", false);

        let state = AppState::new().expect("state");
        assert!(
            state.open_project(open_path.clone()).success,
            "open the clean copy from outside the cache"
        );

        assert!(
            state.local_copy_state(ID_A, &cached).is_none(),
            "a live link for a DIFFERENT file must not vouch for the unreadable cache copy"
        );
        // The stand-in itself is intact for the case it was written for: the open
        // project IS the file being asked about.
        assert!(
            state
                .local_copy_state(ID_A, &open_path)
                .is_some_and(|s| !s.has_unpushed_edits),
            "the live link still answers for its own file"
        );
    }

    #[test]
    fn a_dirty_copy_open_elsewhere_does_not_speak_for_a_clean_cache_copy() {
        // The same Save-As shape as the test above, pointed the OTHER way. The
        // readable branch ORed the live dirty bit in on a project-id match with no
        // path check, so a dirty copy of P open from the user's own folder refused
        // every pull / fast-forward / revision-restore against the CLEAN cache copy
        // of P - and refused it while naming the cache path and the OTHER file's edit
        // time. The prompt therefore described work that lives in a file it did not
        // name, and its "take the server copy and discard my local changes" route
        // would have destroyed the clean cache copy without touching the edits the
        // warning was actually about.
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        // The CACHE copy of A: present, readable, CLEAN.
        let cached = seed_cache(&root, ID_A, false);

        // A DIRTY copy of the same project, open from elsewhere (the Save-As shape).
        let open_path = temp.path().join("my-copy.stalx");
        seed_elsewhere(&open_path, ID_A, "Mine", true);

        let state = AppState::new().expect("state");
        assert!(
            state.open_project(open_path.clone()).success,
            "open the dirty copy from outside the cache"
        );

        let cache_row = state
            .local_copy_state(ID_A, &cached)
            .expect("the cache copy is readable, so its state is known");
        assert!(
            !cache_row.has_unpushed_edits,
            "a DIFFERENT file's dirty bit must not be attributed to the cache copy: {cache_row:?}"
        );
        assert!(
            cache_row.last_edit_at.is_none(),
            "and neither must its edit time: {cache_row:?}"
        );
        assert!(
            !cache_row.is_open,
            "the cache copy is not the open project: {cache_row:?}"
        );
        assert!(
            state.guard_local_edits(ID_A, &cached).is_ok(),
            "so the guard lets a re-pull of the clean cache copy through"
        );

        // The open file itself still reports its own un-pushed work, and is still
        // protected - the fix narrows WHO the live link speaks for, not whether it
        // speaks at all.
        assert!(
            state
                .local_copy_state(ID_A, &open_path)
                .is_some_and(|s| s.has_unpushed_edits && s.is_open),
            "the live link still answers for its own file"
        );
        assert!(
            state.guard_local_edits(ID_A, &open_path).is_err(),
            "and that file's own un-pushed edits are still guarded"
        );
    }

    /// Demo item 1: SpeleoDB's lock is the account's, so the held-lock prompt has
    /// to say when a lock this account holds cannot be this computer's. A row
    /// reports whether THIS run points at the lock (a claim of the signed-in
    /// account, whatever the disk says); a claim of another account is not this
    /// account's lock, and a copy alone is no claim.
    /// Injection: drop the join at the end of the listing and the claimed row
    /// reads unclaimed.
    #[test]
    fn a_row_says_whether_this_run_holds_a_claim_on_the_lock() {
        const CLAIMED: &str = "33333333-3333-3333-3333-333333333333";
        const THEIRS: &str = "44444444-4444-4444-4444-444444444444";
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        seed_cache(root, ID_A, false);
        let state = AppState::new().expect("state");
        let sign_in = |email: &str| {
            let mut session = state.speleodb.lock().expect("session");
            session.endpoint = Some(SERVER.to_owned());
            session.email = Some(email.to_owned());
        };
        sign_in("someone.else@example.com");
        state.speleodb_record_unbound_claim(THEIRS);
        sign_in(ME);
        state.speleodb_record_unbound_claim(CLAIMED);

        let ids = [CLAIMED, THEIRS, ID_A, ID_B].map(str::to_owned).to_vec();
        let rows = state.speleodb_local_project_states_in(Some(root), Some(ids));
        let row = |id: &str| rows.get(id).expect("every asked id has a row").clone();

        let claimed = row(CLAIMED);
        assert!(claimed.lock_claimed_here, "this run points at the lock");
        assert!(!claimed.has_local_copy, "with no copy here at all");
        assert!(
            !row(THEIRS).lock_claimed_here,
            "another account's claim is not this account's lock"
        );
        let copy = row(ID_A);
        assert!(
            copy.has_local_copy && !copy.lock_claimed_here,
            "a copy is no claim"
        );
        let nothing = row(ID_B);
        assert!(
            !nothing.has_local_copy && !nothing.state_unknown && !nothing.lock_claimed_here,
            "nothing here at all"
        );
        assert!(
            state
                .local_copy_state(CLAIMED, &cache_path_in(root, CLAIMED))
                .expect("a missing file is known")
                .lock_claimed_here,
            "the single-file form says the same"
        );
    }

    #[cfg(unix)]
    #[test]
    fn read_cached_link_and_guard_local_edits_refuse_symlinked_cache_file() {
        let temp = tempfile::TempDir::new().expect("temp");
        let real_clean = temp.path().join("clean-target.stalx");
        seed_elsewhere(&real_clean, ID_A, "Clean Target", false);
        let cache_dir = temp.path().join("cache").join(ID_A);
        std::fs::create_dir_all(&cache_dir).expect("mkdir");
        let symlink_cache = cache_dir.join(CACHE_STALX);
        std::os::unix::fs::symlink(&real_clean, &symlink_cache).expect("symlink");

        assert!(
            matches!(read_cached_link(&symlink_cache), CachedLink::Unreadable),
            "a symlinked cache file must be treated as Unreadable"
        );
        let state = AppState::new().expect("state");
        assert!(
            state.guard_local_edits(ID_A, &symlink_cache).is_err(),
            "guard_local_edits must refuse a symlinked cache file"
        );
    }
}
