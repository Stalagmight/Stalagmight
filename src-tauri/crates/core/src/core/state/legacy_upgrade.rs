//! The first version 2 write over a legacy (SQLite) `.stalx` (plan 7.2.10):
//! the original is made whole, kept in the app-data backups folder, and only
//! then replaced. Every write over a legacy file whose survey exists only on
//! this computer goes through [`upgrade`]: the first save of an opened one, a
//! Recents rename and a SpeleoDB link strip of a closed one, and a Save As or
//! Save a Copy onto one (the 0.6.0 file it replaces is kept like any other
//! original).
//!
//! One write over a legacy file does not: installing a SpeleoDB download
//! over a 0.6.0 copy in the pull cache
//! keeps no backup. That copy's data is on the server
//! (the local-edits guard ran first, or the user chose to discard its
//! changes); its SQLite sidecars are set aside and removed with it.
//!
//! A legacy file is not always one file (`persistence::legacy_settle`). Beside
//! a file an old build was killed writing sits a HOT `-journal`, and only the
//! pair is the survey 0.6.0 committed; beside a file in WAL mode a `-wal` may
//! hold its newest commits. SQLite finds them by NAME, so the JSON file must
//! never appear beside one (an old build opening it would roll the journal's
//! pages into it), and the original must never lose one while it still needs
//! it (the file alone opens as another survey). Hence the order, chosen so that
//! a kill between any two steps leaves the project's path holding either the
//! survey the user had or the complete version 2 file:
//!
//! 1. Check the original and its sidecars against the open snapshot.
//! 2. Settle any hot journal or WAL on a private copy.
//! 3. Sync a self-contained backup and its directory before touching the original.
//! 4. Install the settled original, then park and recheck its sidecars. A
//!    crash leaves either the original pair or a complete database beside
//!    its own replayable pages.
//! 5. Write version 2 guarded by the settled file.
//!
//! A step that fails leaves the original whole (settled, or as it was), and a
//! write that fails removes the copy step 3 kept (never one an earlier upgrade
//! kept) while the original still holds the same bytes, so a save retried on
//! a read-only folder does not fill the backups folder. Settling replaces the
//! file by a rename, so it needs what the version 2 write needs (a writable
//! folder) and nothing more: on Unix a write-protected legacy file upgrades as
//! an ordinary one does and keeps its permission bits. On Windows a rename
//! cannot replace a read-only file, so the upgrade of one is refused like its
//! version 2 write, and nothing is left beside it (the staged copy is never
//! made read-only).

use std::fmt;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use crate::persistence::legacy_copy::{PrivateCopy, SidecarSnapshot};
use crate::persistence::legacy_settle;
use crate::persistence::plnx::PlanUpgrade;
use crate::persistence::stalx_v2::{
    self, write_atomic_keeping_temps, Fingerprint, Format, Guard, Stage, WriteError,
    MAX_PROJECT_FILE_BYTES,
};

use super::project_restore::sync_dir;
use super::speleodb_sidecars::{has_hot_journal, sidecar_path, SetAsideSidecars};

/// Why an upgrade did not happen. The project's path still holds the survey it
/// held (see [`UpgradeFailure::settled`] for its bytes).
#[derive(Debug)]
pub(super) enum UpgradeError {
    /// The write, or the settled copy's rename, failed or was refused by the
    /// guard (`ExternallyModified`, `Exists`), as `write_atomic` reports it.
    Write(WriteError),
    /// The unfinished changes beside the original could not be folded in.
    Unfinished(String),
    /// The original could not be kept in the backups folder.
    Backup(String),
    Plans(String),
}

impl fmt::Display for UpgradeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Write(e) => write!(f, "{e}"),
            Self::Plans(e) => f.write_str(e),
            Self::Unfinished(e) => write!(
                f,
                "the original's unfinished changes could not be finished before the upgrade \
                 ({e})"
            ),
            Self::Backup(e) => write!(
                f,
                "the original could not be backed up before the upgrade ({e})"
            ),
        }
    }
}

impl From<WriteError> for UpgradeError {
    fn from(error: WriteError) -> Self {
        Self::Write(error)
    }
}

