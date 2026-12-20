//! Regression tests for transactional project creation: a failed
//! `do_create_project_full` must leave the active project, undo stack, file
//! state, and SpeleoDB session completely untouched, classify permission
//! failures accurately, handle path collisions before building the wire reply,
//! reject malformed or non-directory paths, bound collision scans, serialize
//! its session commit, and preserve intentionally deferred creation.

use std::path::PathBuf;
use std::sync::atomic::Ordering;
use std::sync::{Arc, Barrier};
use std::time::Duration;

use tempfile::TempDir;

use super::open_file::FileOrigin;
use super::robustness_kit::NullSink;
use super::AppState;
use crate::core::Command;
use crate::models::ShotData;
use crate::persistence::stalx_v2::{write_atomic, DecodeOptions, WriteError};
use crate::test_helpers::isolated_config;

/// Open a saved one-line project A with one recorded undo entry so tests can
/// assert every piece of active session state stays intact on a failed create.
fn open_project_a(state: &AppState, dir: &TempDir) -> PathBuf {
    let a_path = dir.path().join("Colour_check.stalx");
    let created = state
        .do_create_project_full(
            "Colour check".to_string(),
            None,
            None,
            Some(a_path.clone()),
            false,
        )
        .expect("create project A");
    assert_eq!(
        created.project.file_path.as_deref(),
        Some(a_path.to_string_lossy().as_ref())
    );
    let added = state.execute(Command::CreateLine {
        name: Some("Main Line".to_string()),
        surveyor: None,
        date: None,
        color: "#00ff00".to_string(),
        direction: None,
        shots: vec![ShotData {
            length: 12.0,
            azimuth_in: 90.0,
            azimuth_out: 90.0,
            depth_in: 5.0,
            depth_out: 6.0,
            ..ShotData::default()
        }],
        cave_section_id: None,
    });
    assert!(added.success, "add line to A: {:?}", added.error);
    let saved = state.execute(Command::SaveProject { path: None });
    assert!(saved.success, "save A: {:?}", saved.error);
    a_path
}

fn state_with_sink() -> AppState {
    let state = AppState::new().expect("AppState::new");
    state.set_event_sink(Arc::new(NullSink));
    state
}

#[test]
fn failed_create_permission_denied_preserves_active_project_undo_and_session() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);

    let session_before = state.speleodb_session_generation();
    let revision_before = state.current_revision();
    let undo_before = state.get_undo_stack().len();
    let fp_before = state.with_file(|f| f.fingerprint.clone());
    assert!(undo_before >= 1, "project A should have undo history");
    assert!(
        fp_before.is_some(),
        "project A should have a saved fingerprint"
    );

    let target_dir = dir.path().join("denied");
    std::fs::create_dir(&target_dir).expect("mkdir");
    let err = state
        .do_create_project_full_with_writer(
            "New Survey".to_string(),
            None,
            Some(target_dir.clone()),
            None,
            false,
            64,
            |dest, _bytes, _guard| {
                Err(WriteError::Io {
                    stage: crate::persistence::stalx_v2::Stage::CreateTemp,
                    path: dest.to_path_buf(),
                    error: std::io::Error::new(
                        std::io::ErrorKind::PermissionDenied,
                        "permission denied",
                    ),
                })
            },
        )
        .err()
        .expect("permission-denied create must fail");

    assert_eq!(err.code, "PERMISSION", "got error: {err:?}");
    assert!(
        !err.message.starts_with("FS_PERMISSION_DENIED"),
        "raw internal marker must not leak into LoadError.message: {}",
        err.message
    );
    assert_eq!(
        err.details.as_deref(),
        Some(
            target_dir
                .join("New_Survey.stalx")
                .to_string_lossy()
                .as_ref()
        )
    );

    // Active project, line, file state, undo stack, revision, and SpeleoDB
    // session must all remain untouched on project A.
    let proj_after = state.get_project_state().expect("project A still open");
    assert_eq!(proj_after.name, "Colour check");
    assert_eq!(proj_after.lines().len(), 1);
    assert_eq!(proj_after.lines()[0].name.as_deref(), Some("Main Line"));
    assert_eq!(proj_after.file_path.as_deref(), Some(a_path.as_path()));
    assert_eq!(state.speleodb_session_generation(), session_before);
    assert_eq!(state.current_revision(), revision_before);
    assert_eq!(state.get_undo_stack().len(), undo_before);
    assert!(!state.initial_save_deferred());
    assert_eq!(state.with_file(|f| f.origin), FileOrigin::V2);
    assert_eq!(state.with_file(|f| f.fingerprint.clone()), fp_before);

    // Undo and redo still work on project A after the failed create.
    assert!(state.undo().success, "undo on preserved A must succeed");
    assert_eq!(state.get_project_state().expect("A open").lines().len(), 0);
    assert!(state.redo().success, "redo on preserved A must succeed");
    assert_eq!(state.get_project_state().expect("A open").lines().len(), 1);

    // Failed path was never added to recent projects.
    let recents = state.recent_projects.lock().unwrap().clone();
    assert!(!recents.contains(&target_dir.join("New_Survey.stalx")));
}

