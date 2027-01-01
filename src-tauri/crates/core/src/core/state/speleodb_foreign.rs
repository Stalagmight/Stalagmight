//! Foreign copies of SpeleoDB-managed projects.
//!
//! The invariant this module enforces: a `.stalx` carrying a `speleo_link` row
//! is usable in exactly one place on this machine - the pull cache,
//! `<cache>/speleodb/<project_id>/project.stalx`. Any other file that carries
//! one is *foreign*: opening it is refused (`do_load_project_full` calls
//! [`AppState::foreign_link`] before it opens the database), and the frontend
//! turns the refusal into a prompt with the two real ways forward - open the
//! managed copy from SpeleoDB, or strip this file's link and open it as a
//! plain local project.
//!
//! Foreign copies exist because Save As used to carry the `speleo_link` row
//! onto whatever destination the user picked. That carry is gone (an explicit
//! destination on a linked project now writes an UNLINKED copy - see
//! `save_project`), but files written by older builds, restored from backups,
//! or received from another machine still hold one, and every one of them is a
//! second local copy of a project whose one true home is the cache. Two copies
//! of the same remote project is exactly the shape the SpeleoDB locking
//! protocol cannot express (`docs/plans/2026-07-30_speleodb-lock-session-races.md`,
//! F8): the lock bookkeeping is keyed by project id alone, so a second copy's
//! session is indistinguishable from the first's.
//!
//! The probe is deliberately read-only (the shared link probe,
//! `speleodb_local_state::probe_link`: a version 2 header, or a legacy file's
//! link row): a refusal must not write a byte to - or migrate, or decode - a
//! file the user may not want touched. Before the station-graph switch this
//! read SQLite only, so a version 2 copy read as unlinked and was waved
//! through.

use std::path::{Path, PathBuf};

use super::display_store::DisplayKeys;
use super::open_file::FileState;
use super::speleodb::local_dto;
use super::speleodb_local_state::{probe_link_header_only, FileLink, LegacyRead};
use super::AppState;
use crate::core::loading::SpeleoManagedFile;
use crate::models::SpeleoLink;
use crate::persistence::stalx_v2::{
    self, open_sniffed, write_atomic, DecodeOptions, Fingerprint, Guard, Mode, OpenedFile,
    MAX_PROJECT_FILE_BYTES,
};
use crate::speleodb::{SpeleoDbError, SpeleoErrorDto};

/// What the probe established about the spelling the load was handed.
///
/// Three answers rather than two, because "this IS the canonical copy" and "this
/// is the canonical copy under a name that a save would destroy" are different
/// facts - see [`LinkedSpelling::Canonical`].
#[derive(Debug)]
pub(super) enum LinkedSpelling {
    /// Open the path exactly as it was spelled: an unmanaged project, or the
    /// cache copy reached by a spelling that keeps resolving to it on every
    /// access (a `..` segment, a symlinked parent directory, a Windows case
    /// variant).
    AsSpelled,
    /// The cache copy reached through a symlink AS THE FINAL COMPONENT: open the
    /// carried canonical cache path instead of the spelling that was asked for.
    Canonical(PathBuf),
    /// A second local copy of a managed project: refuse the open, and hand the
    /// frontend this payload for its prompt.
    Foreign(SpeleoManagedFile),
}

/// Whether `path` may be opened, and under which spelling.
///
/// `root` is the pull-cache root (`speleodb_local_state::cache_root()`), passed
/// explicitly so this is unit-testable against a temp tree without latching the
/// process-global app dirs.
///
/// Degradations, each deliberate:
///
/// - **No link row**: not refused - an unmanaged project.
/// - **The read-only probe cannot answer**: ask again with a READ-WRITE open
///   before concluding anything (see [`link_row_of`]). "Unreadable" was treated
///   as "cannot become a second usable copy" and waved through, on the reasoning
///   that the full open a few lines later would report `CORRUPT`/`DATABASE`
///   anyway. That reasoning does not hold, and this tree documents why in three
///   other places: a hot rollback journal (a kill, a power loss) fails a
///   `SQLITE_OPEN_READ_ONLY` connection with `SQLITE_READONLY_ROLLBACK` while a
///   read-write open ROLLS IT BACK AND SUCCEEDS. So the one probe that decides
///   whether a file is a second managed copy answered "no idea, carry on"
///   precisely when the open it was guarding was about to succeed - and a
///   foreign copy became fully usable, with a session and lock claims that are
///   indistinguishable from the canonical copy's by project id alone.
/// - **Unreadable to BOTH opens**: not refused. Nothing can read a link row out
///   of it, and the full open right after fails exactly as this probe did, so
///   the load reports `CORRUPT`/`DATABASE` and routes to the corruption-recovery
///   UI - strictly better than a "managed by SpeleoDB (project unknown)" prompt
///   for a file that does not open at all.
/// - **Link row with an invalid project id**: refused, with
///   [`SpeleoManagedFile::can_open_remote`] false. An id that fails the same
///   UUID validation the edit verbs use must never be joined into a cache path
///   (route-traversal guard), so the canonical slot cannot be named and the
///   file cannot be proven to be it; the strip action is still offered so the
///   file is not a dead end.
/// - **`root == None`**: not refused. With no cache directory there is no
///   canonical slot to conflict with and no pull can run; in production the
///   app dirs resolve during `setup`, so this branch is tests / pre-setup only.
/// - **A symlink whose target IS the cache copy**: not refused, but the load is
///   redirected to the real cache path ([`LinkedSpelling::Canonical`]). It is
///   the same file to READ - `is_the_cached_copy` follows the link and rightly
///   says yes - and not the same file to WRITE: every save writes a temp sibling
///   and renames it over the destination, and that rename replaces the SYMLINK
///   ENTRY with a regular file. Opening the link by name would therefore leave
///   the cached copy stale at the first implicit save while a brand new linked
///   `.stalx` appeared wherever the link lived, which is two local copies of one
///   remote project - the exact shape this module exists to prevent. Redirecting
///   is better than refusing here: the file behind the link genuinely is the
///   canonical copy, and refusing it would offer "open the managed copy from
///   SpeleoDB" for a copy the user already has.
///
///   Only the FINAL component is treated this way. A symlinked parent DIRECTORY
///   is harmless and stays as spelled, because the rename resolves through it
///   into the real directory and lands on the real entry.
pub(super) fn foreign_link_in(root: Option<&Path>, path: &Path) -> LinkedSpelling {
    let Some(link) = link_row_of(path) else {
        return LinkedSpelling::AsSpelled;
    };
    check_link_in(root, path, &link)
}