/// A failed [`upgrade`].
#[derive(Debug)]
pub(super) struct UpgradeFailure {
    pub(super) error: UpgradeError,
    /// A retry must expect the new main file and whichever sidecars we
    /// left beside it. Keep the known hashes so a later commit still conflicts.
    pub(super) settled: Option<Box<(Fingerprint, SidecarSnapshot)>>,
}

impl UpgradeFailure {
    const fn before_any_write(error: UpgradeError) -> Self {
        Self {
            error,
            settled: None,
        }
    }
}

/// Stage and verify the survey write before updating or backing up its plans.
/// A failed survey commit rolls back any plan changes made before the rename.
pub(super) fn write_with_plans(
    target: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
    private: bool,
    upgrade_plans: impl FnOnce() -> Result<Option<PlanUpgrade>, String>,
) -> Result<Fingerprint, UpgradeError> {
    stalx_v2::write_atomic_staged(
        target,
        bytes,
        guard,
        private,
        || upgrade_plans().map_err(UpgradeError::Plans),
        |plans, error| {
            if let Some(plans) = plans {
                if let Err(rollback) = plans.rollback() {
                    return UpgradeError::Plans(format!(
                        "Your survey edits were not saved ({error}). Could not restore the dive plans. {rollback:#}"
                    ));
                }
            }
            UpgradeError::Write(error)
        },
    )
}

/// Write `bytes` over an earlier version 2 file at `original`, keeping the
/// original in the backups folder first without comparing or removing stray
/// SQLite sidecars.
pub(super) fn upgrade_v2(
    original: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
    private: bool,
    upgrade_plans: impl FnOnce() -> Result<Option<PlanUpgrade>, String>,
) -> Result<Fingerprint, UpgradeFailure> {
    let before = UpgradeFailure::before_any_write;
    let metadata = std::fs::symlink_metadata(original);
    let len = metadata.as_ref().ok().map(std::fs::Metadata::len);
    let changed = || {
        UpgradeError::Write(WriteError::ExternallyModified {
            path: original.to_owned(),
            found_len: len,
        })
    };
    match guard {
        Guard::Expect(expected) | Guard::ExpectNofollow(expected) | Guard::Settled(expected)
            if len != Some(expected.len) || metadata.as_ref().is_ok_and(|m| !m.is_file()) =>
        {
            return Err(before(changed()));
        }
        Guard::Absent if metadata.is_ok() => {
            return Err(before(UpgradeError::Write(WriteError::Exists {
                path: original.to_owned(),
            })));
        }
        _ => {}
    }
    if let Err(error) = metadata {
        if error.kind() == std::io::ErrorKind::NotFound {
            return write_with_plans(original, bytes, guard, private, upgrade_plans)
                .map_err(before);
        }
        return Err(before(UpgradeError::Write(WriteError::Io {
            stage: Stage::Guard,
            path: original.to_owned(),
            error,
        })));
    }
    let whole =
        stalx_v2::read_capped_nofollow(original, MAX_PROJECT_FILE_BYTES).map_err(|error| {
            if error.kind() == std::io::ErrorKind::InvalidData {
                before(changed())
            } else {
                before(UpgradeError::Write(WriteError::Io {
                    stage: Stage::Guard,
                    path: original.to_owned(),
                    error,
                }))
            }
        })?;
    let held = Fingerprint::of(&whole, None);
    if let Guard::Expect(expected) | Guard::ExpectNofollow(expected) | Guard::Settled(expected) =
        guard
    {
        if !held.same_content(expected) {
            return Err(before(changed()));
        }
    }
    remove_leftovers(original);
    let backup = stage_backup(original, &whole).map_err(|e| before(UpgradeError::Backup(e)))?;
    let kept = backup
        .publish()
        .map_err(|e| before(UpgradeError::Backup(e)))?;
    let write_guard = match guard {
        Guard::Expect(_) | Guard::ExpectNofollow(_) | Guard::Settled(_) => {
            Guard::ExpectNofollow(&held)
        }
        other => other,
    };
    match write_with_plans(original, bytes, write_guard, private, upgrade_plans) {
        Ok(written) => {
            tracing::info!(
                path = ?original,
                backup = ?kept.path(),
                purpose = "upgrade an earlier version 2 file, keeping the original",
                "Upgraded an earlier version 2 project file"
            );
            Ok(written)
        }
        Err(e) => {
            if let Kept::New(kept) = kept {
                discard_backup_with_guard(&kept, original, Guard::ExpectNofollow(&held));
            }
            Err(before(e))
        }
    }
}