#[cfg(unix)]
#[test]
fn failed_create_in_real_readonly_folder_classifies_permission_and_keeps_project_a() {
    use std::os::unix::fs::PermissionsExt as _;

    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);

    let ro_dir = dir.path().join("readonly");
    std::fs::create_dir(&ro_dir).expect("mkdir readonly");
    std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o555)).expect("chmod 0555");

    // Root (e.g. CI's check container) ignores mode bits; detect and bail
    // cleanly rather than silently passing without exercising the denial.
    let probe = ro_dir.join(".write-check");
    if std::fs::write(&probe, b"x").is_ok() {
        let _ = std::fs::remove_file(&probe);
        let _ = std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o755));
        eprintln!("skipping real readonly-dir assertion: current uid ignores 0o555 mode bits");
        return;
    }

    let session_before = state.speleodb_session_generation();
    let undo_before = state.get_undo_stack().len();

    let err = state
        .do_create_project_full(
            "New Survey".to_string(),
            None,
            Some(ro_dir.clone()),
            None,
            false,
        )
        .err()
        .expect("create in readonly dir must fail");

    let _ = std::fs::set_permissions(&ro_dir, std::fs::Permissions::from_mode(0o755));

    assert_eq!(err.code, "PERMISSION", "got error: {err:?}");
    let proj_after = state.get_project_state().expect("project A still open");
    assert_eq!(proj_after.name, "Colour check");
    assert_eq!(proj_after.lines().len(), 1);
    assert_eq!(proj_after.file_path.as_deref(), Some(a_path.as_path()));
    assert_eq!(state.speleodb_session_generation(), session_before);
    assert_eq!(state.get_undo_stack().len(), undo_before);
    assert!(!ro_dir.join("New_Survey.stalx").exists());
    assert!(!ro_dir.join("New_Survey.stalx.tmp").exists());
}

#[test]
fn failed_create_generic_io_error_preserves_active_project() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);
    let session_before = state.speleodb_session_generation();
    let undo_before = state.get_undo_stack().len();

    let err = state
        .do_create_project_full_with_writer(
            "Disk Full".to_string(),
            None,
            Some(dir.path().to_path_buf()),
            None,
            false,
            64,
            |dest, _bytes, _guard| {
                Err(WriteError::Io {
                    stage: crate::persistence::stalx_v2::Stage::WriteTemp,
                    path: dest.to_path_buf(),
                    error: std::io::Error::other("no space left on device"),
                })
            },
        )
        .err()
        .expect("disk-full create must fail");

    assert_eq!(err.code, "IO");
    assert!(err.message.contains("no space left on device"));
    let proj = state.get_project_state().expect("A still open");
    assert_eq!(proj.name, "Colour check");
    assert_eq!(proj.lines().len(), 1);
    assert_eq!(proj.file_path.as_deref(), Some(a_path.as_path()));
    assert_eq!(state.speleodb_session_generation(), session_before);
    assert_eq!(state.get_undo_stack().len(), undo_before);
}

