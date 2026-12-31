use super::display_store::DisplayKeys;
use super::open_file::{FileOrigin, FileState, SavedV2};
use super::AppState;
use crate::core::loading::{
    is_path_not_found, is_permission_denied, CreateProjectFullResult, DisplaySettings, LoadError,
    LoadingPhase, ProgressEmitter,
};
use crate::core::CommandResult;
use crate::models::survey::Project;
use crate::persistence::stalx_v2::{
    write_atomic, CachedV2, Fingerprint, Guard, History, Mode, ValidatedProject, WriteError,
};
use anyhow::Result;
use std::path::{Path, PathBuf};
use std::sync::Arc;

/// Maximum consecutive `WriteError::Exists` collisions retried while claiming
/// a free path for a new project.
const MAX_COLLISION_RETRIES: usize = 64;

/// Maximum `_N` sibling slots scanned when searching for an available project
/// path so a directory stuffed with colliding names cannot spin unboundedly.
const MAX_COLLISION_SCAN: usize = 10_000;

/// Classify an I/O failure encountered while creating a new project's folder
/// or initial file into the matching [`LoadError`].
fn classify_create_io_error(context: &str, target: &Path, err: &anyhow::Error) -> LoadError {
    let target_str = target.display().to_string();
    if is_permission_denied(err) {
        tracing::warn!(
            path = ?target,
            stage = context,
            classification = "permission_denied",
            chain = %crate::core::loading::error_chain(err),
            purpose = "create new project safely",
            "Project creation denied by filesystem permissions"
        );
        return LoadError::permission(format!("{context}: {err}"), &target_str);
    }
    if is_path_not_found(err) {
        tracing::warn!(
            path = ?target,
            stage = context,
            classification = "path_not_found",
            chain = %crate::core::loading::error_chain(err),
            purpose = "create new project safely",
            "Project creation target folder is not reachable"
        );
        return LoadError::with_details(
            "IO",
            format!(
                "Cannot create project at {target_str}: the folder does not exist or the drive \
                 is not connected"
            ),
            target_str,
        );
    }
    tracing::warn!(
        path = ?target,
        stage = context,
        classification = "other",
        chain = %crate::core::loading::error_chain(err),
        purpose = "create new project safely",
        "Project creation failed with I/O error"
    );
    LoadError::with_details("IO", format!("{context}: {err}"), target_str)
}

/// Ensure `dir` exists and is a directory, preserving permission classification
/// on failure.
fn ensure_directory(dir: &Path, context: &str) -> Result<(), LoadError> {
    if dir.as_os_str().is_empty() {
        return Ok(());
    }
    match dir.try_exists() {
        Ok(true) if !dir.is_dir() => Err(LoadError::with_details(
            "IO",
            format!("Path is not a directory: {}", dir.display()),
            dir.display().to_string(),
        )),
        Ok(true) => Ok(()),
        Ok(false) => std::fs::create_dir_all(dir)
            .map_err(|e| classify_create_io_error(context, dir, &anyhow::Error::from(e))),
        Err(e) => Err(classify_create_io_error(
            context,
            dir,
            &anyhow::Error::from(e),
        )),
    }
}

/// Validate an explicit `save_path` supplied by the caller and ensure it ends
/// with `.stalx`. Rejects empty paths, root paths, and `.`/`..` components that
/// have no normal file name.
fn normalize_explicit_save_path(path: PathBuf) -> Result<PathBuf, LoadError> {
    let valid_leaf = matches!(path.components().next_back(), Some(std::path::Component::Normal(s)) if !s.is_empty());
    if !valid_leaf {
        return Err(LoadError::new(
            "IO",
            format!("Invalid project file path: {}", path.display()),
        ));
    }
    if path.extension().is_none_or(|ext| ext != "stalx") {
        Ok(path.with_extension("stalx"))
    } else {
        Ok(path)
    }
}

/// True when `path` is a 0-byte regular file (not a symlink): Android's SAF
/// creates an empty placeholder at the chosen URI before returning it.
fn is_empty_placeholder(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file() && m.len() == 0)
}