/// Write `bytes` (a version 2 file) over the legacy original at `original`,
/// keeping the original in the backups folder first; see the module docs for
/// the steps. `guard` is the write's: `Expect` the bytes the open read,
/// `Overwrite` what is there. Returns the fingerprint of what was written.
pub(super) fn upgrade(
    original: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
    sidecars_at_open: &SidecarSnapshot,
    private: bool,
    upgrade_plans: impl FnOnce() -> Result<Option<PlanUpgrade>, String>,
) -> Result<Fingerprint, UpgradeFailure> {
    let before = UpgradeFailure::before_any_write;
    let metadata = std::fs::symlink_metadata(original);
    let len = metadata.as_ref().ok().map(std::fs::Metadata::len);
    let changed = || {
        UpgradeError::Write(WriteError::ExternallyModified {
            path: original.to_owned(),
            found_len: len,
        })
    };
    let unfinished_error = |e| before(UpgradeError::Unfinished(e));
    match guard {
        Guard::Expect(expected) | Guard::ExpectNofollow(expected) | Guard::Settled(expected)
            if len != Some(expected.len)
                || metadata.as_ref().is_ok_and(|m| !m.is_file())
                || SidecarSnapshot::read(original, expected.len).as_ref().ok()
                    != Some(sidecars_at_open) =>
        {
            return Err(before(changed()));
        }
        Guard::Absent if metadata.is_ok() => {
            return Err(before(UpgradeError::Write(WriteError::Exists {
                path: original.to_owned(),
            })))
        }
        _ => {}
    }
    if let Err(error) = metadata {
        if error.kind() == std::io::ErrorKind::NotFound {
            if !legacy_settle::sidecars_absent(original) {
                return Err(before(changed()));
            }
            return write_with_plans(original, bytes, Guard::Absent, private, upgrade_plans)
                .map_err(before);
        }
        return Err(before(UpgradeError::Write(WriteError::Io {
            stage: Stage::Guard,
            path: original.to_owned(),
            error,
        })));
    }
    let copy = PrivateCopy::for_upgrade(original).map_err(unfinished_error)?;
    if let Guard::Expect(expected) | Guard::ExpectNofollow(expected) | Guard::Settled(expected) =
        guard
    {
        if !copy.main().same_content(expected) || copy.sidecar_snapshot() != *sidecars_at_open {
            return Err(before(changed()));
        }
    }
    remove_leftovers(original);
    let path = copy.path();
    let settle = unfinished(&path).is_some() && {
        use std::io::Read as _;
        let mut header = Vec::with_capacity(16);
        crate::persistence::open_regular_nofollow(&path)
            .and_then(|(file, _)| file.take(16).read_to_end(&mut header))
            .map_err(|e| unfinished_error(e.to_string()))?;
        stalx_v2::sniff(&header) == Format::Legacy
    };
    if settle {
        legacy_settle::settle(&path).map_err(|e| unfinished_error(format!("{e:#}")))?;
        kill_point(Step::Settled);
    }
    let whole = stalx_v2::read_capped(&path, MAX_PROJECT_FILE_BYTES)
        .map_err(|e| unfinished_error(e.to_string()))?;
    if !copy.source_unchanged() {
        return Err(before(changed()));
    }
    let backup = stage_backup(original, &whole).map_err(|e| before(UpgradeError::Backup(e)))?;
    let before_install = |error| before(UpgradeError::Write(error));
    let mut held = copy.main().clone();
    if settle {
        held = replace_original(original, &whole, &held, private, || copy.source_unchanged())
            .map_err(before_install)?;
    }
    kill_point(Step::BeforeSetAside);
    let parked = SetAsideSidecars::take_checked(original).map_err(|error| UpgradeFailure {
        error: UpgradeError::Write(WriteError::Io {
            stage: Stage::Rename,
            path: original.to_owned(),
            error,
        }),
        settled: settle.then(|| Box::new((held.clone(), copy.sidecar_snapshot()))),
    })?;
    let main_matches = Fingerprint::matches_path_nofollow(original, &held).unwrap_or(false);
    if !copy.sidecars_match(|suffix| parked.parked(original, suffix))
        || !main_matches
        || !legacy_settle::sidecars_absent(original)
    {
        parked.restore();
        return Err(UpgradeFailure {
            error: changed(),
            settled: (settle && main_matches).then(|| Box::new((held, copy.sidecar_snapshot()))),
        });
    }
    let removed = !parked.is_empty();
    parked.discard();
    if removed {
        kill_point(Step::SidecarRemoved);
    }
    let settled = (settle || removed).then(|| Box::new((held.clone(), SidecarSnapshot::default())));
    let kept = backup.publish().map_err(|e| UpgradeFailure {
        error: UpgradeError::Backup(e),
        settled: settled.clone(),
    })?;
    let write_guard = Guard::Settled(&held);
    match write_with_plans(original, bytes, write_guard, private, upgrade_plans) {
        Ok(written) => {
            tracing::info!(
                path = ?original,
                backup = ?kept.path(),
                settled = settled.is_some(),
                purpose = "upgrade a legacy file to version 2, keeping the original",
                "Upgraded a legacy project file to version 2"
            );
            Ok(written)
        }
        Err(e) => {
            if let Kept::New(kept) = kept {
                discard_backup(&kept, original, &held);
            }
            Err(UpgradeFailure { error: e, settled })
        }
    }
}