#[test]
fn create_handles_existing_and_concurrent_name_collisions_and_reports_final_path() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();

    // Pre-existing non-empty file at Cave.stalx.
    let existing = dir.path().join("Cave.stalx");
    std::fs::write(&existing, b"original-survey-bytes").expect("seed existing");

    // Simulate a concurrent writer snatching Cave_1.stalx right before our
    // first atomic write attempt so Guard::Absent returns WriteError::Exists.
    let raced = dir.path().join("Cave_1.stalx");
    let mut attempts = 0usize;
    let created = state
        .do_create_project_full_with_writer(
            "Cave".to_string(),
            None,
            Some(dir.path().to_path_buf()),
            None,
            false,
            64,
            |dest, bytes, guard| {
                attempts += 1;
                if attempts == 1 {
                    assert_eq!(dest, raced.as_path());
                    std::fs::write(dest, b"raced-writer-bytes").expect("plant race file");
                }
                write_atomic(dest, bytes, guard)
            },
        )
        .expect("collision retry must succeed");

    let expected = dir.path().join("Cave_2.stalx");
    assert_eq!(attempts, 2, "expected initial attempt + 1 collision retry");
    assert_eq!(
        created.project.file_path.as_deref(),
        Some(expected.to_string_lossy().as_ref()),
        "wire reply must report final auto-renamed path"
    );
    assert_eq!(state.open_file_path().as_deref(), Some(expected.as_path()));

    // Neither pre-existing nor raced file was overwritten.
    assert_eq!(std::fs::read(&existing).unwrap(), b"original-survey-bytes");
    assert_eq!(std::fs::read(&raced).unwrap(), b"raced-writer-bytes");

    // The written file decodes cleanly as v2, and a follow-up save uses the
    // stored fingerprint cleanly without external-modification refusal.
    let bytes = std::fs::read(&expected).expect("read written file");
    let decoded =
        crate::persistence::stalx_v2::decode(&bytes, &DecodeOptions::default()).expect("decode v2");
    assert_eq!(decoded.project.name, "Cave");
    assert!(!state.initial_save_deferred());
    assert_eq!(state.with_file(|f| f.origin), FileOrigin::V2);
    assert!(state.with_file(|f| f.fingerprint.is_some()));

    let saved = state.execute(Command::SaveProject { path: None });
    assert!(
        saved.success,
        "follow-up save must succeed: {:?}",
        saved.error
    );
    assert_eq!(
        state.recent_projects.lock().unwrap().first(),
        Some(&expected)
    );
}

#[test]
fn create_replaces_empty_placeholder_unless_populated_before_write() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();

    // Case 1: 0-byte Android SAF placeholder stays empty -> replaced in place.
    let placeholder = dir.path().join("Saf.stalx");
    std::fs::write(&placeholder, b"").expect("seed 0-byte placeholder");
    let created = state
        .do_create_project_full(
            "Saf".to_string(),
            None,
            None,
            Some(placeholder.clone()),
            false,
        )
        .expect("replace empty placeholder");
    assert_eq!(
        created.project.file_path.as_deref(),
        Some(placeholder.to_string_lossy().as_ref())
    );
    assert!(std::fs::metadata(&placeholder).unwrap().len() > 0);

    // Case 2: 0-byte placeholder gets populated by another program before write
    // -> must NOT overwrite it; auto-renames to _1 instead.
    let raced_placeholder = dir.path().join("SafRaced.stalx");
    std::fs::write(&raced_placeholder, b"").expect("seed 0-byte placeholder");
    let mut first = true;
    let created2 = state
        .do_create_project_full_with_writer(
            "SafRaced".to_string(),
            None,
            None,
            Some(raced_placeholder.clone()),
            false,
            64,
            |dest, bytes, guard| {
                if first {
                    first = false;
                    std::fs::write(dest, b"populated-by-other").expect("populate placeholder");
                }
                write_atomic(dest, bytes, guard)
            },
        )
        .expect("populated placeholder must fall back to numbered sibling");

    let expected2 = dir.path().join("SafRaced_1.stalx");
    assert_eq!(
        created2.project.file_path.as_deref(),
        Some(expected2.to_string_lossy().as_ref())
    );
    assert_eq!(
        std::fs::read(&raced_placeholder).unwrap(),
        b"populated-by-other"
    );
}