/// Build `<parent>/<stem>_<index>.<ext>` (or without extension) for collision
/// avoidance from the original requested `base_path`.
fn numbered_candidate_path(base_path: &Path, index: usize) -> PathBuf {
    let parent = base_path.parent().map(Path::to_path_buf);
    let stem = base_path
        .file_stem()
        .map(|s| s.to_string_lossy().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "project".to_string());
    let extension = base_path
        .extension()
        .map(|ext| ext.to_string_lossy().to_string())
        .filter(|ext| !ext.is_empty());
    let candidate_name = if let Some(ext) = &extension {
        format!("{stem}_{index}.{ext}")
    } else {
        format!("{stem}_{index}")
    };
    if let Some(parent_dir) = &parent {
        parent_dir.join(&candidate_name)
    } else {
        PathBuf::from(&candidate_name)
    }
}

/// Return the next free `<stem>_<index>.<ext>` starting at `start_index`,
/// along with the following index to try if a concurrent writer races it.
/// Only `ErrorKind::NotFound` counts as free; metadata errors such as
/// `PermissionDenied` or `NotADirectory` fail immediately, and the scan is
/// bounded by `max_scan` and checks `is_cancelled`.
fn next_numbered_candidate_checked(
    base_path: &Path,
    start_index: usize,
    max_scan: usize,
    is_cancelled: &impl Fn() -> bool,
) -> Result<(PathBuf, usize), LoadError> {
    let mut index = start_index.max(1);
    while index <= max_scan {
        if is_cancelled() {
            return Err(LoadError::cancelled());
        }
        let candidate = numbered_candidate_path(base_path, index);
        match std::fs::symlink_metadata(&candidate) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let next_index = index.saturating_add(1);
                return Ok((candidate, next_index));
            }
            Err(e) => {
                return Err(classify_create_io_error(
                    "Cannot inspect project path",
                    &candidate,
                    &anyhow::Error::from(e),
                ));
            }
            Ok(_) => {
                let Some(next) = index.checked_add(1) else {
                    break;
                };
                index = next;
            }
        }
    }
    Err(LoadError::with_details(
        "IO",
        format!(
            "Could not find an available filename for {} after scanning {max_scan} candidates",
            base_path.display()
        ),
        base_path.display().to_string(),
    ))
}

/// Inspect `base_path` and select an available destination path for a new
/// project, refusing existing directories and classifying metadata errors.
/// Returns `(selected_path, next_suffix_index, is_empty_placeholder)`.
fn select_initial_candidate(
    base_path: &Path,
    max_scan: usize,
    is_cancelled: &impl Fn() -> bool,
) -> Result<(PathBuf, usize, bool), LoadError> {
    match std::fs::symlink_metadata(base_path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            Ok((base_path.to_path_buf(), 1, false))
        }
        Err(e) => Err(classify_create_io_error(
            "Cannot inspect project path",
            base_path,
            &anyhow::Error::from(e),
        )),
        Ok(meta) if meta.is_dir() => Err(LoadError::with_details(
            "IO",
            format!("Path is a directory: {}", base_path.display()),
            base_path.display().to_string(),
        )),
        Ok(meta) if meta.is_file() && meta.len() == 0 => Ok((base_path.to_path_buf(), 1, true)),
        Ok(_) => {
            let (free, next_idx) =
                next_numbered_candidate_checked(base_path, 1, max_scan, is_cancelled)?;
            tracing::warn!(
                requested_path = ?base_path,
                selected_path = ?free,
                purpose = "avoid overwriting existing project on create",
                "Project path already exists; using auto-renamed path"
            );
            Ok((free, next_idx, false))
        }
    }
}

/// A candidate file written to disk before committing the new project into
/// `AppState`.
struct WrittenCandidate {
    path: PathBuf,
    fingerprint: Fingerprint,
    replaced_placeholder: bool,
}

/// Remove a brand-new file that was written to disk before a cancelled or
/// aborted commit, ONLY if the path is still a regular file (not a symlink or
/// FIFO) holding the exact bytes we wrote.
fn cleanup_uncommitted_file(created: &WrittenCandidate) {
    if created.replaced_placeholder {
        return;
    }
    let regular_same_len = std::fs::symlink_metadata(&created.path)
        .is_ok_and(|m| m.is_file() && m.len() == created.fingerprint.len);
    if !regular_same_len {
        return;
    }
    let unchanged = Fingerprint::matches_path(&created.path, &created.fingerprint).unwrap_or(false);
    if unchanged {
        if let Err(e) = std::fs::remove_file(&created.path) {
            tracing::debug!(
                path = ?created.path,
                error = %e,
                "Could not remove uncommitted new-project file after cancellation"
            );
        }
    }
}