pub(super) fn check_link_in(root: Option<&Path>, path: &Path, link: &SpeleoLink) -> LinkedSpelling {
    let valid_id = super::speleodb::validate_project_id(&link.project_id).is_ok();
    let Some(root) = root else {
        return LinkedSpelling::AsSpelled;
    };
    if valid_id && super::speleodb_local_state::is_the_cached_copy(root, &link.project_id, path) {
        return if final_component_is_a_symlink(path) {
            LinkedSpelling::Canonical(super::speleodb_local_state::cache_path_in(
                root,
                &link.project_id,
            ))
        } else {
            LinkedSpelling::AsSpelled
        };
    }
    LinkedSpelling::Foreign(SpeleoManagedFile {
        path: path.display().to_string(),
        project_id: link.project_id.clone(),
        project_name: link.project_name.clone(),
        endpoint: link.endpoint.clone(),
        can_open_remote: valid_id,
    })
}

/// Read the version 2 header prefix or the link on a private SQLite copy.
/// Foreign-copy checks only need link identity, never full-body mark settlement.
fn link_row_of(path: &Path) -> Option<SpeleoLink> {
    match probe_link_header_only(path, LegacyRead::Recover) {
        FileLink::Read(link) => link,
        FileLink::Missing => None,
        FileLink::Unreadable(error) => {
            tracing::warn!(
                path = %path.display(),
                error = %error,
                purpose = "keep one local copy per SpeleoDB project",
                "No read could find a SpeleoDB link; the load reports the open \
                 failure itself"
            );
            None
        }
    }
}

/// The link a closed file at `path` carries, and how to rewrite it without
/// that link. Read once, so the check and the write describe the same bytes:
/// the write is guarded by their fingerprint.
enum Strip {
    /// A version 2 file: `rewrite_local` with the link cleared.
    V2 {
        original: Vec<u8>,
        file: Box<FileState>,
        keep_history: bool,
    },
    /// A legacy file: its first write upgrades it (plan 6.5's rule for any
    /// write to a closed legacy file, as the Recents rename), so the original
    /// is kept in the backups folder first.
    Legacy {
        project: Box<crate::models::survey::Project>,
        file: Box<FileState>,
    },
}

/// Read the closed file at `path` for a strip: its link (`None`: already
/// unlinked) and what to write. A file that is not a Stalagmight project, or
/// breaks an invariant, is refused instead of half-edited.
fn read_for_strip(
    state: &AppState,
    path: &Path,
    adjustment: &crate::models::config::ClosureAdjustmentConfig,
    validation: &crate::models::config::ValidationConfig,
) -> Result<(Option<SpeleoLink>, Strip, Fingerprint), String> {
    let options = DecodeOptions::default();
    let opened = open_sniffed(path, MAX_PROJECT_FILE_BYTES)
        .map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    match opened {
        OpenedFile::V2 { bytes, fingerprint } => {
            let decoded = stalx_v2::decode(&bytes, &options).map_err(|e| e.to_string())?;
            let keep_history = decoded.extras.read_only.is_some()
                || decoded
                    .notes
                    .iter()
                    .any(|n| matches!(n, stalx_v2::DecodeNote::HistoryDropped { .. }));
            let mut file = FileState {
                extras: decoded.extras,
                ..FileState::default()
            };
            let legacy = std::mem::take(&mut file.extras.local.display);
            let keys = DisplayKeys::for_project(decoded.project.id.as_deref(), Some(path));
            state
                .display_persist
                .load_for_file(&mut file, keys, &legacy);
            let link = file.speleo_link();
            file.set_speleo_link(None);
            Ok((
                link,
                Strip::V2 {
                    original: bytes,
                    file: Box::new(file),
                    keep_history,
                },
                fingerprint,
            ))
        }
        OpenedFile::Legacy { fingerprint } => {
            let sidecars =
                crate::persistence::legacy_copy::SidecarSnapshot::read(path, fingerprint.len)
                    .map_err(|e| e.to_string())?;
            let migrated = crate::persistence::migrate::migrate_path_for_app(path, adjustment)
                .map_err(|e| e.to_string())?;
            let mut project = migrated.project;
            if !migrated.extras.validation_stored {
                project.settings.validation = validation.clone();
            }
            let mut extras = migrated.extras;
            let legacy = std::mem::take(&mut extras.display_settings);
            let mut file = FileState::from_migrated(extras, None, &migrated.report);
            file.legacy_sidecars = sidecars;
            let keys = DisplayKeys::for_project(project.id.as_deref(), Some(path));
            state
                .display_persist
                .load_for_file(&mut file, keys, &legacy);
            let link = file.speleo_link();
            file.set_speleo_link(None);
            Ok((
                link,
                Strip::Legacy {
                    project: Box::new(project),
                    file: Box::new(file),
                },
                fingerprint,
            ))
        }
        OpenedFile::InvalidVersion { .. } | OpenedFile::Unknown { .. } => {
            Err(format!("{} is not a Stalagmight project", path.display()))
        }
    }
}

/// Write `strip` over `path`, guarded by the fingerprint of the bytes read.
/// Display preferences are seeded only once the guarded rewrite succeeds.
fn write_strip(
    state: &AppState,
    path: &Path,
    strip: Strip,
    fingerprint: &Fingerprint,
) -> Result<(), String> {
    let private = super::project_io::is_under_cache_root(path);
    if private {
        if let Some(parent) = path.parent().filter(|p| !p.as_os_str().is_empty()) {
            super::project_io::create_private_parent_dir(parent).map_err(|e| e.to_string())?;
        }
    }
    match strip {
        Strip::V2 {
            original,
            mut file,
            keep_history,
        } => {
            file.extras.local.keep_legacy_display = file.display_needs_seed;
            let bytes = if keep_history {
                stalx_v2::rewrite_local_keeping_history(&original, &file.extras)
            } else {
                stalx_v2::rewrite_local(&original, &file.extras)
            }
            .map_err(|e| e.to_string())?;
            if private {
                stalx_v2::write_atomic_private(path, &bytes, Guard::Expect(fingerprint))
            } else {
                write_atomic(path, &bytes, Guard::Expect(fingerprint))
            }
            .map_err(|e| e.to_string())?;
            state.display_persist.seed_if_needed(&mut file);
        }
        Strip::Legacy { project, mut file } => {
            let mut extras = file.extras.clone();
            file.preserve_display_for_save(&mut extras);
            let bytes =
                stalx_v2::encode(&project, &extras, Mode::Normal).map_err(|e| e.to_string())?;
            super::legacy_upgrade::upgrade(
                path,
                &bytes,
                Guard::Expect(fingerprint),
                &file.legacy_sidecars,
                private,
                || {
                    super::dive_plan::upgrade_dive_plan_anchors_beside(
                        path,
                        &project,
                        file.legacy_parity.as_ref(),
                    )
                },
            )
            .map_err(|failure| failure.error.to_string())?;
            state.display_persist.seed_if_needed(&mut file);
            state.finish_closed_upgrade(path, file.conversion);
        }
    }
    Ok(())
}