#[test]
fn deferred_create_reserves_free_path_without_writing_and_commits_cleanly() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let _a_path = open_project_a(&state, &dir);
    let session_before = state.speleodb_session_generation();

    let taken = dir.path().join("Deferred.stalx");
    std::fs::write(&taken, b"existing").expect("seed taken path");

    let created = state
        .do_create_project_full(
            "Deferred".to_string(),
            Some("Yucatan".to_string()),
            Some(dir.path().to_path_buf()),
            None,
            true,
        )
        .expect("deferred create must succeed");

    let expected = dir.path().join("Deferred_1.stalx");
    assert_eq!(
        created.project.file_path.as_deref(),
        Some(expected.to_string_lossy().as_ref())
    );
    assert!(
        !expected.exists(),
        "deferred create must not write a file yet"
    );
    assert!(state.initial_save_deferred());
    assert_eq!(state.with_file(|f| f.origin), FileOrigin::New);
    assert!(state.with_file(|f| f.fingerprint.is_none()));
    assert_eq!(state.get_undo_stack().len(), 0);
    assert_ne!(state.speleodb_session_generation(), session_before);
    assert!(!state.recent_projects.lock().unwrap().contains(&expected));

    // Saving later materializes the reserved path and clears the deferred flag.
    let saved = state.execute(Command::SaveProject { path: None });
    assert!(
        saved.success,
        "first save after deferred create: {:?}",
        saved.error
    );
    assert!(expected.exists());
    assert!(!state.initial_save_deferred());
    assert_eq!(state.with_file(|f| f.origin), FileOrigin::V2);
    assert_eq!(
        state.recent_projects.lock().unwrap().first(),
        Some(&expected)
    );
}

#[test]
fn cancelled_create_after_write_cleans_up_file_and_preserves_project_a() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);
    let session_before = state.speleodb_session_generation();
    let undo_before = state.get_undo_stack().len();

    let err = state
        .do_create_project_full_with_writer(
            "Cancelled".to_string(),
            None,
            Some(dir.path().to_path_buf()),
            None,
            false,
            64,
            |dest, bytes, guard| {
                let fp = write_atomic(dest, bytes, guard)?;
                // Cancel the active load token right after the file hits disk, before commit.
                if let Some(token) = state.active_loading.lock().unwrap().as_ref() {
                    token.store(true, Ordering::SeqCst);
                }
                Ok(fp)
            },
        )
        .err()
        .expect("cancelled create must return CANCELLED");

    assert_eq!(err.code, "CANCELLED");
    assert!(
        !dir.path().join("Cancelled.stalx").exists(),
        "uncommitted brand-new file should be cleaned up on cancellation"
    );
    let proj = state.get_project_state().expect("project A preserved");
    assert_eq!(proj.name, "Colour check");
    assert_eq!(proj.lines().len(), 1);
    assert_eq!(proj.file_path.as_deref(), Some(a_path.as_path()));
    assert_eq!(state.speleodb_session_generation(), session_before);
    assert_eq!(state.get_undo_stack().len(), undo_before);
}

#[test]
fn create_commit_serializes_behind_command_lock() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = Arc::new(state_with_sink());
    let _a_path = open_project_a(&state, &dir);

    let wrote_barrier = Arc::new(Barrier::new(2));
    let cmd_guard = state.command_lock.lock().expect("lock command_lock");

    let state_bg = Arc::clone(&state);
    let dir_path = dir.path().to_path_buf();
    let barrier_bg = Arc::clone(&wrote_barrier);
    let handle = std::thread::spawn(move || {
        state_bg.do_create_project_full_with_writer(
            "Serialized".to_string(),
            None,
            Some(dir_path),
            None,
            false,
            64,
            |dest, bytes, guard| {
                let fp = write_atomic(dest, bytes, guard)?;
                barrier_bg.wait();
                Ok(fp)
            },
        )
    });

    // Wait until the candidate file has been written to disk, while we still
    // hold command_lock: project A must STILL be the active project until we
    // release command_lock.
    wrote_barrier.wait();
    std::thread::sleep(Duration::from_millis(20));
    assert_eq!(
        state.get_project_state().expect("A still active").name,
        "Colour check",
        "commit must wait for command_lock before replacing project A"
    );
    assert!(dir.path().join("Serialized.stalx").exists());

    drop(cmd_guard);
    let created = handle
        .join()
        .expect("thread join")
        .expect("serialized create succeeds");
    assert_eq!(created.project.name, "Serialized");
    assert_eq!(
        state.get_project_state().expect("B active").name,
        "Serialized"
    );
}