/// The sidecar that holds part of `db`'s committed state, if any: an armed
/// rollback journal, or a WAL with frames (SQLite reads a WAL beside any
/// non-empty database, whatever its header says).
pub(super) fn unfinished(db: &Path) -> Option<PathBuf> {
    if has_hot_journal(db) {
        return Some(sidecar_path(db, "-journal"));
    }
    let wal = sidecar_path(db, "-wal");
    std::fs::symlink_metadata(&wal)
        .is_ok_and(|m| m.len() > 0)
        .then_some(wal)
}

/// What the SQLite file `main` (read from `beside`) holds once the unfinished
/// changes in the sidecars beside `beside` are folded in, worked out on a
/// private copy as the frozen reader's open does. `beside` and its sidecars
/// are only read.
pub(super) fn settled_bytes(main: &[u8], beside: &Path) -> Result<Vec<u8>, String> {
    let dir = tempfile::Builder::new()
        .prefix("stalx-settle-")
        .tempdir()
        .map_err(|e| format!("could not create a private folder: {e}"))?;
    let copy = dir.path().join("project.stalx");
    std::fs::write(&copy, main).map_err(|e| format!("could not copy the file: {e}"))?;
    legacy_settle::copy_sidecars(beside, &copy, main.len() as u64, MAX_PROJECT_FILE_BYTES)
        .map_err(|e| e.to_string())?;
    legacy_settle::settle(&copy).map_err(|e| format!("{e:#}"))?;
    stalx_v2::read_capped(&copy, MAX_PROJECT_FILE_BYTES)
        .map_err(|e| format!("could not read the settled copy: {e}"))
}

/// Put `repaired`, a SQLite file, in the place of the legacy file `copy` was
/// taken of. `whole` is that file with its sidecars folded in.
///
/// In the order of [`upgrade`], so that a kill between any two steps leaves
/// either the survey that was there or the repaired one, never one beside the
/// other's journal. The sidecars are moved aside rather than removed, and looked
/// at again once SQLite can no longer find them: a program that commits to the
/// WAL meanwhile gets its file back, not a repair without its commit. The
/// failure's `settled` says whether the original was written.
pub(super) fn replace_legacy(
    original: &Path,
    whole: &[u8],
    copy: &PrivateCopy,
    repaired: &[u8],
) -> Result<(), UpgradeFailure> {
    let changed = || {
        UpgradeError::Write(WriteError::ExternallyModified {
            path: original.to_path_buf(),
            found_len: std::fs::symlink_metadata(original).ok().map(|m| m.len()),
        })
    };
    if !copy.source_unchanged() {
        return Err(UpgradeFailure::before_any_write(changed()));
    }
    let private = super::project_io::is_under_cache_root(original);
    if private {
        if let Some(parent) = original.parent().filter(|p| !p.as_os_str().is_empty()) {
            if let Err(error) = super::project_io::create_private_parent_dir(parent) {
                return Err(UpgradeFailure::before_any_write(UpgradeError::Write(
                    WriteError::Io {
                        stage: Stage::CreateTemp,
                        path: original.to_path_buf(),
                        error,
                    },
                )));
            }
        }
    }
    let mut held = copy.main().clone();
    let mut settled = None;
    if unfinished(original).is_some() {
        held = replace_original(original, whole, &held, private, || copy.source_unchanged())
            .map_err(|e| UpgradeFailure::before_any_write(UpgradeError::Write(e)))?;
        settled = Some(Box::new((held.clone(), copy.sidecar_snapshot())));
    }
    let failed = |error| UpgradeFailure {
        error,
        settled: settled.clone(),
    };
    kill_point(Step::BeforeSetAside);
    let sidecars = SetAsideSidecars::take(original)
        .map_err(|e| failed(UpgradeError::Unfinished(e.to_string())))?;
    if !copy.sidecars_match(|suffix| sidecars.parked(original, suffix)) {
        sidecars.restore();
        return Err(failed(changed()));
    }
    let write = if private {
        stalx_v2::write_atomic_keeping_temps_private
    } else {
        write_atomic_keeping_temps
    };
    match write(original, repaired, Guard::Settled(&held)) {
        Ok(_) => {
            sidecars.discard();
            Ok(())
        }
        Err(e) => {
            sidecars.restore();
            Err(failed(UpgradeError::Write(e)))
        }
    }
}

