use super::AppState;
use crate::core::{CommandResult, ValidationWarning, WarningSeverity};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;

use super::conversion_notice::ConversionFile;
use super::display_store::DisplayKeys;
use super::legacy_upgrade::{self, UpgradeError};
use super::open_file::{
    guard_refusal, next_file_session_id, FileOrigin, FileState, SavedV2, READ_ONLY_FILE_CODE,
};
use crate::models::survey::Project;
use crate::persistence::plnx::PlnxStore;
use crate::persistence::stalx_v2::{
    write_atomic, CachedV2, EncodeError, Extras, Fingerprint, Guard, History, Mode,
    ValidatedProject, WriteError, MAX_V2_FILE_BYTES,
};

fn ensure_single_private_dir(path: &Path) -> std::io::Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(meta) => {
            if !meta.is_dir() {
                return Err(std::io::Error::new(
                    std::io::ErrorKind::InvalidInput,
                    format!("{} is not a private directory", path.display()),
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt as _;
                builder.mode(0o700);
            }
            match builder.create(path) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        Err(e) => return Err(e),
    }
    crate::persistence::ensure_private_dir_handle(path)
}

/// Prepare a trusted root (`cache_root()` or `upgrade_backup_dir()`): create it
/// if absent, canonicalize it once (allowing the root itself to be a symlink),
/// and tighten the canonical directory through an `O_NOFOLLOW | O_DIRECTORY`
/// handle on Unix.
pub(super) fn prepare_trusted_root(root: &Path) -> std::io::Result<PathBuf> {
    match std::fs::symlink_metadata(root) {
        Ok(_) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            let mut builder = std::fs::DirBuilder::new();
            #[cfg(unix)]
            {
                use std::os::unix::fs::DirBuilderExt as _;
                builder.mode(0o700);
            }
            match builder.recursive(true).create(root) {
                Ok(()) => {}
                Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(err) => return Err(err),
            }
        }
        Err(e) => return Err(e),
    }
    let canon = root.canonicalize()?;
    crate::persistence::ensure_private_dir_handle(&canon)?;
    Ok(canon)
}

/// Normalize `..` segments in an existing non-canonical cache parent path
/// without crossing symlinks, missing directories, or climbing out of
/// `cache_root()`.
pub(super) fn normalize_existing_parent_dir(parent: &Path) -> std::io::Result<PathBuf> {
    use std::path::Component;
    if !parent
        .components()
        .any(|c| matches!(c, Component::ParentDir))
    {
        return Ok(parent.to_path_buf());
    }
    let cache_root = super::speleodb_local_state::cache_root();
    let canon_cache_root = cache_root.as_deref().and_then(|r| r.canonicalize().ok());
    let mut cur = PathBuf::new();
    for component in parent.components() {
        match component {
            Component::Prefix(prefix) => cur.push(prefix.as_os_str()),
            Component::RootDir => cur.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::Normal(seg) => cur.push(seg),
            Component::ParentDir => {
                let meta = std::fs::symlink_metadata(&cur)?;
                if !meta.is_dir() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} is not a private directory", cur.display()),
                    ));
                }
                let Some(canon_root) = canon_cache_root.as_deref() else {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} escapes the cache root", parent.display()),
                    ));
                };
                let cur_canon = cur.canonicalize()?;
                if cur_canon == canon_root || !cur_canon.starts_with(canon_root) {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} escapes the cache root", parent.display()),
                    ));
                }
                if !cur.pop() {
                    return Err(std::io::Error::new(
                        std::io::ErrorKind::InvalidInput,
                        format!("{} contains a disallowed path segment", parent.display()),
                    ));
                }
            }
        }
    }
    Ok(cur)
}

/// Normalize any safe `..` segments in an existing cache parent directory and
/// create or tighten it as private.
pub(super) fn create_private_parent_dir(parent: &Path) -> std::io::Result<()> {
    let dir = normalize_existing_parent_dir(parent)?;
    create_private_dir(&dir)
}

pub(super) fn create_private_dir(path: &Path) -> std::io::Result<()> {
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(std::io::Error::new(
            std::io::ErrorKind::InvalidInput,
            format!("{} contains a disallowed path segment", path.display()),
        ));
    }
    let trusted_roots = [
        super::speleodb_local_state::cache_root(),
        upgrade_backup_dir(),
    ];
    for root in trusted_roots.iter().flatten() {
        let matched = path.strip_prefix(root).ok().or_else(|| {
            let canon_root = root.canonicalize().ok()?;
            path.strip_prefix(&canon_root).ok()
        });
        if let Some(rel) = matched {
            let mut segments = Vec::new();
            for component in rel.components() {
                match component {
                    std::path::Component::Normal(seg) => segments.push(seg),
                    std::path::Component::CurDir => {}
                    _ => {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::InvalidInput,
                            format!(
                                "{} contains a disallowed cache path segment",
                                path.display()
                            ),
                        ));
                    }
                }
            }
            let mut cur = prepare_trusted_root(root)?;
            for seg in segments {
                cur.push(seg);
                ensure_single_private_dir(&cur)?;
            }
            return Ok(());
        }
    }
    Err(std::io::Error::new(
        std::io::ErrorKind::InvalidInput,
        format!("{} is outside trusted private directories", path.display()),
    ))
}