/// Write `bytes` for a brand-new project at `base_path` (or the next free
/// `_N` sibling on collision), using `Guard::Absent` (or an empty-file
/// `Guard::Expect` for a 0-byte placeholder) so an existing project is never
/// overwritten. Retries boundedly if another writer races the chosen name.
fn write_new_project_candidate(
    base_path: &Path,
    bytes: &[u8],
    max_scan: usize,
    is_cancelled: &impl Fn() -> bool,
    mut writer: impl FnMut(&Path, &[u8], Guard<'_>) -> Result<Fingerprint, WriteError>,
) -> Result<WrittenCandidate, LoadError> {
    let empty_fp = Fingerprint::of(&[], None);
    let (mut target, mut next_index, mut empty_placeholder) =
        select_initial_candidate(base_path, max_scan, is_cancelled)?;

    for _attempt in 0..=MAX_COLLISION_RETRIES {
        if is_cancelled() {
            return Err(LoadError::cancelled());
        }
        let guard = if empty_placeholder {
            Guard::Expect(&empty_fp)
        } else {
            Guard::Absent
        };
        match writer(&target, bytes, guard) {
            Ok(fingerprint) => {
                return Ok(WrittenCandidate {
                    path: target,
                    fingerprint,
                    replaced_placeholder: empty_placeholder,
                });
            }
            Err(WriteError::Exists { .. }) => {
                let (free, next_idx) =
                    next_numbered_candidate_checked(base_path, next_index, max_scan, is_cancelled)?;
                tracing::warn!(
                    requested_path = ?target,
                    selected_path = ?free,
                    purpose = "avoid overwriting existing project on concurrent create",
                    "Project path was taken before initial write; retrying with auto-renamed path"
                );
                target = free;
                next_index = next_idx;
                empty_placeholder = false;
            }
            Err(WriteError::ExternallyModified {
                found_len: None, ..
            }) if empty_placeholder => {
                // The 0-byte placeholder disappeared before we replaced it:
                // retry the same path as a fresh file.
                empty_placeholder = false;
            }
            Err(WriteError::ExternallyModified { .. }) if empty_placeholder => {
                // Another program wrote content into the 0-byte placeholder
                // before we could replace it: move to the next free sibling.
                let (free, next_idx) =
                    next_numbered_candidate_checked(base_path, next_index, max_scan, is_cancelled)?;
                tracing::warn!(
                    requested_path = ?target,
                    selected_path = ?free,
                    purpose = "avoid overwriting populated placeholder on create",
                    "Empty placeholder was populated before initial write; using auto-renamed path"
                );
                target = free;
                next_index = next_idx;
                empty_placeholder = false;
            }
            Err(WriteError::Io { error, .. }) => {
                return Err(classify_create_io_error(
                    "Failed to write new project",
                    &target,
                    &anyhow::Error::from(error),
                ));
            }
            Err(e @ WriteError::ExternallyModified { .. }) => {
                return Err(LoadError::with_details(
                    "IO",
                    format!("Failed to write new project: {e}"),
                    target.display().to_string(),
                ));
            }
        }
    }

    Err(LoadError::with_details(
        "IO",
        format!(
            "Failed to write new project: could not claim an available path for {}",
            base_path.display()
        ),
        base_path.display().to_string(),
    ))
}

impl AppState {
    /// Resolve the project file path from a name and optional directory,
    /// returning a classified [`LoadError`] on failure.
    fn resolve_project_path_for_create(
        &self,
        name: &str,
        directory: Option<&PathBuf>,
    ) -> Result<PathBuf, LoadError> {
        // Validate name is not empty
        if name.trim().is_empty() {
            return Err(LoadError::new("IO", "Project name cannot be empty"));
        }

        // Sanitize the project name for filesystem use
        let sanitized_name: String = name
            .chars()
            .map(|c| if c.is_ascii_alphanumeric() { c } else { '_' })
            .collect();

        // Remove leading/trailing whitespace and ensure not empty after sanitization
        let sanitized_name = sanitized_name.trim();
        if sanitized_name.is_empty() {
            return Err(LoadError::new(
                "IO",
                "Project name must contain at least one alphanumeric character",
            ));
        }

        // Determine the directory to use
        let dir = if let Some(d) = directory {
            // Validate the provided directory is a directory (or doesn't exist yet)
            match d.try_exists() {
                Ok(true) if !d.is_dir() => {
                    return Err(LoadError::new(
                        "IO",
                        format!("Path is not a directory: {}", d.display()),
                    ));
                }
                Ok(_) => d.clone(),
                Err(e) => {
                    return Err(classify_create_io_error(
                        "Cannot access project directory",
                        d,
                        &anyhow::Error::from(e),
                    ));
                }
            }
        } else {
            // Default to user's documents/stalagmight directory, with fallbacks.
            // 1. app_dirs (Tauri path resolver - works on Android)
            // 2. directories crate (desktop pre-setup fallback)
            // 3. $HOME/Documents
            let documents_dir = crate::app_dirs::document_dir()
                .map(Path::to_path_buf)
                .or_else(|| {
                    directories::UserDirs::new()
                        .and_then(|ud| ud.document_dir().map(Path::to_path_buf))
                })
                .or_else(|| {
                    std::env::var("HOME")
                        .ok()
                        .map(|h| PathBuf::from(h).join("Documents"))
                })
                .ok_or_else(|| LoadError::new("IO", "Could not determine documents directory"))?;

            let app_dir = documents_dir.join("stalagmight");

            // Ensure the app default directory exists.
            ensure_directory(&app_dir, "Failed to create default project directory")?;

            app_dir
        };

        // Build the full path with .stalx extension
        let filename = format!("{sanitized_name}.stalx");
        let full_path = dir.join(filename);

        Ok(full_path)
    }

    /// Return an available project path by appending `_N` before the extension when needed.
    ///
    /// Examples:
    /// - `Cave.stalx` -> `Cave_1.stalx` (if `Cave.stalx` exists)
    /// - `Cave_1.stalx` -> `Cave_2.stalx` (if both previous files exist)
    pub(super) fn next_available_project_path(path: &PathBuf) -> PathBuf {
        if std::fs::symlink_metadata(path).is_err() {
            return path.clone();
        }
        // Treat 0-byte regular files as non-existent: Android's SAF
        // (ACTION_CREATE_DOCUMENT) creates an empty placeholder at the chosen
        // path before returning.
        if is_empty_placeholder(path) {
            return path.clone();
        }

        next_numbered_candidate_checked(path, 1, MAX_COLLISION_SCAN, &|| false)
            .map_or_else(|_| path.clone(), |(candidate, _)| candidate)
    }

    /// The display settings a new project starts with (written into the
    /// file's `local` member).
    fn default_display_settings() -> Vec<(&'static str, String)> {
        let d = DisplaySettings::default();
        vec![
            ("showStations", d.show_stations.to_string()),
            ("showSectionNames", d.show_line_names.to_string()),
            ("showStationLabels", d.show_station_labels.to_string()),
            ("showShotData", d.show_shot_data.to_string()),
            ("showReferenceShots", d.show_reference_shots.to_string()),
            ("showJumps", d.show_jumps.to_string()),
            ("showZeroDatum", d.show_zero_datum.to_string()),
            ("showGrid", d.show_grid.to_string()),
            ("showSatellite", d.show_satellite.to_string()),
            ("showDepthGradient", d.show_depth_gradient.to_string()),
            ("gridSpacing", d.grid_spacing.to_string()),
        ]
    }

    /// Build the initial [`FileState`] for a new project (default display
    /// settings in memory, `FileOrigin::New`).
    fn new_project_file_state(project: &Project) -> FileState {
        let mut file_state = FileState::default();
        file_state.display_keys =
            DisplayKeys::for_project(project.id.as_deref(), project.file_path.as_deref());
        for (key, value) in Self::default_display_settings() {
            file_state.display_settings.insert(key.to_string(), value);
        }
        file_state.persisted_display = file_state.display_settings.clone();
        file_state
    }

    /// Commit a new project and its prepared [`FileState`] into the active
    /// session under one `project` guard acquisition.
    fn commit_new_project(
        &self,
        project: Project,
        mut file_state: FileState,
        initial_save_deferred: bool,
    ) {
        // Release any lock held by the previously open project before locking
        // `self.project`, matching `commit_opened` in `project_load.rs`.
        self.speleodb_release_held_lock_detached();
        let mut proj = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        file_state.path = project.file_path.clone();
        file_state.display_keys =
            DisplayKeys::for_project(project.id.as_deref(), project.file_path.as_deref());
        file_state.session_id = super::open_file::next_file_session_id();
        file_state.persisted_display = file_state.display_settings.clone();
        {
            let _io_guard = self
                .file_io_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) = self.display_persist.flush_now() {
                tracing::warn!(
                    error = %error,
                    purpose = "flush pending display settings before creating new project",
                    "Could not flush pending display settings before switching to new project"
                );
            }
            *proj = Some(project);
            let mut file = self
                .file
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            *file = file_state;
        }
        self.bump_speleodb_session();
        self.bump_revision();
        {
            let mut undo_stack = self
                .undo_stack
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            undo_stack.clear();
            undo_stack.set_inherited_through(None);
            undo_stack.use_count_limit();
        }
        *self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
        self.speleodb_set_open_gate(None);
        self.set_history_discarded(false);
        self.initial_save_deferred
            .store(initial_save_deferred, std::sync::atomic::Ordering::Relaxed);
        drop(proj);
    }

    /// `Command::CreateProject`: a new project in memory, no file.
    pub(super) fn create_project(&self, name: String, location: Option<String>) -> CommandResult {
        let mut project = Project::new(name, location);
        project.settings.validation = self.get_config().validation;
        tracing::info!(
            project_name = %project.name,
            purpose = "start new project",
            "Project created in memory"
        );
        let file_state = Self::new_project_file_state(&project);
        self.commit_new_project(project, file_state, false);
        CommandResult::success()
    }

    /// Rename the project and set its validation thresholds (one undo step).
    pub fn update_project_settings(
        &self,
        name: String,
        validation: crate::config::ValidationConfig,
    ) -> CommandResult {
        let permit = match self.begin_edit("Update Local settings") {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        let linked = self.speleo_link().is_some();
        let result = self.run_recorded(
            &permit,
            |p| super::commands::Record::of(p, &crate::core::Command::UpdateProjectSettings),
            |project, _| {
                if linked && project.name != name {
                    return Err("Linked project names are managed by SpeleoDB".to_string());
                }
                project.name = name;
                project.settings.validation = validation;
                Ok(())
            },
        );
        result.map_or_else(|f| f, |r| r.into_result(|()| CommandResult::success()))
    }

    /// Set the entrance elevation (one undo step).
    pub fn set_surface_elevation(&self, elevation: Option<f64>) -> CommandResult {
        if elevation.is_some_and(|v| !v.is_finite()) {
            return CommandResult::failure("Elevation must be a finite number".to_string());
        }
        let permit = match self.begin_edit("Set entrance elevation") {
            Ok(permit) => permit,
            Err(refused) => return refused,
        };
        let result = self.run_recorded(
            &permit,
            |p| super::commands::Record::of(p, &crate::core::Command::SetSurfaceElevation),
            |project, _| {
                project.settings.surface_elevation = elevation;
                Ok(())
            },
        );
        result.map_or_else(|f| f, |r| r.into_result(|()| CommandResult::success()))
    }

    /// Create a project with progress reporting (the `create_project_full`
    /// IPC): a new project at a free path, written as version 2 at once
    /// unless `defer_initial_save` (in which case the first save or import
    /// writes it).
    ///
    /// Never mutates the active project, undo stack, file state or session
    /// generation until the candidate's initial write (when required) has
    /// succeeded; the session swap itself is serialized under `command_lock`
    /// and committed in one `project` guard span.
    pub fn do_create_project_full(
        &self,
        name: String,
        project_location: Option<String>,
        save_directory: Option<PathBuf>,
        save_path: Option<PathBuf>,
        defer_initial_save: bool,
    ) -> Result<CreateProjectFullResult, LoadError> {
        self.do_create_project_full_with_writer(
            name,
            project_location,
            save_directory,
            save_path,
            defer_initial_save,
            MAX_COLLISION_SCAN,
            write_atomic,
        )
    }

    /// [`Self::do_create_project_full`] with a pluggable atomic writer and
    /// collision-scan cap so tests can inject path collisions, bounds, and
    /// cancellation windows cleanly.
    #[expect(
        clippy::too_many_arguments,
        reason = "internal test seam mirrors do_create_project_full plus scan cap and writer"
    )]
    pub(super) fn do_create_project_full_with_writer(
        &self,
        name: String,
        project_location: Option<String>,
        save_directory: Option<PathBuf>,
        save_path: Option<PathBuf>,
        defer_initial_save: bool,
        max_collision_scan: usize,
        writer: impl FnMut(&Path, &[u8], Guard<'_>) -> Result<Fingerprint, WriteError>,
    ) -> Result<CreateProjectFullResult, LoadError> {
        let sink = self
            .get_event_sink()
            .ok_or_else(|| LoadError::internal("EventSink not initialized"))?;
        let cancel_token = self.start_new_load();
        let mut progress = ProgressEmitter::new_for_create(sink, Arc::clone(&cancel_token));
        let fail = |e: LoadError| {
            self.clear_active_load(&cancel_token);
            Err(e)
        };

        progress.start_phase(LoadingPhase::CreatingFile);
        if name.trim().is_empty() {
            return fail(LoadError::new("IO", "Project name cannot be empty"));
        }
        let base_path = if let Some(path) = save_path {
            match normalize_explicit_save_path(path) {
                Ok(path) => path,
                Err(e) => return fail(e),
            }
        } else {
            match self.resolve_project_path_for_create(&name, save_directory.as_ref()) {
                Ok(path) => path,
                Err(e) => return fail(e),
            }
        };
        if progress.is_cancelled() {
            return fail(LoadError::cancelled());
        }
        progress.complete_phase(LoadingPhase::CreatingFile);

        progress.start_phase(LoadingPhase::InitializingProject);
        let mut project = Project::new(name.clone(), project_location);
        project.settings.validation = self.get_config().validation;
        let mut file_state = Self::new_project_file_state(&project);
        let validated = match ValidatedProject::validate(&project) {
            Ok(validated) => validated,
            Err(violations) => {
                let first = &violations[0];
                return fail(LoadError::new(
                    "IO",
                    format!("Can't create project: {first}"),
                ));
            }
        };
        progress.complete_phase(LoadingPhase::InitializingProject);

        progress.start_phase(LoadingPhase::SavingSettings);
        if progress.is_cancelled() {
            return fail(LoadError::cancelled());
        }

        // Ensure the parent directory exists only after name validation,
        // invariant validation, and cancellation checks have passed.
        if let Some(parent) = base_path.parent() {
            if let Err(e) = ensure_directory(parent, "Failed to create directory") {
                return fail(e);
            }
        }

        // Prepare the final path and write the candidate file (when immediate
        // save is requested) BEFORE touching any active session state.
        let is_cancelled = || cancel_token.load(std::sync::atomic::Ordering::SeqCst);
        let (final_path, created_file) = if defer_initial_save {
            match select_initial_candidate(&base_path, max_collision_scan, &is_cancelled) {
                Ok((available, _, _)) => (available, None),
                Err(e) => return fail(e),
            }
        } else {
            let mut extras = file_state.extras.clone();
            extras.generator = super::project_io::generator();
            extras.history = History::default();
            let (bytes, _, layout) =
                match crate::persistence::stalx_v2::encode_validated_with_layout(
                    validated,
                    &extras,
                    Mode::Normal,
                ) {
                    Ok(encoded) => encoded,
                    Err(e) => {
                        return fail(LoadError::new(
                            "IO",
                            format!("Failed to encode new project: {e}"),
                        ));
                    }
                };
            let written = match write_new_project_candidate(
                &base_path,
                &bytes,
                max_collision_scan,
                &is_cancelled,
                writer,
            ) {
                Ok(written) => written,
                Err(e) => return fail(e),
            };
            let saved_v2 = SavedV2::Indexed(CachedV2::from_encoded(Arc::from(bytes), layout));
            file_state.saved_bytes = Some((written.fingerprint.clone(), saved_v2));
            file_state.fingerprint = Some(written.fingerprint.clone());
            file_state.origin = FileOrigin::V2;
            file_state.upgrade_pending = false;
            file_state.dirty = false;
            file_state.local_pending = false;
            file_state.local_pending_asks = false;
            file_state.saved_history = extras.history;
            file_state.history_unread = false;
            (written.path.clone(), Some(written))
        };

        // Build the wire payload AFTER collision resolution and write so the
        // frontend always receives the authoritative final path.
        project.file_path = Some(final_path.clone());
        let wire = project.project_wire();

        // Serialize the session switch against concurrent commands/undo/redo,
        // re-check cancellation, then commit atomically under one project lock.
        let Ok(cmd_guard) = self.command_lock.lock() else {
            if let Some(created) = created_file.as_ref() {
                cleanup_uncommitted_file(created);
            }
            return fail(LoadError::internal("Failed to acquire command lock"));
        };
        if progress.is_cancelled() {
            drop(cmd_guard);
            if let Some(created) = created_file.as_ref() {
                cleanup_uncommitted_file(created);
            }
            return fail(LoadError::cancelled());
        }
        self.commit_new_project(project, file_state, defer_initial_save);
        drop(cmd_guard);

        if !defer_initial_save {
            self.note_recent_project(&final_path);
        }
        progress.complete_phase(LoadingPhase::SavingSettings);
        let loading_id = progress.loading_id();
        self.clear_active_load(&cancel_token);
        tracing::info!(
            path = ?final_path,
            name = %name,
            deferred = defer_initial_save,
            "Project created via create_project_full"
        );
        Ok(CreateProjectFullResult {
            loading_id,
            project: wire,
            display_settings: DisplaySettings::default(),
        })
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used, clippy::expect_used)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    impl AppState {
        fn resolve_project_path(
            &self,
            name: &str,
            directory: Option<&PathBuf>,
        ) -> Result<PathBuf, String> {
            self.resolve_project_path_for_create(name, directory)
                .map_err(|e| e.message)
        }
    }

    #[test]
    fn resolve_project_path_sanitizes_and_validates() {
        let state = AppState::new().unwrap();
        let temp_dir = TempDir::new().unwrap();

        let resolved = state
            .resolve_project_path("New/Project?Name", Some(&temp_dir.path().to_path_buf()))
            .expect("resolve path");
        assert_eq!(resolved.parent(), Some(temp_dir.path()));
        assert_eq!(
            resolved.extension().and_then(|ext| ext.to_str()),
            Some("stalx")
        );
        let filename = resolved.file_name().unwrap_or_default().to_string_lossy();
        assert!(
            filename.contains("New_Project_Name"),
            "expected sanitized filename, got {filename}"
        );

        let err = state
            .resolve_project_path("", Some(&temp_dir.path().to_path_buf()))
            .expect_err("empty name should fail");
        assert!(err.contains("Project name cannot be empty"));

        let file = tempfile::NamedTempFile::new().unwrap();
        let err = state
            .resolve_project_path("Valid", Some(&file.path().to_path_buf()))
            .expect_err("file path should be rejected");
        assert!(err.contains("Path is not a directory"));
    }

    #[test]
    fn resolve_project_path_whitespace_only_name() {
        let state = AppState::new().unwrap();
        let temp_dir = TempDir::new().unwrap();
        let err = state
            .resolve_project_path("   ", Some(&temp_dir.path().to_path_buf()))
            .expect_err("whitespace-only name should fail");
        assert!(err.contains("cannot be empty"), "got: {err}");
    }

    #[test]
    fn resolve_project_path_non_alphanumeric_only() {
        let state = AppState::new().unwrap();
        let temp_dir = TempDir::new().unwrap();
        // Non-alphanumeric chars get replaced with '_', but '_' passes sanitization.
        // The sanitizer only rejects empty-after-trim. Characters like '@' → '_' survive.
        let resolved = state
            .resolve_project_path("@#$%^&", Some(&temp_dir.path().to_path_buf()))
            .unwrap();
        let filename = resolved.file_name().unwrap().to_str().unwrap();
        assert_eq!(
            filename, "______.stalx",
            "special chars should be replaced with underscores"
        );
    }

    #[test]
    fn resolve_project_path_default_directory() {
        let state = AppState::new().unwrap();
        let result = state.resolve_project_path("TestProject", None);
        assert!(
            result.is_ok(),
            "should resolve with default dir: {:?}",
            result.err()
        );
        let path = result.unwrap();
        // Must be absolute: a relative default (e.g. "./stalagmight/...") breaks
        // saving. Regression guard for app_dirs::document_dir() returning "."
        // instead of None and short-circuiting the $HOME/Documents fallback.
        assert!(
            path.is_absolute(),
            "default project path must be absolute: {}",
            path.display()
        );
        assert_eq!(
            path.file_name().unwrap().to_str().unwrap(),
            "TestProject.stalx"
        );
        let parent = path.parent().expect("default path should have parent");
        assert_eq!(parent.file_name().unwrap().to_str().unwrap(), "stalagmight");
    }

    #[test]
    fn resolve_project_path_replaces_spaces_and_symbols_with_underscores() {
        let state = AppState::new().unwrap();
        let temp_dir = TempDir::new().unwrap();
        let resolved = state
            .resolve_project_path("My Cave-2024", Some(&temp_dir.path().to_path_buf()))
            .unwrap();
        let filename = resolved.file_name().unwrap().to_str().unwrap();
        assert_eq!(filename, "My_Cave_2024.stalx");
    }

    #[test]
    fn resolve_project_path_creates_nonexistent_default_dir() {
        let state = AppState::new().unwrap();
        // Use the default directory path (None) - should succeed even if
        // the app documents subdirectory needs to be created.
        let result = state.resolve_project_path("CreateDirTest", None).unwrap();
        let parent = result.parent().expect("default path should have parent");
        assert!(parent.exists(), "default app directory should exist");
        assert_eq!(parent.file_name().unwrap().to_str().unwrap(), "stalagmight");
    }

    #[test]
    fn set_surface_elevation_sets_clears_and_rejects_non_finite() {
        let state = AppState::new().unwrap();
        assert!(
            state
                .create_project("Elevation Test".to_string(), None)
                .success
        );

        // Not recorded by default.
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            None
        );

        // Set a value.
        let set = state.set_surface_elevation(Some(42.5));
        assert!(set.success, "{:?}", set.error);
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            Some(42.5)
        );

        // Clear back to None.
        let clear = state.set_surface_elevation(None);
        assert!(clear.success, "{:?}", clear.error);
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            None
        );

        // Reject non-finite input at the boundary.
        for bad in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
            let result = state.set_surface_elevation(Some(bad));
            assert!(!result.success, "expected {bad} to be rejected");
            assert_eq!(
                state
                    .project
                    .lock()
                    .unwrap()
                    .as_ref()
                    .unwrap()
                    .settings
                    .surface_elevation,
                None,
                "a rejected value must not be stored"
            );
        }
    }

    #[test]
    fn set_surface_elevation_undo_restores_prior_value() {
        let state = AppState::new().unwrap();
        assert!(
            state
                .create_project("Elevation Undo Test".to_string(), None)
                .success
        );

        assert!(state.set_surface_elevation(Some(10.0)).success);
        assert!(state.set_surface_elevation(Some(20.0)).success);
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            Some(20.0)
        );

        let undo = state.undo();
        assert!(undo.success, "{:?}", undo.error);
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            Some(10.0),
            "undo must restore the prior elevation"
        );

        let redo = state.redo();
        assert!(redo.success, "{:?}", redo.error);
        assert_eq!(
            state
                .project
                .lock()
                .unwrap()
                .as_ref()
                .unwrap()
                .settings
                .surface_elevation,
            Some(20.0),
            "redo must reapply the edit"
        );
    }

    #[test]
    fn next_available_project_path_adds_incrementing_suffix() {
        let temp_dir = TempDir::new().unwrap();
        let base_path = temp_dir.path().join("Collision.stalx");
        let first_suffix = temp_dir.path().join("Collision_1.stalx");

        std::fs::write(&base_path, b"base").unwrap();
        std::fs::write(&first_suffix, b"first").unwrap();

        let available = AppState::next_available_project_path(&base_path);
        assert_eq!(available, temp_dir.path().join("Collision_2.stalx"));
    }
}