fn create_staged(path: &Path) -> std::io::Result<std::fs::File> {
    let mut options = std::fs::OpenOptions::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt as _;
        options.mode(0o600);
    }
    options.write(true).create_new(true).open(path)
}

/// Step 4: put `whole` (the settled original) in place of `original`, which
/// must still hold `expected`, with `unchanged` having the last word right
/// before the rename. Returns what `original` holds now.
fn replace_original(
    original: &Path,
    whole: &[u8],
    expected: &Fingerprint,
    private: bool,
    unchanged: impl Fn() -> bool,
) -> Result<Fingerprint, WriteError> {
    let staged = hidden_sibling(original, "settled");
    let io = |stage: Stage, path: &Path| {
        let path = path.to_path_buf();
        move |error: std::io::Error| WriteError::Io { stage, path, error }
    };
    let mut file = create_staged(&staged).map_err(io(Stage::CreateTemp, &staged))?;
    let installed = file
        .write_all(whole)
        .map_err(io(Stage::WriteTemp, &staged))
        .and_then(|()| {
            if !private {
                inherit_mode(&file, original);
            }
            file.sync_all().map_err(io(Stage::SyncTemp, &staged))
        })
        .and_then(|()| {
            drop(file);
            kill_point(Step::Staged);
            let check = || {
                if unchanged() {
                    Ok(())
                } else {
                    Err(WriteError::ExternallyModified {
                        path: original.to_path_buf(),
                        found_len: Some(expected.len),
                    })
                }
            };
            check()?;
            stalx_v2::rename_checked(&staged, original, check)
        });
    if let Err(e) = installed {
        let _ = std::fs::remove_file(&staged);
        return Err(e);
    }
    kill_point(Step::Replaced);
    sync_dir(original);
    let modified = std::fs::symlink_metadata(original)
        .and_then(|m| m.modified())
        .ok();
    Ok(Fingerprint::of(whole, modified))
}

/// Give the staged settled copy the original's Unix permission bits, set
/// through the handle that writes, as `write_atomic` does for its temp. Unix
/// only: on Windows the only bit is read-only, a rename cannot replace a
/// read-only file anyway, and a read-only staged copy could not be removed
/// after that refused rename (review finding D-migration-upgrade-12).
#[cfg(unix)]
fn inherit_mode(staged: &std::fs::File, original: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    let Ok(metadata) = std::fs::symlink_metadata(original) else {
        return;
    };
    if !metadata.is_file() {
        return;
    }
    let mode = metadata.permissions().mode() & 0o777;
    if let Err(e) = staged.set_permissions(std::fs::Permissions::from_mode(mode)) {
        tracing::warn!(error = %e, "Could not carry the original's permissions onto its settled copy");
    }
}

#[cfg(not(unix))]
const fn inherit_mode(_staged: &std::fs::File, _original: &Path) {}