/// Resolve `path` component-by-component: canonicalize existing ancestors,
/// resolve `..` lexically (failing closed if traversal escapes root), and
/// leave the final component unresolved unless `follow_leaf` is true.
fn resolve_cache_path(path: &Path, follow_leaf: bool) -> Option<PathBuf> {
    use std::path::Component;
    let components: Vec<_> = path.components().collect();
    if components.is_empty() {
        return None;
    }
    let mut cur = if path.is_absolute() {
        PathBuf::new()
    } else {
        let cwd = std::env::current_dir().ok()?;
        cwd.canonicalize().unwrap_or(cwd)
    };
    let last = components.len() - 1;
    for (idx, component) in components.into_iter().enumerate() {
        match component {
            Component::Prefix(prefix) => cur.push(prefix.as_os_str()),
            Component::RootDir => cur.push(Component::RootDir.as_os_str()),
            Component::CurDir => {}
            Component::ParentDir => {
                if !cur.pop() {
                    return None;
                }
            }
            Component::Normal(seg) => {
                cur.push(seg);
                if follow_leaf || idx < last {
                    if let Ok(resolved) = cur.canonicalize() {
                        cur = resolved;
                    }
                }
            }
        }
    }
    Some(cur)
}

/// Whether `path` resides inside the SpeleoDB pull cache directory.
pub(super) fn is_under_cache_root(path: &Path) -> bool {
    let Some(root) = super::speleodb_local_state::cache_root() else {
        return false;
    };
    let (Some(resolved_path), Some(resolved_root)) = (
        resolve_cache_path(path, false),
        resolve_cache_path(&root, true),
    ) else {
        return false;
    };
    resolved_path.starts_with(resolved_root)
}

/// What a failed save actually was, once the error chain and the destination
/// have both been consulted. Each variant except `Other` carries a marker the
/// frontend keys on to pick the remediation it shows.
#[derive(Clone, Copy)]
enum SaveFailureKind {
    /// The OS refuses a destination that IS there (macOS forgetting a granted
    /// folder, a read-only mount).
    PermissionDenied,
    /// The destination is not reachable: the folder was deleted or renamed, or
    /// its drive is not connected.
    PathNotFound,
    /// The destination path is longer than the OS will open.
    PathTooLong,
    /// Anything else - disk full, corruption, a SQLite error of its own. The
    /// backend message is the best thing to show.
    Other,
}

impl SaveFailureKind {
    /// The marker prefixed onto the `CommandResult` error, or `None` when the
    /// message stands on its own.
    fn code(self) -> Option<&'static str> {
        match self {
            Self::PermissionDenied => Some(crate::core::loading::PERMISSION_DENIED_CODE),
            Self::PathNotFound => Some(crate::core::loading::PATH_NOT_FOUND_CODE),
            Self::PathTooLong => Some(crate::core::loading::PATH_TOO_LONG_CODE),
            Self::Other => None,
        }
    }

    fn as_str(self) -> &'static str {
        match self {
            Self::PermissionDenied => "permission_denied",
            Self::PathNotFound => "path_not_found",
            Self::PathTooLong => "path_too_long",
            Self::Other => "other",
        }
    }
}

/// What the destination directory has to say for itself.
enum DirProbe {
    /// It accepted a file, so it is denying us nothing.
    Writable,
    /// It refused - the corroboration a permission denial needs.
    Denied,
    /// It is not there, or cannot be reached at all.
    Unreachable,
    /// It is there and the probe failed for some other reason (a full disk).
    Other,
}

/// Create the probe file, refusing to write through anything already at that
/// name.
///
/// `create_new` is what makes the probe safe to run in a directory other
/// people can write to: a plain `File::create` FOLLOWS a symlink planted at the
/// name and truncates whatever it points at, and the name is guessable (it
/// carries our pid). `create_new` fails with `AlreadyExists` instead - not a
/// permission denial and not a missing directory, so the caller reads it as the
/// non-committal outcome, which is the honest answer: something else owns that
/// name and this probe learned nothing about the directory.
pub(super) fn create_write_probe(path: &Path) -> std::io::Result<std::fs::File> {
    std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
}