/// Whether the LAST component of `path` is itself a symlink.
///
/// `symlink_metadata` follows every parent component but NOT the final one,
/// which is exactly the distinction that matters to the save pipeline: a rename
/// resolves parent directory links and lands on the real entry, so a symlinked
/// parent is safe; the final component is the entry the rename REPLACES.
///
/// A path that cannot be stat'ed answers false: the probe already read a link
/// row out of it, so an error here is a race or a permission quirk, and the open
/// a few lines later reports it far better than a canonical-storage refusal
/// would.
fn final_component_is_a_symlink(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| meta.is_symlink())
}

impl AppState {
    /// [`foreign_link_in`] against the production cache root. See
    /// [`LinkedSpelling`]: the open is refused, redirected to the canonical
    /// cache path, or left alone.
    pub(super) fn foreign_link(&self, path: &Path) -> LinkedSpelling {
        foreign_link_in(super::speleodb_local_state::cache_root().as_deref(), path)
    }

    /// Turn the foreign managed copy at `path` into a plain unmanaged project by
    /// removing its SpeleoDB link. The counterpart for the OPEN project is
    /// `speleodb_unlink`, which also releases the held write lock and moves the
    /// edit gates; `path` here is a file this session does not have open, so
    /// there is no lock and no gate to move.
    ///
    /// The whole file is read (a version 2 decode, or a legacy file's full
    /// open and migration) rather than probed: this DOES write the file, so it
    /// refuses one that is not a Stalagmight project, or breaks an invariant,
    /// instead of half-editing it. A version 2 file keeps every member but the
    /// link (`rewrite_local` clears `speleodb` and the SpeleoDB sync state in
    /// `local`). A legacy file is upgraded by this write, as by its first save
    /// (`legacy_upgrade`): the SQLite original is made whole (a hot journal
    /// rolled back, a WAL checkpointed) and kept in the backups folder first.
    ///
    /// Idempotent: a file whose link is already gone is left untouched, and the
    /// call succeeds (a second confirm, or a legacy file the user never meant to
    /// convert).
    ///
    /// The refusal and the write share ONE `project` acquisition, for the same
    /// reason `delete_project`'s check and teardown do. Asking
    /// `open_project_path` (which releases the lock) and only then writing is a
    /// TOCTOU against load finalization: a load of THIS path finishing in the
    /// gap makes it the open project - gates already derived as remote - and the
    /// link then vanishes from underneath a live remote session, leaving a gate
    /// and possibly an acquired server mutex with no link left to release or
    /// push through. Every installer of a file-backed project finalizes under
    /// this same lock, so holding it here orders this command strictly before
    /// such a load (we refuse nothing, and the load then owns a file with its
    /// link already gone - an ordinary local project) or strictly after it (we
    /// see it open and refuse).
    ///
    /// `expected` is the link the REFUSAL reported, and it is re-checked against
    /// the bytes the write replaces: the write is guarded by their fingerprint,
    /// so a file changed between the check and the write is refused rather than
    /// stripped. The prompt can sit on screen indefinitely, and a path is not a
    /// file: the `.stalx` there can be replaced, renamed over or restored from a
    /// backup in between. Stripping whatever now occupies the path would silently
    /// unmanage a project the user never saw a prompt about - possibly the
    /// canonical cache copy of something else, which is the one file this module
    /// exists to keep managed.
    pub fn speleodb_remove_link_at(
        &self,
        path: PathBuf,
        expected: SpeleoManagedFile,
    ) -> Result<(), SpeleoErrorDto> {
        let config = self.get_config();
        let open = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        // Read through the guard rather than `open_project_path`, which takes
        // the same lock and would deadlock here.
        // Resolved ONCE, and everything below - the checks and the write - is
        // about the file this names. Re-asking the original path later is a
        // TOCTOU with symlinks in it. Canonicalizing first leaves one resolution
        // for both, and the checks can no longer be pointed at a different file
        // than the write.
        let path = std::fs::canonicalize(&path).map_err(|e| {
            local_dto(SpeleoDbError::Io(format!(
                "cannot resolve {}: {e}",
                path.display()
            )))
        })?;
        if open
            .as_ref()
            .and_then(|project| project.file_path.as_deref())
            .is_some_and(|open| super::project_io::same_file(open, &path))
        {
            return Err(local_dto(SpeleoDbError::Io(
                "that file is the project currently open; detach it from SpeleoDB instead"
                    .to_owned(),
            )));
        }
        let (found, strip, fingerprint) =
            read_for_strip(self, &path, &config.closure_adjustment, &config.validation)
                .map_err(|e| local_dto(SpeleoDbError::Io(e)))?;
        // A link naming a DIFFERENT project is the case this exists for, and the
        // only one that refuses. NO link at all is still a success: the desired
        // end state is already there, nothing is unmanaged by saying so, and the
        // idempotency this command documents survives.
        let Some(link) = found else {
            return Ok(());
        };
        let same_project = link.project_id == expected.project_id
            && crate::speleodb::auth::normalize_endpoint(&link.endpoint)
                == crate::speleodb::auth::normalize_endpoint(&expected.endpoint);
        if !same_project {
            tracing::warn!(
                path = %path.display(),
                prompted_for = %expected.project_id,
                found = %link.project_id,
                purpose = "keep one local copy per SpeleoDB project",
                "Refusing to strip a link: the file at this path is a different \
                 managed project than the prompt was raised for"
            );
            return Err(local_dto(SpeleoDbError::Io(
                "that file is a different SpeleoDB project than the one this \
                 prompt was about; reopen it to see what it is now"
                    .to_owned(),
            )));
        }
        // Right project, and STILL the wrong file if this resolves to the
        // canonical copy - a path whose final component was replaced by a link
        // to the cache copy passes the identity check above on every field
        // (same project, same deployment) while the file underneath is the one
        // this module exists to keep managed. Asked of the RESOLVED path, which
        // is also the path the bytes were read from, so the answer describes the
        // file that is about to be written. `foreign_link_in` recognises the
        // same spelling at open time (`LinkedSpelling::Canonical`). No cache root
        // means no canonical slot to protect, which is the module's standing
        // degradation rule.
        if super::speleodb_local_state::cache_root().is_some_and(|root| {
            super::speleodb_local_state::is_the_cached_copy(&root, &link.project_id, &path)
        }) {
            tracing::warn!(
                path = %path.display(),
                project_id = %link.project_id,
                purpose = "keep one local copy per SpeleoDB project",
                "Refusing to strip a link: this path now resolves to the \
                 project's canonical cache copy"
            );
            return Err(local_dto(SpeleoDbError::Io(
                "that path now leads to this project's managed copy, which \
                 cannot be unlinked here; reopen it to see what it is now"
                    .to_owned(),
            )));
        }
        write_strip(self, &path, strip, &fingerprint)
            .map_err(|e| local_dto(SpeleoDbError::Io(e)))?;
        drop(open);
        tracing::info!(
            path = %path.display(),
            purpose = "keep one local copy per SpeleoDB project",
            "Removed the SpeleoDB link from a foreign copy"
        );
        Ok(())
    }
}

