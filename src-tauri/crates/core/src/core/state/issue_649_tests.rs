//! [#649] The app's own paths into a project refuse a `.stalx` a newer schema
//! saved, leave it byte-for-byte as it was, and change no session state.
//!
//! All data is synthetic: projects built in memory, saved by this build, then
//! re-stamped as if a newer build had written them. No fixture is read or
//! written.

use std::path::{Path, PathBuf};
use std::sync::Arc;

use tempfile::TempDir;

use super::AppState;
use crate::core::events::EventSink;
use crate::models::{NewerSchema, Project};
use crate::persistence::{Database, SCHEMA_VERSION};

/// The load needs a sink for its progress events; nothing listens here.
struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _event: &str, _payload: serde_json::Value) {}

    fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
        false
    }
}

/// A saved project at `dir/name`, stamped `version`.
fn project_file(dir: &TempDir, name: &str, version: i32) -> PathBuf {
    let path = dir.path().join(name);
    {
        let mut db = Database::open(&path).unwrap();
        db.save_project(&Project::new(name.to_string(), None))
            .unwrap();
    }
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.pragma_update(None, "user_version", version).unwrap();
    path
}

fn bytes(path: &Path) -> Vec<u8> {
    std::fs::read(path).unwrap()
}

#[test]
fn the_load_refuses_a_newer_project_with_its_own_code() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir, "newer.stalx", SCHEMA_VERSION + 1);
    let before = bytes(&path);
    let state = AppState::new().unwrap();
    state.set_event_sink(Arc::new(NullSink));

    let Err(err) = state.do_load_project_full(path.clone()) else {
        panic!("a project from a newer schema must not load");
    };

    assert_eq!(err.code, "NEWER_SCHEMA", "{}", err.message);
    let newer = NewerSchema {
        file: "newer.stalx".to_string(),
        found: SCHEMA_VERSION + 1,
        supported: SCHEMA_VERSION,
    };
    // The payload the frontend renders its string from, and the same wording in
    // the message for anything that only relays it.
    assert_eq!(err.newer_schema.as_ref(), Some(&newer));
    assert_eq!(err.message, newer.to_string());
    assert_eq!(
        err.details.as_deref(),
        Some(path.display().to_string().as_str())
    );
    assert_eq!(bytes(&path), before);
    assert!(
        state.project.lock().unwrap().is_none(),
        "no project was installed"
    );
    assert!(
        state.database.lock().unwrap().is_none(),
        "no database was installed"
    );
}

/// The JSON format a newer Stalagmight saves gets the same prompt: not the
/// corrupt-file one, whose repair would be offered a file nothing is wrong with.
#[test]
fn the_load_refuses_a_json_project_with_the_same_code() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("json.stalx");
    let json = br#"{"format":"stalx","version":2,"solver":1}"#;
    std::fs::write(&path, json).unwrap();
    let state = AppState::new().unwrap();
    state.set_event_sink(Arc::new(NullSink));

    let Err(err) = state.do_load_project_full(path.clone()) else {
        panic!("a JSON project must not load");
    };

    assert_eq!(err.code, "NEWER_SCHEMA", "{}", err.message);
    assert_eq!(
        err.newer_schema,
        Some(NewerSchema {
            file: "json.stalx".to_string(),
            found: SCHEMA_VERSION + 1,
            supported: SCHEMA_VERSION,
        })
    );
    assert_eq!(bytes(&path), json);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// The legacy open (the cache replace's recovery reopen) refuses it too, and
/// names the remedy in its message.
#[test]
fn the_legacy_open_refuses_a_newer_project() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir, "legacy.stalx", SCHEMA_VERSION + 1);
    let before = bytes(&path);
    let state = AppState::new().unwrap();

    let result = state.open_project(path.clone());

    assert!(!result.success);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|e| e.contains("Update Stalagmight to open it.")),
        "{:?}",
        result.error
    );
    assert_eq!(bytes(&path), before);
    assert!(state.project.lock().unwrap().is_none());
}

#[test]
fn a_merge_with_a_newer_source_writes_nothing() {
    let dir = TempDir::new().unwrap();
    let current = project_file(&dir, "current.stalx", SCHEMA_VERSION);
    let newer = project_file(&dir, "newer.stalx", SCHEMA_VERSION + 1);
    let (current_before, newer_before) = (bytes(&current), bytes(&newer));
    let output = dir.path().join("merged.stalx");
    let state = AppState::new().unwrap();

    let result = state.merge_projects(
        vec![current.clone(), newer.clone()],
        output.clone(),
        "Merged".to_string(),
        true,
    );

    assert!(!result.success);
    assert!(
        result
            .error
            .as_deref()
            .is_some_and(|e| e.contains("newer version of Stalagmight")),
        "{:?}",
        result.error
    );
    assert!(!output.exists(), "no merged file");
    assert!(!output.with_extension("stalx.tmp").exists(), "no temp file");
    // `archive_originals` must not have moved either source.
    assert_eq!(bytes(&current), current_before);
    assert_eq!(bytes(&newer), newer_before);
}

/// Renaming a project from the Recents panel writes into the file by path.
#[test]
fn renaming_a_newer_project_by_path_writes_nothing() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir, "rename.stalx", SCHEMA_VERSION + 1);
    let before = bytes(&path);
    let state = AppState::new().unwrap();

    let result = state.set_project_name_for_path(path.clone(), "Renamed".to_string());

    assert!(!result.success, "{result:?}");
    assert_eq!(bytes(&path), before);
}

#[test]
fn loading_a_newer_file_does_not_replay_its_hot_journal() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir, "newer.stalx", 19);
    let journal = path.with_extension("stalx-journal");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE project SET name='interrupted';
        CREATE TABLE filler (data TEXT); INSERT INTO filler VALUES(hex(zeroblob(40000)));",
    )
    .unwrap();
    let before = bytes(&path);
    let log = bytes(&journal);
    drop(conn);
    std::fs::write(&path, &before).unwrap();
    std::fs::write(&journal, &log).unwrap();
    assert!(Database::open_for_metadata(&path).is_err());
    let state = AppState::new().unwrap();
    state.set_event_sink(Arc::new(NullSink));
    let error = state.do_load_project_full(path.clone()).err().unwrap();
    assert_eq!(error.code, "NEWER_SCHEMA");
    assert_eq!(bytes(&path), before);
    assert_eq!(bytes(&journal), log);
}