/// Ask the destination directory directly, because the error chain would not
/// say: create a file in it and delete it again.
///
/// Only ever called on a save that has ALREADY failed, so the transient probe
/// file costs nothing on the happy path.
fn probe_destination_dir(dir: &Path) -> DirProbe {
    match dir.try_exists() {
        Ok(true) => {}
        Ok(false) => return DirProbe::Unreachable,
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => return DirProbe::Denied,
        // A directory whose metadata cannot be read for any other reason (a
        // removed stick, a dropped share, a name the OS will not resolve) is
        // not somewhere a file can be written either.
        Err(_) => return DirProbe::Unreachable,
    }
    let probe = dir.join(format!(
        ".stalagmight-write-probe-{}-{}",
        std::process::id(),
        PROBE_COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    match create_write_probe(&probe) {
        Ok(file) => {
            drop(file);
            if let Err(e) = std::fs::remove_file(&probe) {
                tracing::debug!(
                    path = ?probe,
                    error = %e,
                    "Could not remove the write probe; it is left behind"
                );
            }
            DirProbe::Writable
        }
        Err(e) if e.kind() == std::io::ErrorKind::PermissionDenied => DirProbe::Denied,
        Err(_) => DirProbe::Other,
    }
}

/// Distinguishes concurrent probes in the same process.
static PROBE_COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

/// Classify a failed save of `target`.
///
/// Three signals, in order:
///
/// 1. the error chain itself, when it is explicit (a typed `PermissionDenied`
///    or `NotFound`, or a message that names one);
/// 2. the destination being longer than SQLite's win32 VFS can open - which its
///    parent directory stat-ing perfectly fine does NOT rule out, because Rust's
///    own std calls go through `\\?\` verbatim paths and SQLite's do not;
/// 3. SQLite's ambiguous `SQLITE_CANTOPEN` message, resolved by probing the
///    destination directory. A directory that accepts a file is denying us
///    nothing, so ONLY a probe that is itself refused makes this a permission
///    denial - the corroboration that stops an over-`MAX_PATH` Windows path
///    being answered with macOS Privacy & Security steps (#429).
fn classify_save_failure(target: &Path, err: &anyhow::Error) -> SaveFailureKind {
    if crate::core::loading::is_permission_denied(err) {
        return SaveFailureKind::PermissionDenied;
    }
    if crate::core::loading::is_path_not_found(err) {
        return SaveFailureKind::PathNotFound;
    }
    if !crate::core::loading::mentions_unopenable_database(err) {
        return SaveFailureKind::Other;
    }
    // The temp file the pipeline opens FIRST is `<name>.stalx.tmp`, four
    // characters longer than the destination, so measure that one.
    if cfg!(windows)
        && crate::core::loading::over_legacy_path_limit(&target.with_extension("stalx.tmp"))
    {
        return SaveFailureKind::PathTooLong;
    }
    let Some(dir) = target.parent().filter(|p| !p.as_os_str().is_empty()) else {
        return SaveFailureKind::Other;
    };
    match probe_destination_dir(dir) {
        DirProbe::Denied => SaveFailureKind::PermissionDenied,
        DirProbe::Unreachable => SaveFailureKind::PathNotFound,
        DirProbe::Writable | DirProbe::Other => SaveFailureKind::Other,
    }
}

/// Build a save-failure `CommandResult`, tagging it with the marker that tells
/// the frontend which remediation to show, and logging the full error chain -
/// the one place every failing save passes through, so a failure that only ever
/// happens on a user's machine is still diagnosable from their log (#429).
pub(super) fn save_failure(context: &str, target: &Path, err: &anyhow::Error) -> CommandResult {
    let detail = format!("{context}: {err}");
    let kind = classify_save_failure(target, err);
    tracing::warn!(
        path = ?target,
        stage = context,
        classification = kind.as_str(),
        chain = %crate::core::loading::error_chain(err),
        purpose = "persist edits safely",
        "Save failed"
    );
    match kind.code() {
        Some(code) => CommandResult::failure(format!("{code}: {detail}")),
        None => CommandResult::failure(detail),
    }
}

/// How the save treats a destination that is not what it last read or wrote.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OnDisk {
    /// The guard (plan 6.5): refuse with
    /// [`EXTERNALLY_MODIFIED_CODE`](super::EXTERNALLY_MODIFIED_CODE).
    Checked,
    /// Replace it (the user chose Overwrite after the guard refused).
    Overwrite,
}

/// The generator a save writes (`generator`), the app's version when the
/// host set it ([`set_generator`]).
static GENERATOR: std::sync::OnceLock<String> = std::sync::OnceLock::new();

/// Set the `generator` string every save writes (`Stalagmight <version>`);
/// called once by the app at startup.
pub fn set_generator(version: &str) {
    let _ = GENERATOR.set(format!("Stalagmight {version}"));
}

pub(super) fn generator() -> String {
    GENERATOR
        .get()
        .cloned()
        .unwrap_or_else(|| crate::persistence::stalx_v2::DEFAULT_GENERATOR.to_string())
}

/// The app-data folder the pre-upgrade originals go to (plan 7.2.10).
pub(super) fn upgrade_backup_dir() -> Option<PathBuf> {
    Some(crate::app_dirs::data_local_dir()?.join("backups"))
}

/// Maximum UTF-8 byte length of a single filename component on Linux (ext4),
/// macOS (APFS), and Windows (NTFS, where UTF-16 code units are always <= UTF-8
/// bytes).
pub(super) const MAX_FILENAME_BYTES: usize = 255;

/// Bytes added around `<stem>` by the longest generated pre-upgrade backup name:
/// `.<stem>.<12-hex-key>.<26-byte-UTC-stamp>.pre-v2.stalx.<10-digit-pid>.partial`.
const UPGRADE_BACKUP_OVERHEAD_BYTES: usize = 1 + 14 + 26 + 13 + 11 + 8;

/// Cap on the `<stem>` portion of [`upgrade_backup_prefix`] so both the staged
/// `.partial` file and the final `.pre-v2.stalx` file stay within
/// [`MAX_FILENAME_BYTES`].
const MAX_UPGRADE_BACKUP_STEM_BYTES: usize = MAX_FILENAME_BYTES - UPGRADE_BACKUP_OVERHEAD_BYTES;

/// Truncate `s` to at most `max_bytes` UTF-8 bytes without splitting a
/// multi-byte character.
pub(super) fn truncate_utf8_bytes(s: &str, max_bytes: usize) -> &str {
    if s.len() <= max_bytes {
        return s;
    }
    let mut end = max_bytes;
    while end > 0 && !s.is_char_boundary(end) {
        end -= 1;
    }
    &s[..end]
}

/// Stable 48-bit FNV-1a key formatted as 12 lowercase hex characters. Used for
/// collision-free filename disambiguation, never as a security boundary.
pub(super) fn fnv1a_48_hex(bytes: &[u8]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    format!("{:012x}", hash >> 16)
}

pub(super) use crate::persistence::legacy_copy::filename_exceeds_component_limit;

/// The name prefix of the pre-upgrade originals kept for the project file at
/// `original`: `<stem>.<path key>.`, then the UTC stamp and `.pre-v2.stalx`.
/// The key is a hash of the file's full path (its folder resolved), so two
/// projects with the same file name in different folders (or long names that
/// truncate to the same stem prefix) never share their backups in the one
/// app-data folder. A long stem is capped on a UTF-8 character boundary so the
/// generated backup and staging filenames stay within filesystem limits. A file
/// moved after its upgrade no longer lists the original kept before the move;
/// it is still in the folder.
pub(super) fn upgrade_backup_prefix(original: &Path) -> String {
    let raw_stem = original
        .file_stem()
        .map_or_else(|| "project".into(), |s| s.to_string_lossy().into_owned());
    let stem = truncate_utf8_bytes(&raw_stem, MAX_UPGRADE_BACKUP_STEM_BYTES);
    let full = match (original.parent(), original.file_name()) {
        (Some(folder), Some(name)) => {
            let folder = if folder.as_os_str().is_empty() {
                Path::new(".")
            } else {
                folder
            };
            folder
                .canonicalize()
                .unwrap_or_else(|_| folder.to_path_buf())
                .join(name)
        }
        _ => original.to_path_buf(),
    };
    let key = fnv1a_48_hex(full.as_os_str().as_encoded_bytes());
    format!("{stem}.{key}.")
}

impl AppState {
    /// [#92] Whether the open project's initial save is still deferred.
    pub fn initial_save_deferred(&self) -> bool {
        self.initial_save_deferred.load(Ordering::Relaxed)
    }

    pub(super) fn save_project(&self, path: Option<PathBuf>) -> CommandResult {
        self.save_project_at_generation(path, None, |_, _, _| {})
    }

    /// Save, refusing if the SpeleoDB session changed since `expected_generation`.
    /// Capture the saved project before an edit can take the project lock.
    pub(super) fn save_project_at_generation(
        &self,
        path: Option<PathBuf>,
        expected_generation: Option<u64>,
        capture: impl FnOnce(&Project, Extras, u64),
    ) -> CommandResult {
        self.save_with(
            path,
            expected_generation,
            OnDisk::Checked,
            MAX_V2_FILE_BYTES as usize,
            capture,
        )
    }

    /// Save over a file another program changed since it was opened (the
    /// guard's "Overwrite" answer).
    pub fn save_project_overwriting(&self, path: Option<PathBuf>) -> CommandResult {
        let Ok(_cmd_guard) = self.command_lock.lock() else {
            return CommandResult::failure("Failed to acquire command lock".to_string());
        };
        self.save_with(
            path,
            None,
            OnDisk::Overwrite,
            MAX_V2_FILE_BYTES as usize,
            |_, _, _| {},
        )
    }

    /// Both stacks share the file's history limit. Full mode skips the
    /// per-stack preference so as much history as possible rides to SpeleoDB.
    /// Takes the `undo_stack` and `config` locks while the caller holds `file`.
    pub(super) fn history_to_persist(&self, file: &FileState) -> History {
        let window = self.persist_window(file);
        self.undo_stack
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .persisted_window(window)
    }

    pub(super) fn persist_window(&self, file: &FileState) -> Option<usize> {
        (!self
            .undo_policy_for(file.speleo_link().as_ref())
            .unlimited_depth())
        .then(|| self.get_config().general.undo_persist_limit)
    }

    /// The save (plan 6.5): validate, encode in memory, write atomically with
    /// the external-modification guard. `path` `None` saves to the open
    /// file; an explicit `path` on a SpeleoDB-managed project writes a
    /// detached copy (no link, no SpeleoDB state, no inherited history) and
    /// leaves the session on the managed file. The first save of a legacy
    /// file upgrades it, after backing up the original.
    fn save_with(
        &self,
        path: Option<PathBuf>,
        expected_generation: Option<u64>,
        on_disk: OnDisk,
        byte_cap: usize,
        capture: impl FnOnce(&Project, Extras, u64),
    ) -> CommandResult {
        let mut proj_guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if expected_generation
            .is_some_and(|generation| self.speleodb_session_generation() != generation)
        {
            return CommandResult::failure("The project session changed before saving".to_string());
        }
        let Some(project) = proj_guard.as_mut() else {
            return CommandResult::failure("No project open".to_string());
        };
        let open_path = project.file_path.clone();
        // An explicit destination always lands on a `.stalx` (0.6.0: Save As
        // to `cave` writes `cave.stalx`).
        let path = path.map(|p| {
            if p.extension().is_none_or(|ext| ext != "stalx") {
                p.with_extension("stalx")
            } else {
                p
            }
        });
        let Some(target) = path.clone().or_else(|| open_path.clone()) else {
            return CommandResult::failure("The project has no file to save to".to_string());
        };
        // Save As replaces the final symlink itself when the temporary file is renamed.
        let replaces_link = path.is_some()
            && std::fs::symlink_metadata(&target).is_ok_and(|m| m.file_type().is_symlink());
        let to_open_file =
            !replaces_link && open_path.as_ref().is_some_and(|p| same_file(p, &target));
        let _io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.display_persist.retry_seed();
        let file = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if file.extras.read_only.is_some() {
            return CommandResult::failure(format!(
                "{READ_ONLY_FILE_CODE}: this project was made with a newer Stalagmight; \
                 it is open read-only and cannot be saved"
            ));
        }
        // The first implicit save of a project never written (a deferred new
        // project's reserved path): a file that appeared there meanwhile is
        // not ours, so the save moves to the next free name, as 0.6.0 did,
        // instead of offering to overwrite a stranger's file.
        let (target, empty_placeholder) = if path.is_none() && file.origin == FileOrigin::New {
            let free = Self::next_available_project_path(&target);
            if free != target {
                tracing::warn!(
                    requested_path = ?target,
                    selected_path = ?free,
                    purpose = "avoid overwriting existing project on first implicit save",
                    "Implicit first save path already exists; using auto-renamed path"
                );
            }
            // An empty file there is a placeholder (Android's document picker
            // creates one before it returns the path), which 0.6.0 wrote over.
            let placeholder =
                std::fs::symlink_metadata(&free).is_ok_and(|m| m.is_file() && m.len() == 0);
            (free, placeholder)
        } else {
            (target, false)
        };
        // The destination folder has to be there: say so instead of relaying
        // the write's raw "No such file or directory" (#429).
        if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
            let reachable = match parent.try_exists() {
                Ok(present) => present,
                // A permission error means the folder IS there; the write's
                // own failure classifies that denial.
                Err(e) => e.kind() == std::io::ErrorKind::PermissionDenied,
            };
            if !reachable {
                tracing::warn!(
                    path = ?target,
                    parent = ?parent,
                    purpose = "persist edits safely",
                    "Save refused: the destination folder is not reachable"
                );
                return CommandResult::failure(format!(
                    "{}: Cannot save to {}: the folder no longer exists or the drive is not \
                     connected",
                    crate::core::loading::PATH_NOT_FOUND_CODE,
                    target.display()
                ));
            }
        }
        let detached = file.extras.speleodb.is_some() && path.is_some() && !to_open_file;
        let detached_display = if detached {
            Some(file.display_settings.clone())
        } else {
            None
        };
        let encoded_dirty_seq = file.dirty_seq;
        let mut extras = file.extras.clone();
        file.preserve_display_for_save(&mut extras);
        extras.generator = generator();
        extras.history = self.history_to_persist(&file);
        let expected_fp = file.fingerprint.clone();
        let sidecars = file.legacy_sidecars.clone();
        let is_legacy_origin = file.origin == FileOrigin::Legacy;
        let upgrade_pending = file.upgrade_pending;
        let older = is_legacy_origin || upgrade_pending;
        let parity = file.legacy_parity.clone();
        // Release `file` before validation, encoding, and disk I/O (while still
        // holding `file_io_lock`) so mid-save display toggles never block.
        drop(file);
        // Encode the destination identity under the project guard without
        // cloning the survey. Only a successful ordinary save adopts it.
        let original_id = project.id.clone();
        if detached || (!to_open_file && open_path.is_some()) {
            project.id = Some(uuid::Uuid::new_v4().to_string());
        } else {
            project.ensure_id();
        }
        let mode = if detached {
            Mode::DetachedCopy
        } else {
            Mode::Normal
        };
        let encoded = ValidatedProject::validate(project)
            .map_err(|violations| EncodeError::Invalid { violations })
            .and_then(|validated| {
                crate::persistence::stalx_v2::encode_validated_with_cap(
                    validated, &extras, mode, byte_cap,
                )
            });
        let saved_id = std::mem::replace(&mut project.id, original_id);
        let (bytes, layout) = match encoded {
            Ok((bytes, _, layout)) => (bytes, layout),
            Err(EncodeError::Invalid { violations }) => {
                let first = &violations[0];
                tracing::error!(
                    count = violations.len(),
                    purpose = "never write an invalid survey",
                    "Refused to save a project that breaks an invariant"
                );
                return CommandResult::failure(format!("Can't save: {first}"));
            }
            Err(e) => {
                tracing::error!(error = %e, "Encoding the project failed");
                return CommandResult::failure(format!("Can't save: {e}"));
            }
        };
        enum SavePayload {
            Raw(Vec<u8>, crate::persistence::stalx_v2::EncodedLayout),
            Indexed(CachedV2),
        }
        impl SavePayload {
            fn as_cow(&self) -> std::borrow::Cow<'_, [u8]> {
                match self {
                    Self::Raw(b, _) => std::borrow::Cow::Borrowed(b),
                    Self::Indexed(c) => std::borrow::Cow::Owned(c.to_bytes()),
                }
            }
        }
        // A SpeleoDB copy whose survey is BASE's again (an edit taken back) holds
        // no un-uploaded work: its mark goes with this write (S2).
        let (payload, mark_cleared) = if !detached {
            match super::speleodb_base_survey::clear_stale_mark_with_layout(
                bytes,
                layout,
                &mut extras,
            ) {
                Ok((cached, cleared)) => (SavePayload::Indexed(cached), cleared),
                Err((bytes, layout)) => (SavePayload::Raw(bytes, layout), false),
            }
        } else {
            (SavePayload::Raw(bytes, layout), false)
        };
        let empty;
        let guard = match (on_disk, to_open_file, expected_fp.as_ref()) {
            (OnDisk::Overwrite, _, _) => Guard::Overwrite,
            (OnDisk::Checked, true, Some(fp)) => Guard::Expect(fp),
            (OnDisk::Checked, true, None) if empty_placeholder => {
                empty = Fingerprint::of(&[], None);
                Guard::Expect(&empty)
            }
            // The first write of a project created in this session: its path
            // was chosen free; something appearing there meanwhile is not ours.
            (OnDisk::Checked, true, None) => Guard::Absent,
            // An explicit destination the save dialog confirmed.
            (OnDisk::Checked, false, _) => Guard::Overwrite,
        };
        // The first write over a legacy file makes the original whole and keeps
        // it in the backups folder before the rename (`legacy_upgrade`). So
        // does a Save As (or Save a Copy) over ANOTHER legacy file: the JSON
        // file must never land beside that file's SQLite sidecars, which an old
        // build would roll into it (review finding D-migration-upgrade-10), and
        // the 0.6.0 file it replaces is kept in Recovery like any upgraded one.
        // The first write over a version 2 file an earlier build wrote keeps
        // that original in Recovery the same way (plan 2026-11-23 RS 8.2).
        let upgrade = !detached && to_open_file && older;
        // A Save As elsewhere of a project opened from an older file writes its
        // first file in this build's format too, leaving the older file as it
        // was.
        let converted = match (detached, older) {
            (false, true) if to_open_file => Some(ConversionFile::Saved),
            (false, true) => Some(ConversionFile::SavedAsNewFile),
            _ => None,
        };
        let over_legacy = (!to_open_file || matches!(guard, Guard::Overwrite))
            && !replaces_link
            && holds_legacy_file(&target);
        let save_as = path.is_some() && !to_open_file;
        let minted_first_id =
            !detached && to_open_file && project.id.is_none() && saved_id.is_some();
        let in_cache = is_under_cache_root(&target);
        if in_cache {
            if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
                if let Err(error) = create_private_parent_dir(parent) {
                    return save_failure(
                        "Failed to prepare cache folder",
                        parent,
                        &anyhow::Error::from(error),
                    );
                }
            }
        }
        let private = in_cache || (expected_generation.is_some() && save_as);
        let target_plans = super::dive_plan::plan_path_beside(&target);
        let same_plans = save_as
            && open_path.as_deref().is_some_and(|source| {
                let source_plans = super::dive_plan::plan_path_beside(source);
                same_file(&source_plans, &target_plans)
                    || crate::persistence::recovery::same_file_on_disk(&source_plans, &target_plans)
            });
        let mut backup: Option<PathBuf> = None;
        let mut backup_error: Option<anyhow::Error> = None;
        let mut copy_failed = false;
        let upgrade_plans = || {
            if save_as {
                match PlnxStore::backup_for_save_as(&target_plans) {
                    Ok(saved) => backup = saved,
                    Err(error) => {
                        let detail = error.to_string();
                        backup_error = Some(error);
                        return Err(detail);
                    }
                }
                let (Some(source), Some(id)) = (open_path.as_deref(), saved_id.as_deref()) else {
                    return Ok(None);
                };
                let copied = if same_plans {
                    match backup.as_deref() {
                        Some(saved) => super::dive_plan::copy_dive_plans_from_file(
                            saved,
                            &target,
                            project,
                            id,
                            is_legacy_origin,
                            parity.as_ref(),
                        ),
                        None => Ok(None),
                    }
                } else {
                    super::dive_plan::copy_dive_plans(
                        source,
                        &target,
                        project,
                        id,
                        is_legacy_origin,
                        parity.as_ref(),
                    )
                };
                return match copied {
                    Err(error) => {
                        tracing::warn!(%error, "The survey copy could not include dive plans");
                        copy_failed = true;
                        Ok(None)
                    }
                    plans => plans,
                };
            }
            super::dive_plan::prepare_dive_plans_for_save(
                &target,
                project,
                saved_id.as_deref(),
                is_legacy_origin,
                parity.as_ref(),
            )
            .map_err(|cause| {
                format!(
                    "Your survey edits were not saved. {cause} Move \"{}\" aside and retry Save.",
                    super::project_load::file_name(&target_plans)
                )
            })
        };
        let is_legacy_upgrade = (upgrade && is_legacy_origin) || over_legacy;
        let is_v2_upgrade = upgrade && !is_legacy_origin && upgrade_pending;
        let written = if is_legacy_upgrade {
            let flat = payload.as_cow();
            legacy_upgrade::upgrade(&target, &flat, guard, &sidecars, private, upgrade_plans)
                .map_err(|failure| (failure.error, failure.settled))
        } else if is_v2_upgrade {
            let flat = payload.as_cow();
            legacy_upgrade::upgrade_v2(&target, &flat, guard, private, upgrade_plans)
                .map_err(|failure| (failure.error, failure.settled))
        } else if save_as || (!detached && (parity.is_some() || minted_first_id)) {
            // Save As, migrated downloads, and first-UUID promotion pair with `.plnx`.
            let flat = payload.as_cow();
            legacy_upgrade::write_with_plans(&target, &flat, guard, private, upgrade_plans)
                .map_err(|error| (error, None))
        } else {
            match &payload {
                SavePayload::Raw(bytes, _) => {
                    let write = if private {
                        crate::persistence::stalx_v2::write_atomic_private
                    } else {
                        write_atomic
                    };
                    write(&target, bytes, guard)
                }
                SavePayload::Indexed(cached) => {
                    if private {
                        cached.write_atomic_private(&target, guard)
                    } else {
                        cached.write_atomic(&target, guard)
                    }
                }
            }
            .map_err(|e| (UpgradeError::Write(e), None))
        };
        let mut warning = backup.as_deref().map_or_else(String::new, |saved| {
            format!(
                "The previous dive-plan file was backed up as {}.",
                super::project_load::file_name(saved)
            )
        });
        if copy_failed {
            if !warning.is_empty() {
                warning.push(' ');
            }
            if same_plans && backup.is_some() {
                warning.push_str(
                    "Dive plans could not be copied; the previous file was kept as the backup above.",
                );
            } else {
                warning.push_str(
                    "Dive plans could not be copied. The original dive-plan file is unchanged.",
                );
            }
        }
        let new_display_keys = DisplayKeys::for_project(saved_id.as_deref(), Some(&target));
        let mask_path_fallback =
            !to_open_file && self.display_store.has_path_fallback(&new_display_keys);
        let mut file = if written.is_ok() && !detached && !to_open_file {
            self.display_persist.lock_for_rekey()
        } else {
            self.file
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner)
        };
        let fingerprint = match written {
            Ok(fp) => fp,
            Err((error, settled)) => {
                if let Some(saved) = backup {
                    if let Err(rollback) = PlnxStore::rollback_backup(&target_plans, &saved) {
                        return CommandResult::failure(format!("Can't save: {error}. Could not restore the previous dive plans ({rollback}). The backup is at {}.", saved.display()));
                    }
                }
                if let Some(backup_err) = backup_error {
                    return save_failure(
                        "Could not back up the previous dive plans",
                        &target_plans,
                        &backup_err,
                    );
                }
                if let (Some(settled), true) = (settled, to_open_file) {
                    // The original was settled in place (same survey, other
                    // bytes): the next save's guard expects what is there now.
                    let (main, sidecars) = *settled;
                    file.fingerprint = Some(main);
                    file.legacy_sidecars = sidecars;
                }
                return match error {
                    UpgradeError::Write(
                        e @ (WriteError::ExternallyModified { .. } | WriteError::Exists { .. }),
                    ) => {
                        tracing::warn!(error = %e, "Save refused: the file changed on disk");
                        CommandResult::failure(guard_refusal(&e))
                    }
                    UpgradeError::Write(WriteError::Io { error, .. }) => {
                        save_failure("Failed to save", &target, &anyhow::Error::from(error))
                    }
                    e @ (UpgradeError::Unfinished(_)
                    | UpgradeError::Backup(_)
                    | UpgradeError::Plans(_)) => {
                        tracing::error!(error = %e, "Could not prepare the legacy original for its upgrade");
                        CommandResult::failure(format!("Can't save: {e}"))
                    }
                };
            }
        };
        let mut result = CommandResult::success();
        if !warning.is_empty() {
            result.warnings.push(ValidationWarning::plain(
                "DIVE_PLAN_COPY",
                warning,
                WarningSeverity::Warning,
            ));
        }
        if detached {
            drop(file);
            drop(_io_guard);
            drop(proj_guard);
            if let Some(display) = detached_display {
                if !display.is_empty() || mask_path_fallback {
                    if let Err(error) = self
                        .display_persist
                        .save_under_lock(&new_display_keys, &display)
                    {
                        tracing::warn!(
                            error = %error,
                            purpose = "seed display settings for detached copy",
                            "Could not save display settings for detached copy"
                        );
                    }
                }
            }
            self.note_recent_project(&target);
            tracing::info!(path = ?target, "Saved an unlinked copy of a SpeleoDB-managed project");
            return result.with_unlinked_copy_path(target.display().to_string());
        }
        project.id = saved_id;
        project.file_path = Some(target.clone());
        let mutated_mid_save = file.dirty_seq != encoded_dirty_seq;
        if mark_cleared && !mutated_mid_save {
            file.extras.local.speleodb.unpushed_edits = false;
        }
        let (written, saved_v2) = match payload {
            SavePayload::Raw(bytes, layout) => {
                let len = bytes.len();
                (
                    len,
                    SavedV2::Indexed(CachedV2::from_encoded(std::sync::Arc::new(bytes), layout)),
                )
            }
            SavePayload::Indexed(cached) => (cached.byte_len(), SavedV2::Indexed(cached)),
        };
        let cleared_parity = file.legacy_parity.take().is_some();
        if !to_open_file || cleared_parity {
            file.session_id = next_file_session_id();
        }
        file.path = Some(target.clone());
        let display_primary_changed = file.display_keys.primary() != new_display_keys.primary();
        file.display_keys = new_display_keys;
        if display_primary_changed && (!file.display_settings.is_empty() || mask_path_fallback) {
            file.display_needs_seed = true;
            file.display_seq = file.display_seq.saturating_add(1);
        }
        file.saved_bytes = Some((fingerprint.clone(), saved_v2));
        file.fingerprint = Some(fingerprint);
        file.origin = FileOrigin::V2;
        file.upgrade_pending = false;
        file.dirty = mutated_mid_save;
        file.local_pending = false;
        file.local_pending_asks = false;
        file.saved_history = std::mem::take(&mut extras.history);
        file.history_unread = false;
        drop(file);
        drop(_io_guard);
        // An ignore can change through the file lock alone. Use the metadata
        // and dirty sequence actually encoded, even if a newer edit is pending.
        capture(project, extras, encoded_dirty_seq);
        drop(proj_guard);
        if self.display_persist.has_unpersisted_display() {
            if let Err(error) = self.display_persist.flush_now() {
                tracing::warn!(
                    error = %error,
                    purpose = "flush pending display settings after save",
                    "Could not flush display settings to app-data store after save"
                );
            }
        }
        self.initial_save_deferred.store(false, Ordering::Relaxed);
        self.note_recent_project(&target);
        tracing::info!(
            path = ?target,
            bytes = written,
            upgraded = upgrade,
            replaced_legacy = over_legacy,
            purpose = "persist project",
            "Saved project"
        );
        result.saved_path = Some(target.display().to_string());
        result.legacy_converted = converted;
        result.speleodb_unpushed_cleared = mark_cleared.then_some(true);
        result
    }

    /// Put `path` at the head of the recent-projects list and persist it to
    /// config. Takes no state locks other than `recent_projects` + `config`;
    /// callers must NOT hold `project` (the save paths drop it first).
    pub(super) fn note_recent_project(&self, path: &Path) {
        if let Ok(mut recent) = self.recent_projects.lock() {
            let already_head = recent.first().map(PathBuf::as_path) == Some(path);
            if !already_head {
                recent.retain(|p| p != path);
                recent.insert(0, path.to_path_buf());
            }
            if let Ok(mut config) = self.config.lock() {
                recent.truncate(config.general.recent_projects_max);
                // OPT-03: skip redundant `config.save()` (2 `sync_all()` fsyncs)
                // when `path` is already head of `recent_projects` in config.
                if config.general.recent_projects == *recent
                    && !self.recents_save_pending.load(Ordering::Relaxed)
                {
                    return;
                }
                config.general.recent_projects.clone_from(&recent);
                let result = config.save();
                self.recents_save_pending
                    .store(result.is_err(), Ordering::Relaxed);
                if let Err(e) = result {
                    tracing::warn!(
                        error = %e,
                        purpose = "persist recent projects list",
                        "Failed to save config with recent projects"
                    );
                }
            }
        }
    }

    pub(super) fn close_project(&self) -> CommandResult {
        let mut proj = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.close_open_project_locked(&mut proj)
    }

    /// Drop the open project and everything that describes it. The caller
    /// holds the `project` guard (passed in). Unsaved changes are the
    /// caller's to have asked about.
    pub(super) fn close_open_project_locked(&self, project: &mut Option<Project>) -> CommandResult {
        let io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.close_open_project_under_io_lock(project, &io_guard, None)
    }

    /// [`Self::close_open_project_locked`] when the caller already holds
    /// `file_io_lock`. A cache replacement has already saved a snapshot to
    /// the incoming keys and needs only the toggles that arrived since.
    pub(super) fn close_open_project_under_io_lock(
        &self,
        project: &mut Option<Project>,
        _io_guard: &std::sync::MutexGuard<'_, ()>,
        replacement: Option<(&DisplayKeys, u64)>,
    ) -> CommandResult {
        if replacement.is_none() {
            if let Err(error) = self.display_persist.flush_now() {
                tracing::warn!(
                    error = %error,
                    purpose = "flush pending display settings before closing project",
                    "Could not flush pending display settings on project close"
                );
            }
        } else {
            self.display_persist.clear_scheduled_work();
        }
        // Take the final snapshot and end the file session under one lock so
        // no toggle can land between the sequence check and close.
        let outgoing = self.with_file(std::mem::take);
        let (keys, saved_seq) =
            replacement.unwrap_or((&outgoing.display_keys, outgoing.display_persisted_seq));
        if outgoing.display_seq > saved_seq && !keys.is_empty() {
            if let Err(error) = self
                .display_persist
                .save_under_lock(keys, &outgoing.display_settings)
            {
                tracing::warn!(%error, "Could not preserve display toggles made during project close");
            }
        }
        *project = None;
        // A session boundary: the caller holds the `project` guard, which is the
        // bump rule (`speleodb_session`).
        self.bump_speleodb_session();
        self.bump_revision();
        self.set_history_discarded(false);
        let deferred_shots = self.take_deferred_and_clear_unrecognised_shot_kinds();
        if replacement.is_none() {
            self.restore_deferred_unrecognised_shot_kinds(
                outgoing.path,
                outgoing.fingerprint,
                deferred_shots,
            );
        }
        {
            let mut undo_stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            undo_stack.clear();
            undo_stack.set_inherited_through(None);
            // [#303] Back onto the configured entry window.
            undo_stack.use_count_limit();
        }
        *self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.speleodb_set_open_gate(None);
        tracing::info!(purpose = "release project resources", "Project closed");
        CommandResult::success()
    }

    pub(super) fn open_project_path(&self) -> Option<PathBuf> {
        self.open_file_path()
    }

    #[cfg(test)]
    pub(super) fn save_with_byte_cap(&self, byte_cap: usize) -> CommandResult {
        self.save_with(None, None, OnDisk::Checked, byte_cap, |_, _, _| {})
    }
}

/// Whether `path` holds a legacy (SQLite) `.stalx`, read from its first bytes.
/// Anything unreadable or absent is not one.
fn holds_legacy_file(path: &Path) -> bool {
    use std::io::Read as _;
    let mut head = Vec::with_capacity(64);
    crate::persistence::open_regular_nofollow(path)
        .and_then(|(file, _)| file.take(64).read_to_end(&mut head))
        .is_ok_and(|_| {
            crate::persistence::stalx_v2::sniff(&head)
                == crate::persistence::stalx_v2::Format::Legacy
        })
}

pub(super) fn same_file(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ca), Ok(cb)) => ca == cb,
        _ => a == b,
    }
}