/// A backup must survive a crash before either source name can change.
fn sync_backup_dir(dir: &Path) -> Result<(), String> {
    #[cfg(test)]
    if FAIL_BACKUP_SYNC.with(|fail| fail.replace(false)) {
        return Err("could not sync the backup directory".to_owned());
    }
    #[cfg(unix)]
    std::fs::File::open(dir)
        .and_then(|d| d.sync_all())
        .map_err(|e| format!("could not sync {}: {e}", dir.display()))?;
    #[cfg(not(unix))]
    let _ = dir;
    Ok(())
}

/// Step 3: keep `bytes` (the original, whole) in the backups folder as
/// `<stem>.<path key>.<UTC stamp>.pre-v2.stalx`
/// ([`super::project_io::upgrade_backup_prefix`]). Returns where.
///
/// When a copy of this project with the same bytes is already kept (an
/// original restored from Recovery and saved again), nothing is written: a
/// second identical copy would only be a second identical row in Recovery.
/// That copy is returned as [`Kept::Already`], which a failed write never
/// removes.
fn stage_backup(original: &Path, bytes: &[u8]) -> Result<StagedBackup, String> {
    let raw_dir = super::project_io::upgrade_backup_dir()
        .ok_or_else(|| "the app data folder is not available".to_owned())?;
    let existed = std::fs::symlink_metadata(&raw_dir).is_ok();
    let dir = super::project_io::prepare_trusted_root(&raw_dir)
        .map_err(|e| format!("could not prepare {}: {e}", raw_dir.display()))?;
    if !existed {
        if let Some(parent) = dir.parent() {
            sync_backup_dir(parent)?;
        }
    }
    if let Some(same) = already_kept(&dir, original, bytes) {
        tracing::info!(
            backup = ?same,
            purpose = "keep the original of a legacy file its first version 2 write replaces",
            "The legacy original is already kept with the same bytes; no second copy"
        );
        sync_backup_dir(&dir)?;
        return Ok(StagedBackup {
            temporary: None,
            kept: same,
        });
    }
    let prefix = super::project_io::upgrade_backup_prefix(original);
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.9fZ");
    let name = format!("{prefix}{stamp}.pre-v2.stalx");
    let kept = dir.join(&name);
    // Hidden, and not ending in `.pre-v2.stalx`: never listed by Recovery.
    let staged = dir.join(format!(".{name}.{}.partial", std::process::id()));
    let mut file = create_staged(&staged)
        .map_err(|e| format!("could not create {}: {e}", staged.display()))?;
    let backup = StagedBackup {
        temporary: Some(staged),
        kept,
    };
    file.write_all(bytes)
        .and_then(|()| file.sync_all())
        .map_err(|e| format!("could not write the backup: {e}"))?;
    drop(file);
    sync_backup_dir(&dir)?;
    kill_point(Step::BackupStaged);
    Ok(backup)
}

/// Keep the durable copy hidden until the original has no hot sidecars.
/// Recovery cannot safely restore over an unfinished SQLite transaction.
struct StagedBackup {
    temporary: Option<PathBuf>,
    kept: PathBuf,
}

impl StagedBackup {
    fn publish(mut self) -> Result<Kept, String> {
        let Some(staged) = self.temporary.as_ref() else {
            return Ok(Kept::Already(self.kept.clone()));
        };
        let free = || stalx_v2::check_guard(&self.kept, Guard::Absent);
        free()
            .and_then(|()| stalx_v2::rename_checked(staged, &self.kept, free))
            .map_err(|e| format!("could not name {}: {e}", self.kept.display()))?;
        self.temporary = None;
        if let Some(dir) = self.kept.parent() {
            sync_backup_dir(dir)?;
        }
        kill_point(Step::BackupKept);
        Ok(Kept::New(self.kept.clone()))
    }
}

impl Drop for StagedBackup {
    fn drop(&mut self) {
        #[cfg(test)]
        if std::thread::panicking() {
            // A simulated kill must leave the partial file for the next save.
            return;
        }
        if let Some(path) = self.temporary.take() {
            if let Err(error) = std::fs::remove_file(&path) {
                tracing::warn!(%error, ?path, "Could not remove a staged upgrade backup");
            }
        }
    }
}

/// Where step 3 left the original.
#[derive(Debug)]
enum Kept {
    /// A copy this upgrade wrote: redundant, and removed, if the write fails.
    New(PathBuf),
    /// A copy with the same bytes an earlier upgrade kept: never removed here.
    Already(PathBuf),
}