#[test]
fn create_rejects_malformed_save_paths_empty_names_and_file_parents() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);
    let session_before = state.speleodb_session_generation();

    // Malformed explicit save_path values with no normal leaf filename.
    for bad in [
        PathBuf::from(""),
        PathBuf::from("/"),
        PathBuf::from("."),
        PathBuf::from(".."),
        dir.path().join(".."),
    ] {
        let err = state
            .do_create_project_full(
                "Valid Name".to_string(),
                None,
                None,
                Some(bad.clone()),
                false,
            )
            .err()
            .unwrap_or_else(|| panic!("expected invalid save_path {bad:?} to fail"));
        assert_eq!(err.code, "IO");
    }

    // Empty name must be rejected even when an explicit save_path is supplied.
    let err = state
        .do_create_project_full(
            "   ".to_string(),
            None,
            None,
            Some(dir.path().join("EmptyName.stalx")),
            false,
        )
        .err()
        .expect("blank name with save_path must fail");
    assert_eq!(err.code, "IO");
    assert!(err.message.contains("cannot be empty"));

    // Existing directory matching the target `.stalx` path must be rejected.
    let dir_target = dir.path().join("DirTarget.stalx");
    std::fs::create_dir(&dir_target).expect("mkdir target");
    let err = state
        .do_create_project_full(
            "DirTarget".to_string(),
            None,
            None,
            Some(dir_target.clone()),
            false,
        )
        .err()
        .expect("directory at target path must fail");
    assert_eq!(err.code, "IO");
    assert!(err.message.contains("is a directory"));

    // A regular file as parent directory must fail for BOTH immediate and deferred create.
    let regular_file = dir.path().join("not_a_dir");
    std::fs::write(&regular_file, b"file").expect("write regular file");
    for deferred in [false, true] {
        let err = state
            .do_create_project_full(
                "Child".to_string(),
                None,
                None,
                Some(regular_file.join("Child.stalx")),
                deferred,
            )
            .err()
            .expect("regular file parent must fail");
        assert_eq!(err.code, "IO");
        assert!(err.message.contains("not a directory"));
    }

    // Project A and session must remain completely intact after all rejections.
    let proj = state.get_project_state().expect("A still open");
    assert_eq!(proj.name, "Colour check");
    assert_eq!(proj.file_path.as_deref(), Some(a_path.as_path()));
    assert_eq!(state.speleodb_session_generation(), session_before);
}

#[cfg(unix)]
#[test]
fn deferred_create_fails_with_permission_on_unsearchable_directory() {
    use std::os::unix::fs::PermissionsExt as _;

    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);

    let locked_dir = dir.path().join("no_search");
    std::fs::create_dir(&locked_dir).expect("mkdir");
    std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o000))
        .expect("chmod 0000");

    // Root ignores mode bits; detect and skip cleanly.
    if std::fs::symlink_metadata(locked_dir.join("probe.stalx"))
        .err()
        .is_some_and(|e| e.kind() == std::io::ErrorKind::NotFound)
    {
        let _ = std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755));
        eprintln!("skipping unsearchable-dir assertion: current uid ignores 0o000 mode bits");
        return;
    }

    let err = state
        .do_create_project_full(
            "Deferred Denied".to_string(),
            None,
            Some(locked_dir.clone()),
            None,
            true,
        )
        .err()
        .expect("deferred create in 0o000 dir must fail");
    let _ = std::fs::set_permissions(&locked_dir, std::fs::Permissions::from_mode(0o755));

    assert_eq!(err.code, "PERMISSION", "got error: {err:?}");
    let proj = state.get_project_state().expect("A preserved");
    assert_eq!(proj.name, "Colour check");
    assert_eq!(proj.file_path.as_deref(), Some(a_path.as_path()));
}

#[test]
fn create_collision_scan_fails_boundedly_when_cap_is_exhausted() {
    let _cfg = isolated_config();
    let dir = TempDir::new().expect("tempdir");
    let state = state_with_sink();
    let a_path = open_project_a(&state, &dir);

    std::fs::write(dir.path().join("Busy.stalx"), b"0").expect("seed base");
    for i in 1..=3 {
        std::fs::write(dir.path().join(format!("Busy_{i}.stalx")), b"x").expect("seed sibling");
    }

    let err = state
        .do_create_project_full_with_writer(
            "Busy".to_string(),
            None,
            Some(dir.path().to_path_buf()),
            None,
            false,
            3,
            write_atomic,
        )
        .err()
        .expect("exhausted scan cap must fail");

    assert_eq!(err.code, "IO");
    assert!(err.message.contains("after scanning 3 candidates"));
    let proj = state.get_project_state().expect("A preserved");
    assert_eq!(proj.name, "Colour check");
    assert_eq!(proj.file_path.as_deref(), Some(a_path.as_path()));
}