#[cfg(test)]
#[expect(
    clippy::expect_used,
    reason = "unit test fixtures fail loudly on setup errors"
)]
mod tests {
    use super::super::stalx_fixtures::{
        legacy_linked_project, link_on_disk, write_legacy_link_only, write_v2,
    };
    use super::*;

    const ID: &str = "11111111-1111-1111-1111-111111111111";
    const OTHER_ID: &str = "22222222-2222-2222-2222-222222222222";

    /// The link every fixture here carries, naming `project_id`.
    fn linked(project_id: &str) -> SpeleoLink {
        SpeleoLink {
            endpoint: "http://x/".to_owned(),
            project_id: project_id.to_owned(),
            project_name: "Linked".to_owned(),
            base_commit_sha: Some("abc123".to_owned()),
            has_unpushed_edits: false,
            last_edit_at: None,
            last_verify_at: None,
            // [#303] NULL exercises the legacy initialization path.
            undo_mode: None,
        }
    }

    /// Write a linked version 2 `.stalx` at `path` whose link names `project_id`.
    fn seed_linked(path: &Path, project_id: &str) {
        write_v2(path, "Linked", Some(&linked(project_id)));
    }

    /// The refusal payload a prompt for `project_id` at `path` would carry -
    /// what the strip command re-checks the file against.
    fn prompted_for(path: &Path, project_id: &str) -> SpeleoManagedFile {
        SpeleoManagedFile {
            path: path.display().to_string(),
            project_id: project_id.to_owned(),
            project_name: "Linked".to_owned(),
            endpoint: "http://x/".to_owned(),
            can_open_remote: true,
        }
    }

    /// The refusal payload, or `None` when the probe accepted the file (under
    /// either spelling).
    fn refusal(spelling: LinkedSpelling) -> Option<SpeleoManagedFile> {
        match spelling {
            LinkedSpelling::Foreign(managed) => Some(managed),
            LinkedSpelling::AsSpelled | LinkedSpelling::Canonical(_) => None,
        }
    }

    /// Whether the probe accepted the file under the spelling it was given.
    fn accepted_as_spelled(spelling: &LinkedSpelling) -> bool {
        matches!(spelling, LinkedSpelling::AsSpelled)
    }

    /// Backdate the schema version recorded in `path`, so that a migration run
    /// against it would be observable.
    fn set_user_version(path: &Path, version: u32) {
        let conn = rusqlite::Connection::open(path).expect("open to backdate the schema");
        conn.pragma_update(None, "user_version", version)
            .expect("set user_version");
    }

    /// The schema version recorded in `path`.
    fn user_version(path: &Path) -> u32 {
        let conn = rusqlite::Connection::open(path).expect("open to read the schema version");
        conn.query_row("PRAGMA user_version", [], |row| row.get(0))
            .expect("read user_version")
    }

    /// The rollback journal SQLite keeps beside `path` mid-transaction.
    fn journal_of(path: &Path) -> PathBuf {
        let mut name = path.as_os_str().to_owned();
        name.push("-journal");
        PathBuf::from(name)
    }

    /// Copy `src` to a new path WITH a live, HOT rollback journal - what a kill
    /// or a power loss mid-write leaves behind.
    ///
    /// Dirtying a page is not enough. SQLite writes the journal header's magic
    /// as ZEROES until it is about to modify the database file itself, exactly
    /// so that a crash before that point leaves a journal nothing needs to roll
    /// back. The magic goes in when the page cache SPILLS, which is what a tiny
    /// `cache_size` plus a few hundred rows forces here. Only then does a copy
    /// of the pair reproduce the state the fix is about: the database and its
    /// journal are copied while both are live, and the original is rolled back
    /// afterwards, so the copy is left holding a hot journal and nobody's lock.
    fn copy_with_a_hot_journal(src: &Path, dest: &Path) {
        let conn = rusqlite::Connection::open(src).expect("open the source directly");
        conn.execute_batch("PRAGMA cache_size = 2; BEGIN IMMEDIATE; CREATE TABLE dirty (x);")
            .expect("open a write transaction");
        {
            let mut insert = conn
                .prepare("INSERT INTO dirty VALUES (?1)")
                .expect("prepare");
            let filler = "x".repeat(400);
            for _ in 0..500 {
                insert
                    .execute([&filler])
                    .expect("fill until the cache spills");
            }
        }
        std::fs::copy(src, dest).expect("copy the database mid-transaction");
        std::fs::copy(journal_of(src), journal_of(dest)).expect("copy its live journal");
        conn.execute_batch("ROLLBACK;")
            .expect("roll the original back");
    }

    #[test]
    fn a_linked_stalx_outside_the_cache_is_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let foreign = temp.path().join("elsewhere").join("copy.stalx");
        seed_linked(&foreign, ID);