impl Kept {
    fn path(&self) -> &Path {
        match self {
            Self::New(path) | Self::Already(path) => path,
        }
    }
}

/// A kept original of the project at `original` in `dir` whose bytes are
/// `bytes`, if any. Only files of the same length are read.
fn already_kept(dir: &Path, original: &Path, bytes: &[u8]) -> Option<PathBuf> {
    let candidates = super::project_restore::kept_originals_in(dir, original);
    if candidates.is_empty() {
        return None;
    }
    let expected = Fingerprint::of(bytes, None);
    candidates
        .into_iter()
        .find(|path| Fingerprint::matches_path_nofollow(path, &expected).unwrap_or(false))
}

/// The write failed: the copy step 3 kept is redundant while the original
/// still holds the same bytes (a failed write leaves it untouched). Kept when
/// the original changed meanwhile: then it is the only copy of what was there.
fn discard_backup(kept: &Path, original: &Path, expected: &Fingerprint) {
    discard_backup_with_guard(kept, original, Guard::Settled(expected));
}

fn discard_backup_with_guard(kept: &Path, original: &Path, guard: Guard<'_>) {
    if stalx_v2::check_guard(original, guard).is_err() {
        tracing::warn!(backup = ?kept, "The upgrade failed and the original changed meanwhile; its backup is kept");
        return;
    }
    if let Err(e) = std::fs::remove_file(kept) {
        tracing::warn!(error = %e, backup = ?kept, "Could not remove the backup of a failed upgrade");
    }
}

/// Prefix for a hidden sibling staged beside `path`, capped on a UTF-8
/// boundary with a 12-hex hash of the full filename when truncated so two
/// long-named projects sharing a prefix never collide or delete each other's
/// staged files.
fn hidden_sibling_prefix(path: &Path, what: &str) -> String {
    let raw_os = path.file_name();
    let raw = raw_os.map_or_else(|| "project".into(), |n| n.to_string_lossy().into_owned());
    if raw.len() <= 200 {
        return format!(".{raw}.{what}-");
    }
    let key = super::project_io::fnv1a_48_hex(
        raw_os.map_or(b"project", std::ffi::OsStr::as_encoded_bytes),
    );
    let base = super::project_io::truncate_utf8_bytes(&raw, 180);
    format!(".{base}.{key}.{what}-")
}

/// Whether a staged leftover file may be unlinked: own PID (same-process saves
/// are serialized), or on Linux a dead PID at least one hour old (matching
/// `atomic.rs`), or a legacy PID-less `.partial` at least one hour old.
fn can_reap_leftover(pid: Option<u32>, path: &Path) -> bool {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return false;
    };
    if meta.is_dir() {
        return false;
    }
    let my_pid = std::process::id();
    if pid == Some(my_pid) {
        return true;
    }
    let stale_age = meta
        .modified()
        .ok()
        .and_then(|time| time.elapsed().ok())
        .is_some_and(|age| age >= std::time::Duration::from_hours(1));
    if !stale_age {
        return false;
    }
    #[cfg(target_os = "linux")]
    if let Some(pid) = pid {
        return matches!(Path::new(&format!("/proc/{pid}")).try_exists(), Ok(false));
    }
    #[cfg(not(target_os = "linux"))]
    if pid.is_some() {
        return false;
    }
    true
}

/// Remove what an upgrade of `original` killed earlier left behind: a staged
/// settled copy beside it ([`hidden_sibling`]) and a partial backup in the
/// backups folder ([`stage_backup`]). Neither is ever needed: at every step the
/// original under its own name is whole. Best effort.
fn remove_leftovers(original: &Path) {
    if original.file_name().is_none() {
        return;
    }
    let staged_prefix = hidden_sibling_prefix(original, "settled");
    let parse_settled_pid = |rest: &str| -> Option<u32> {
        let (pid_str, seq_str) = rest.split_once('-')?;
        if pid_str.is_empty()
            || seq_str.is_empty()
            || !pid_str.bytes().all(|b| b.is_ascii_digit())
            || !seq_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let pid = pid_str.parse::<u32>().ok()?;
        let seq = seq_str.parse::<u64>().ok()?;
        (rest == format!("{pid}-{seq}")).then_some(pid)
    };
    let parse_partial_pid = |rest: &str| -> Option<Option<u32>> {
        let body = rest.strip_suffix(".partial")?;
        if let Some(stamp) = body.strip_suffix(".pre-v2.stalx") {
            return super::project_restore::is_upgrade_stamp(stamp).then_some(None);
        }
        let (stamp, pid_str) = body.rsplit_once(".pre-v2.stalx.")?;
        if !super::project_restore::is_upgrade_stamp(stamp)
            || pid_str.is_empty()
            || !pid_str.bytes().all(|b| b.is_ascii_digit())
        {
            return None;
        }
        let pid = pid_str.parse::<u32>().ok()?;
        (pid_str == pid.to_string()).then_some(Some(pid))
    };
    let partial_prefix = format!(".{}", super::project_io::upgrade_backup_prefix(original));
    let folder = original
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or_else(|| Path::new("."));
    let staged = std::fs::read_dir(folder)
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid = entry
                .file_name()
                .to_string_lossy()
                .strip_prefix(&staged_prefix)
                .and_then(parse_settled_pid)?;
            Some((Some(pid), entry.path()))
        });
    let partial = super::project_io::upgrade_backup_dir()
        .and_then(|dir| std::fs::read_dir(dir).ok())
        .into_iter()
        .flatten()
        .flatten()
        .filter_map(|entry| {
            let pid = entry
                .file_name()
                .to_string_lossy()
                .strip_prefix(&partial_prefix)
                .and_then(parse_partial_pid)?;
            Some((pid, entry.path()))
        });
    for (pid, path) in staged.chain(partial) {
        if !can_reap_leftover(pid, &path) {
            continue;
        }
        match std::fs::remove_file(&path) {
            Ok(()) => {
                tracing::info!(path = ?path, "Removed what an interrupted upgrade left behind");
            }
            Err(e) => {
                tracing::debug!(error = %e, path = ?path, "Could not remove what an interrupted upgrade left behind");
            }
        }
    }
}

/// A name beside `path` that no other file uses, hidden, and that the
/// Recovery listing never offers (it does not start with the project's name).
fn hidden_sibling(path: &Path, what: &str) -> PathBuf {
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let prefix = hidden_sibling_prefix(path, what);
    path.with_file_name(format!(
        "{prefix}{}-{}",
        std::process::id(),
        COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ))
}

/// The points between the upgrade's steps where a test kills it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Step {
    /// The settled copy is in the private folder; nothing beside the project changed.
    Settled,
    /// The settled copy is staged and synced beside the original.
    Staged,
    /// The settled copy replaced the original; the old sidecars are still there.
    Replaced,
    /// One sidecar beside the original was removed.
    SidecarRemoved,
    /// The backup is written and synced under its hidden name.
    BackupStaged,
    /// The backup is under its listed name.
    BackupKept,
    /// The original is whole, its sidecars still beside it.
    BeforeSetAside,
}

#[cfg(test)]
impl Step {
    pub(super) const ALL: [Self; 6] = [
        Self::Settled,
        Self::Staged,
        Self::Replaced,
        Self::SidecarRemoved,
        Self::BackupStaged,
        Self::BackupKept,
    ];
}

#[cfg(test)]
thread_local! {
    pub(super) static FAIL_BACKUP_SYNC: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// The step after which the next upgrade on this thread is killed (tests).
    pub(super) static KILL_AT: std::cell::Cell<Option<Step>> = const { std::cell::Cell::new(None) };
    /// What another program does at a step on this thread, once (tests).
    pub(super) static ACT_AT: std::cell::RefCell<Option<(Step, Box<dyn FnOnce()>)>> =
        const { std::cell::RefCell::new(None) };
}

/// A kill injected by a test: the unwind skips every cleanup this module would
/// run on an error, so the files are left exactly as a kill leaves them.
#[cfg(test)]
#[expect(
    clippy::panic,
    clippy::manual_assert,
    reason = "the injected kill: unwinding past every cleanup is what a kill does"
)]
fn kill_point(step: Step) {
    if let Some(act) = ACT_AT.with(|at| at.borrow_mut().take_if(|(when, _)| *when == step)) {
        act.1();
    }
    if KILL_AT.with(std::cell::Cell::get) == Some(step) {
        panic!("injected kill after {step:?}");
    }
}

#[cfg(not(test))]
const fn kill_point(_: Step) {}