        let managed = refusal(foreign_link_in(Some(&root), &foreign))
            .expect("a foreign linked file is refused");
        assert_eq!(managed.path, foreign.display().to_string());
        assert_eq!(managed.project_id, ID);
        assert_eq!(managed.project_name, "Linked");
        assert_eq!(managed.endpoint, "http://x/");
        assert!(managed.can_open_remote, "a valid id can be opened remotely");
    }

    #[test]
    fn a_dropped_display_value_does_not_hide_a_foreign_link() {
        let temp = tempfile::TempDir::new().expect("temp");
        let foreign = temp.path().join("copy.stalx");
        seed_linked(&foreign, ID);
        let text = std::fs::read_to_string(&foreign)
            .expect("linked file")
            .replacen(r#""local":{"#, r#""local":{"display":{"showGrid":1},"#, 1);
        assert!(text.contains(r#""showGrid":1"#));
        std::fs::write(&foreign, &text).expect("write preferences");
        let decoded = stalx_v2::decode(text.as_bytes(), &DecodeOptions::default()).expect("opens");
        assert_eq!(decoded.extras.speleodb.expect("link").project_id, ID);
        let managed = refusal(foreign_link_in(Some(temp.path()), &foreign)).expect("refused");
        assert_eq!(managed.project_id, ID);
    }

    /// The read-only probe is not the last word on whether a LEGACY file is a
    /// second managed copy, because it fails in a state where the file is about
    /// to open perfectly well: a hot rollback journal defeats
    /// `SQLITE_OPEN_READ_ONLY` (`SQLITE_READONLY_ROLLBACK`) while the legacy open
    /// a few lines later rolls it back (on its private copy) and succeeds.
    /// Reading that miss as "cannot become a second usable copy" waved a foreign
    /// linked file straight through the one guard that exists to stop it.
    #[test]
    fn a_legacy_foreign_copy_is_refused_even_when_only_a_read_write_open_can_read_it() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let foreign = temp.path().join("elsewhere").join("copy.stalx");
        write_legacy_link_only(&foreign, &linked(ID));

        // An OLD file, so a migration would be visible.
        set_user_version(&foreign, 1);
        let hot = temp.path().join("elsewhere").join("hot.stalx");
        copy_with_a_hot_journal(&foreign, &hot);

        assert!(
            crate::persistence::legacy_link::read_link(
                &hot,
                &crate::persistence::legacy_link::ReadOptions::default()
            )
            .is_err(),
            "precondition: a read-only connection cannot roll back a hot journal"
        );

        let managed = refusal(foreign_link_in(Some(&root), &hot))
            .expect("an unreadable-to-read-only foreign copy is still a foreign copy");
        assert_eq!(managed.project_id, ID);
        assert_eq!(
            user_version(&hot),
            1,
            "and the refused file was NOT migrated: the probe may recover the \
             journal, because that is the only way to read what the file \
             committed and the next open would do it anyway, but it must not \
             rewrite a schema - the user has not even answered the prompt yet"
        );
    }

    /// The bug the switch fixed: the probe read SQLite only, so a version 2
    /// copy of a managed project read as unlinked and opened as a second copy.
    #[test]
    fn a_version_2_foreign_copy_is_refused_and_a_legacy_one_too() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let v2 = temp.path().join("v2.stalx");
        seed_linked(&v2, ID);
        assert_eq!(
            stalx_v2::sniff(&std::fs::read(&v2).expect("bytes")),
            stalx_v2::Format::V2
        );
        assert!(refusal(foreign_link_in(Some(&root), &v2)).is_some());
        let legacy = temp.path().join("legacy.stalx");
        write_legacy_link_only(&legacy, &linked(ID));
        assert!(refusal(foreign_link_in(Some(&root), &legacy)).is_some());
    }

    /// ...but a file NOTHING can read is still left to the open that follows,
    /// which reports CORRUPT/DATABASE and routes to the recovery UI - better
    /// than a "managed by SpeleoDB (project unknown)" prompt for a file that
    /// does not open at all.
    #[test]
    fn a_file_neither_open_can_read_is_left_to_the_load_to_report() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let garbage = temp.path().join("not-a-database.stalx");
        std::fs::write(&garbage, b"this is not sqlite").expect("write garbage");

        assert!(
            accepted_as_spelled(&foreign_link_in(Some(&root), &garbage)),
            "nothing can read a link row out of it, and the open right after \
             reports the real problem"
        );
    }

    #[test]
    fn the_canonical_cache_copy_is_not_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let cached = super::super::speleodb_local_state::cache_path_in(root, ID);
        seed_linked(&cached, ID);

        assert!(
            accepted_as_spelled(&foreign_link_in(Some(root), &cached)),
            "the cache copy is the canonical home and opens normally"
        );
    }

    #[test]
    fn an_alias_spelling_of_the_canonical_copy_is_not_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        let cached = super::super::speleodb_local_state::cache_path_in(root, ID);
        seed_linked(&cached, ID);

        // The same file reached through a `..` segment: literal comparison says
        // "different path", `same_file` canonicalization says "same file".
        let dir = cached.parent().expect("parent");
        let aliased = dir.join("..").join(ID).join("project.stalx");
        assert!(
            accepted_as_spelled(&foreign_link_in(Some(root), &aliased)),
            "an alias spelling of the cache path is still the cache copy"
        );

        #[cfg(unix)]
        {
            // The cache root reached through a symlink is still the same file -
            // and is left AS SPELLED, unlike a symlinked final component: a
            // rename resolves the directory link and still lands on the real
            // entry in the real directory, so nothing here needs rewriting.
            let sym_root = temp.path().join("sym-root");
            std::os::unix::fs::symlink(root, &sym_root).expect("symlink");
            let through_symlink = super::super::speleodb_local_state::cache_path_in(&sym_root, ID);
            assert!(
                accepted_as_spelled(&foreign_link_in(Some(root), &through_symlink)),
                "the cache copy through a symlinked root is still the cache copy"
            );
        }
    }

    /// A symlink to the cache copy is the cache copy to READ, and the probe used
    /// to stop there and accept the link's own name. Saving through that name is
    /// what breaks: the save writes a temp sibling and renames it over the
    /// destination, so the rename replaces the SYMLINK ENTRY with a regular file.
    /// The real cached copy is then stale forever and a second linked `.stalx`
    /// exists wherever the link lived - two local copies of one remote project,
    /// which is precisely what this module exists to prevent.
    #[cfg(unix)]
    #[test]
    fn a_symlink_to_the_cache_copy_opens_the_real_cache_path_instead() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let cached = super::super::speleodb_local_state::cache_path_in(&root, ID);
        seed_linked(&cached, ID);

        let alias = temp.path().join("my-project.stalx");
        std::os::unix::fs::symlink(&cached, &alias).expect("symlink");

        let spelling = foreign_link_in(Some(&root), &alias);
        assert!(
            matches!(&spelling, LinkedSpelling::Canonical(real) if real == &cached),
            "the load must be redirected to the real cache path, not the link: {spelling:?}"
        );
    }

    /// The same rewrite when the CACHE SLOT ITSELF is the symlink (the user
    /// pointed it at a file of their own). The canonical path is the slot, so the
    /// answer is the path we were given - and the first save materialises the real
    /// file in the slot, exactly as a pull's atomic replace would. The old target
    /// is then an ordinary foreign copy, refused by this same probe.
    #[cfg(unix)]
    #[test]
    fn a_symlinked_cache_slot_still_resolves_to_the_canonical_path() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let cached = super::super::speleodb_local_state::cache_path_in(&root, ID);
        let elsewhere = temp.path().join("elsewhere").join("real.stalx");
        seed_linked(&elsewhere, ID);
        std::fs::create_dir_all(cached.parent().expect("parent")).expect("mkdir");
        std::os::unix::fs::symlink(&elsewhere, &cached).expect("symlink");

        let spelling = foreign_link_in(Some(&root), &cached);
        assert!(
            matches!(&spelling, LinkedSpelling::Canonical(real) if real == &cached),
            "the canonical slot is the canonical path even when it is a link: {spelling:?}"
        );
    }

    /// The redirect is for the CACHE COPY only: a link that points at some other
    /// linked `.stalx` is still a second local copy, and is still refused - under
    /// the name the user asked for, so the prompt names the file they picked.
    #[cfg(unix)]
    #[test]
    fn a_symlink_to_a_foreign_linked_file_is_still_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let foreign = temp.path().join("elsewhere").join("copy.stalx");
        seed_linked(&foreign, ID);

        let alias = temp.path().join("my-project.stalx");
        std::os::unix::fs::symlink(&foreign, &alias).expect("symlink");

        let managed = refusal(foreign_link_in(Some(&root), &alias))
            .expect("a symlink to a foreign copy is still a second local copy");
        assert_eq!(
            managed.path,
            alias.display().to_string(),
            "the refusal names the file the user asked for"
        );
        assert_eq!(managed.project_id, ID);
    }

    #[test]
    fn a_copy_in_the_wrong_project_folder_is_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path();
        // Sitting at OTHER_ID's slot while its link claims ID: inside the cache
        // tree, but NOT the canonical home of the project it names.
        let misfiled = super::super::speleodb_local_state::cache_path_in(root, OTHER_ID);
        seed_linked(&misfiled, ID);

        let managed = refusal(foreign_link_in(Some(root), &misfiled))
            .expect("a copy in another project's cache slot is refused");
        assert_eq!(managed.project_id, ID);
    }

    #[test]
    fn an_unlinked_stalx_is_not_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let plain = temp.path().join("plain.stalx");
        write_v2(&plain, "Plain", None);

        assert!(
            accepted_as_spelled(&foreign_link_in(Some(temp.path()), &plain)),
            "an unmanaged project opens normally from anywhere"
        );
    }

    #[test]
    fn an_unreadable_file_is_refused_by_nothing_so_the_load_can_report_it() {
        let temp = tempfile::TempDir::new().expect("temp");
        let junk = temp.path().join("junk.stalx");
        std::fs::write(&junk, b"not a database at all").expect("write junk");

        // The read really does fail on this input - and the probe still does
        // not refuse: the full open right after it reports CORRUPT through the
        // existing recovery UI, which is the better surface for this file.
        assert!(
            accepted_as_spelled(&foreign_link_in(Some(temp.path()), &junk)),
            "an unreadable file is the corruption path's problem, not this probe's"
        );
    }

    #[test]
    fn a_non_uuid_project_id_is_refused_with_the_remote_action_withheld() {
        let temp = tempfile::TempDir::new().expect("temp");
        let foreign = temp.path().join("bad-id.stalx");
        seed_linked(&foreign, "../../../etc/passwd");

        let managed = refusal(foreign_link_in(Some(temp.path()), &foreign))
            .expect("a linked file with an unusable id is still refused");
        assert!(
            !managed.can_open_remote,
            "an id that fails validation must never become a cache path or a route"
        );
        assert_eq!(managed.project_id, "../../../etc/passwd");
    }

    /// The shape that would let a crafted link id through: an id like
    /// `../outside` makes the cache slot it names resolve to the crafted file
    /// itself, so the identity probe alone would call the file the canonical copy
    /// and the load would open it - after which every write the app makes under
    /// "the project's cache path" (the push snapshot, a pull, a revision restore)
    /// would follow the id out of the cache. The UUID check in front of the
    /// identity probe is what refuses it (and `speleodb_cache_path` validates the
    /// id again, for a caller that skips the load).
    #[test]
    fn a_crafted_id_whose_cache_slot_is_the_file_itself_is_still_refused() {
        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache").join("speleodb");
        std::fs::create_dir_all(&root).expect("cache root");
        for crafted_id in ["../outside", "../../speleodb-escape"] {
            let crafted = super::super::speleodb_local_state::cache_path_in(&root, crafted_id);
            seed_linked(&crafted, crafted_id);
            assert!(
                super::super::speleodb_local_state::is_the_cached_copy(&root, crafted_id, &crafted),
                "the fixture: the slot the id names IS this file"
            );

            let managed = refusal(foreign_link_in(Some(&root), &crafted))
                .expect("a linked file whose id is not a UUID is refused, wherever it sits");
            assert!(!managed.can_open_remote, "{crafted_id}");
            assert_eq!(managed.project_id, crafted_id);
        }
    }

    #[test]
    fn no_cache_root_refuses_nothing() {
        let temp = tempfile::TempDir::new().expect("temp");
        let foreign = temp.path().join("copy.stalx");
        seed_linked(&foreign, ID);

        assert!(
            accepted_as_spelled(&foreign_link_in(None, &foreign)),
            "with no cache directory there is no canonical slot to conflict with"
        );
    }

    #[test]
    fn remove_link_at_clears_the_link_and_leaves_the_project_readable() {
        let temp = tempfile::TempDir::new().expect("temp");
        let foreign = temp.path().join("copy.stalx");
        seed_linked(&foreign, ID);
        let state = AppState::new().expect("state");

        state
            .speleodb_remove_link_at(foreign.clone(), prompted_for(&foreign, ID))
            .expect("removing the link from a closed foreign copy succeeds");

        assert_eq!(link_on_disk(&foreign), None, "the link is gone");
        let bytes = std::fs::read(&foreign).expect("bytes");
        let decoded = stalx_v2::decode(&bytes, &DecodeOptions::default())
            .expect("the stripped file still decodes");
        assert_eq!(
            decoded.project.name, "Linked",
            "the project data is untouched"
        );
        assert!(decoded.extras.speleodb.is_none());
        assert!(
            decoded.extras.local.speleodb.is_empty(),
            "and no SpeleoDB sync state is left behind"
        );

        // Idempotent: a second removal (nothing left to remove) still succeeds
        // and writes nothing.
        state
            .speleodb_remove_link_at(foreign.clone(), prompted_for(&foreign, ID))
            .expect("a second removal is a harmless no-op");
        assert_eq!(std::fs::read(&foreign).expect("bytes"), bytes);
    }

    /// A legacy foreign copy is upgraded by the strip, as by its first save: the
    /// SQLite original is kept in the backups folder and the file reopens as a
    /// plain version 2 project. A legacy file with no link is never converted.
    #[test]
    fn remove_link_at_upgrades_a_legacy_copy_and_keeps_its_original() {
        crate::app_dirs::init_for_test();
        crate::test_helpers::with_isolated_config(|| {
            let temp = tempfile::TempDir::new().expect("temp");
            let foreign = legacy_linked_project(&temp.path().join("old.stalx"), Some(&linked(ID)));
            let original = std::fs::read(&foreign).expect("bytes");
            let state = AppState::new().expect("state");

            state
                .speleodb_remove_link_at(foreign.clone(), prompted_for(&foreign, ID))
                .expect("a legacy foreign copy strips");

            let upgraded = std::fs::read(&foreign).expect("bytes");
            assert_eq!(
                stalx_v2::sniff(&upgraded),
                stalx_v2::Format::V2,
                "the strip upgraded it"
            );
            assert_eq!(link_on_disk(&foreign), None, "without the link");
            let backups = super::super::project_io::upgrade_backup_dir().expect("backups");
            let kept = std::fs::read_dir(&backups)
                .expect("backups folder")
                .filter_map(Result::ok)
                .any(|e| std::fs::read(e.path()).ok().as_deref() == Some(original.as_slice()));
            assert!(kept, "the SQLite original is kept in {}", backups.display());
            assert!(state.open_project(foreign).success, "and it opens");
            assert!(state.speleo_link().is_none(), "as a local project");

            let plain = legacy_linked_project(&temp.path().join("plain.stalx"), None);
            let before = std::fs::read(&plain).expect("bytes");
            state
                .speleodb_remove_link_at(plain.clone(), prompted_for(&plain, ID))
                .expect("nothing to strip is a success");
            assert_eq!(
                std::fs::read(&plain).expect("bytes"),
                before,
                "an unlinked legacy file is not converted"
            );
        });
    }

    #[test]
    fn remove_link_at_refuses_a_file_that_is_no_longer_the_one_the_prompt_named() {
        // Round 11: the prompt can sit on screen indefinitely, and a path is not
        // a file. If the `.stalx` there is replaced meanwhile - restored from a
        // backup, renamed over, or simply a different managed project - then
        // confirming the prompt would strip a link the user was never asked
        // about, up to and including another project's canonical cache copy.
        let temp = tempfile::TempDir::new().expect("temp");
        let state = AppState::new().expect("state");
        let path = temp.path().join("copy.stalx");
        seed_linked(&path, ID);
        let prompted = prompted_for(&path, ID);

        // Same path, DIFFERENT project now.
        seed_linked(&path, OTHER_ID);
        state
            .speleodb_remove_link_at(path.clone(), prompted.clone())
            .expect_err("the file at that path is not the one the prompt was about");
        assert!(link_on_disk(&path).is_some(), "and its link is untouched");

        // The file the prompt WAS about still strips.
        seed_linked(&path, ID);
        state
            .speleodb_remove_link_at(path.clone(), prompted)
            .expect("the expected file strips as before");
        assert!(link_on_disk(&path).is_none(), "its link is gone");
    }

    /// Round 12: the identity re-check passes on every field when the path is
    /// replaced by a symlink to the SAME project's canonical cache copy - same
    /// project, same deployment - while the handle underneath is the one file
    /// this module exists to keep managed. `same_file` follows symlinks, so
    /// stripping there would unmanage the canonical copy itself.
    ///
    /// Needs the production cache root to be resolvable, which is what
    /// `init_for_test` latches; the module's other tests deliberately avoid it
    /// (it is a process-global `OnceLock`), so this one asks the predicate the
    /// production code asks and skips when no root is available.
    #[cfg(unix)]
    #[test]
    fn remove_link_at_refuses_a_path_that_now_resolves_to_the_canonical_copy() {
        let Some(root) = super::super::speleodb_local_state::cache_root() else {
            // No app dirs in this process: there is no canonical slot to
            // protect, which is the same degradation the production path takes.
            return;
        };
        let temp = tempfile::TempDir::new().expect("temp");
        let state = AppState::new().expect("state");
        let cached = super::super::speleodb_local_state::cache_path_in(&root, ID);
        seed_linked(&cached, ID);

        // The prompt was raised for a foreign copy; the path is then replaced by
        // a link to the canonical one.
        let foreign = temp.path().join("copy.stalx");
        std::os::unix::fs::symlink(&cached, &foreign).expect("symlink");

        state
            .speleodb_remove_link_at(foreign.clone(), prompted_for(&foreign, ID))
            .expect_err("the canonical copy must not be unlinked through an alias");
        assert!(
            link_on_disk(&cached).is_some(),
            "the canonical copy keeps its link"
        );
        let _ = std::fs::remove_file(&cached);
    }

    #[test]
    fn remove_link_at_refuses_the_open_project() {
        let temp = tempfile::TempDir::new().expect("temp");
        let open_path = temp.path().join("open.stalx");
        seed_linked(&open_path, ID);
        let state = AppState::new().expect("state");
        assert!(
            state.open_project(open_path.clone()).success,
            "fixture opens"
        );

        state
            .speleodb_remove_link_at(open_path.clone(), prompted_for(&open_path, ID))
            .expect_err("the open project must detach via speleodb_unlink instead");

        assert!(
            link_on_disk(&open_path).is_some(),
            "the refusal must not have touched the link"
        );
    }

    #[test]
    fn remove_link_at_reports_a_file_that_is_not_a_project() {
        let temp = tempfile::TempDir::new().expect("temp");
        let junk = temp.path().join("junk.stalx");
        std::fs::write(&junk, b"not a database at all").expect("write junk");
        let state = AppState::new().expect("state");

        state
            .speleodb_remove_link_at(junk.clone(), prompted_for(&junk, ID))
            .expect_err("a file that is not a Stalagmight project is reported, not half-edited");
    }

    #[test]
    fn the_production_load_refuses_a_managed_file_before_it_reads_the_project() {
        // Guarded by ORDER in the source, the `the_pull_runs_the_local_guard_
        // before_it_downloads_the_dump` idiom: a behavioural version would need a
        // Wry AppHandle (`do_load_project_full` hard-requires one), which no unit
        // test has. The ordering is what matters - the probe must run before
        // the full read (a version 2 decode, or a legacy file's migration).
        let src = include_str!("project_load.rs");
        let fn_body = |name: &str| {
            let start = src.find(name).expect("the production load is present");
            let body = &src[start..];
            &body[..body.find("\n    }\n").expect("fn body terminates")]
        };
        assert!(
            fn_body("fn do_load_project_full(").contains("self.load_full("),
            "the production load runs `load_full`"
        );
        assert!(
            fn_body("fn do_load_project_full_binary(").contains("self.load_full("),
            "the binary production load runs `load_full`"
        );
        assert!(
            fn_body("fn do_reload_project_full_binary(").contains("self.load_full("),
            "the binary reload runs `load_full`"
        );
        let body = fn_body("fn load_full(");
        let probe = body
            .find("self.foreign_link(")
            .expect("the production load must run the canonical-storage probe");
        // The read happens in `load_full_once`, which `load_full` calls (again
        // when the file changed before the commit).
        let open = body
            .find("self.load_full_once(")
            .expect("the production load reads the project file through load_full_once");
        assert!(
            fn_body("fn load_full_once(").contains("self.read_project_file("),
            "load_full_once reads the project file"
        );
        assert!(
            probe < open,
            "the canonical-storage refusal must run BEFORE the project is read, not after it"
        );
    }

    #[cfg(unix)]
    #[test]
    fn wal_committed_speleo_link_opened_via_symlink_outside_cache_is_refused() {
        struct NullSink;
        impl crate::core::events::EventSink for NullSink {
            fn emit(&self, _event: &str, _payload: serde_json::Value) {}
            fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
                false
            }
        }

        let temp = tempfile::TempDir::new().expect("temp");
        let cache = temp.path().join("cache");
        let real_dir = temp.path().join("real");
        let alias_dir = temp.path().join("alias");
        std::fs::create_dir_all(&cache).expect("cache dir");
        std::fs::create_dir_all(&real_dir).expect("real dir");
        std::fs::create_dir_all(&alias_dir).expect("alias dir");
        let _root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);

        let real = real_dir.join("cave.stalx");
        legacy_linked_project(&real, None);
        let conn = rusqlite::Connection::open(&real).expect("open legacy");
        conn.execute_batch(&format!(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             INSERT INTO speleo_link (id, endpoint, project_id, project_name, base_commit_sha, has_unpushed_edits)
             VALUES (1, 'https://sdb.example/', '{ID}', 'WAL Managed', 'abc123', 0);"
        ))
        .expect("commit link in wal");
        conn.set_db_config(
            rusqlite::config::DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE,
            true,
        )
        .expect("leave link only in wal");
        drop(conn);

        let alias = alias_dir.join("outside.stalx");
        std::os::unix::fs::symlink(&real, &alias).expect("symlink");

        let state = AppState::new().expect("state");
        state.set_event_sink(std::sync::Arc::new(NullSink));
        let err = state
            .do_load_project_full(alias)
            .err()
            .expect("foreign wal link via symlink must be refused");
        assert_eq!(err.code, "SPELEODB_MANAGED");
        assert_eq!(err.speleodb_managed.expect("managed").project_id, ID);
        assert!(!state.has_open_project());
    }

    #[cfg(unix)]
    #[test]
    fn write_strip_under_cache_root_tightens_parent_mode_and_refuses_symlink_dir() {
        use std::os::unix::fs::PermissionsExt as _;

        let temp = tempfile::TempDir::new().expect("temp");
        let cache = temp.path().join("cache");
        let subdir = cache.join("sub");
        std::fs::create_dir_all(&subdir).expect("cache subdir");
        std::fs::set_permissions(&subdir, std::fs::Permissions::from_mode(0o755))
            .expect("loosen mode");
        let _root = super::super::speleodb_local_state::TestCacheRoot::set(&cache);

        let file = subdir.join("project.stalx");
        seed_linked(&file, ID);
        let state = AppState::new().expect("state");
        state
            .speleodb_remove_link_at(file.clone(), prompted_for(&file, ID))
            .expect("strip link inside cache");
        assert_eq!(
            std::fs::symlink_metadata(&subdir)
                .expect("subdir meta")
                .permissions()
                .mode()
                & 0o777,
            0o700,
            "write_strip must tighten cache parent dir to 0o700"
        );
        assert_eq!(
            std::fs::symlink_metadata(&file)
                .expect("file meta")
                .permissions()
                .mode()
                & 0o777,
            0o600
        );

        let real_sub = cache.join("real-sub");
        std::fs::create_dir_all(&real_sub).expect("real subdir");
        std::fs::set_permissions(&real_sub, std::fs::Permissions::from_mode(0o755))
            .expect("loosen real subdir mode");
        let linked_sub = cache.join("linked-sub");
        std::os::unix::fs::symlink(&real_sub, &linked_sub).expect("symlink dir");
        let via_link = linked_sub.join("project.stalx");
        seed_linked(&via_link, ID);
        let config = state.get_config();
        let (_, strip, fp) = read_for_strip(
            &state,
            &via_link,
            &config.closure_adjustment,
            &config.validation,
        )
        .expect("read for strip");
        let err = write_strip(&state, &via_link, strip, &fp)
            .expect_err("symlinked parent dir inside cache must be refused by write_strip");
        assert!(!err.is_empty());
        assert_eq!(
            std::fs::symlink_metadata(&real_sub)
                .expect("real_sub meta")
                .permissions()
                .mode()
                & 0o777,
            0o755,
            "symlink target directory permissions must remain unchanged"
        );
    }

    #[test]
    fn foreign_link_uses_prefix_probe_without_full_body_settlement() {
        use super::super::speleodb_base_survey::whole_reads;

        let temp = tempfile::TempDir::new().expect("temp");
        let root = temp.path().join("cache");
        let foreign = temp
            .path()
            .join("elsewhere")
            .join("dirty-with-digest.stalx");
        let mut dirty_link = linked(ID);
        dirty_link.has_unpushed_edits = true;
        dirty_link.last_edit_at = Some("2026-11-09T10:00:00Z".to_owned());
        write_v2(&foreign, "Linked", Some(&dirty_link));

        // Stamp a vouched base_survey digest so `probe_settled` would read the
        // entire file body to settle the mark, whereas `foreign_link_in` must
        // stay prefix-only.
        let bytes = std::fs::read(&foreign).expect("read");
        let mut decoded = stalx_v2::decode(&bytes, &DecodeOptions::default()).expect("decode");
        let digest = stalx_v2::survey_digest(&bytes, "abc123").expect("digest");
        decoded.extras.local.speleodb.base_survey = Some(digest);
        decoded.extras.local.speleodb.base_survey_edit = decoded.extras.local.speleodb.last_edit_at;
        let rewritten = stalx_v2::rewrite_local(&bytes, &decoded.extras).expect("rewrite");
        std::fs::write(&foreign, rewritten).expect("write");

        let before = whole_reads();
        let managed = refusal(foreign_link_in(Some(&root), &foreign))
            .expect("foreign linked copy must still be refused");
        assert_eq!(managed.project_id, ID);
        assert_eq!(
            whole_reads() - before,
            0,
            "foreign_link_in must not read the whole file body to settle unpushed marks"
        );
    }
}
