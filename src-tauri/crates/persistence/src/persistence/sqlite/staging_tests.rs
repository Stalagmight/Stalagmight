//! The file a save builds before renaming it over the project: written without
//! SQLite's journal and syncs, but otherwise the file any other write makes.

use tempfile::TempDir;

use super::{inject_into_next_staging, Database, SCHEMA_VERSION};
use crate::models::{Project, SectionData, ShotData};

fn sample_project() -> Project {
    let mut project = Project::new("Staged".to_string(), Some("Nowhere".to_string()));
    for (name, shots) in [("Main", 40), ("Side", 3)] {
        project.add_section(SectionData {
            name: Some(name.to_string()),
            color: "#336699".to_string(),
            shots: (0..shots)
                .map(|i| ShotData {
                    length: f64::from(i) + 2.5,
                    ..ShotData::default()
                })
                .collect(),
            ..SectionData::default()
        });
    }
    project.ensure_shot_uuids();
    project
}

fn text_pragma(db: &Database, name: &str) -> String {
    db.conn
        .query_row(&format!("PRAGMA {name}"), [], |row| {
            row.get::<_, rusqlite::types::Value>(0)
        })
        .map(|value| match value {
            rusqlite::types::Value::Integer(i) => i.to_string(),
            rusqlite::types::Value::Text(text) => text,
            other => format!("{other:?}"),
        })
        .unwrap()
}

#[test]
fn a_staging_file_is_one_unsynced_unjournaled_transaction() {
    let dir = TempDir::new().unwrap();
    let (_temp, mut staging) = Database::open_staging(&dir.path().join("cave.stalx")).unwrap();
    let live = Database::open(&dir.path().join("cave.stalx")).unwrap();

    assert_eq!(text_pragma(&staging, "synchronous"), "0");
    assert_eq!(text_pragma(&staging, "journal_mode"), "off");
    assert_eq!(text_pragma(&staging, "cache_size"), "-64000");
    assert_eq!(text_pragma(&staging, "foreign_keys"), "1");
    // The project's own file keeps SQLite's defaults: its writes happen in place.
    assert_eq!(text_pragma(&live, "synchronous"), "2");
    assert_eq!(text_pragma(&live, "journal_mode"), "delete");

    // Every write a save makes joins the transaction opened with the file.
    staging.save_project(&sample_project()).unwrap();
    staging.save_display_setting("showGrid", "true").unwrap();
    staging.save_resolved_warnings_bulk(&[]).unwrap();
    staging
        .replace_history_stacks_with_timestamps(
            vec![("{}".to_string(), "{}".to_string(), None)],
            Vec::new(),
        )
        .unwrap();
    assert!(
        !staging.conn.is_autocommit(),
        "a write committed on its own"
    );
}

#[test]
fn a_finished_staging_file_is_an_ordinary_project_file() {
    let dir = TempDir::new().unwrap();
    let project = sample_project();
    let (path, mut staging) = Database::open_staging(&dir.path().join("cave.stalx")).unwrap();
    staging.save_project(&project).unwrap();
    staging.save_display_setting("showGrid", "true").unwrap();
    staging.finish_staging(&path).unwrap();

    assert_eq!(
        std::fs::read_dir(dir.path()).unwrap().count(),
        1,
        "no journal beside it"
    );
    let db = Database::open_existing(&path).unwrap();
    assert_eq!(text_pragma(&db, "journal_mode"), "delete");
    assert_eq!(text_pragma(&db, "user_version"), SCHEMA_VERSION.to_string());
    assert!(db.full_integrity_check().unwrap().is_empty());
    assert_eq!(serde_json::to_value(db.load_project().unwrap()).unwrap(), {
        let mut plain = Database::open(&dir.path().join("plain.stalx")).unwrap();
        plain.save_project(&project).unwrap();
        serde_json::to_value(plain.load_project().unwrap()).unwrap()
    });
    assert_eq!(
        db.load_display_settings().unwrap().get("showGrid"),
        Some(&"true".to_string())
    );
}

/// Without a journal, a staging connection on an existing project would corrupt
/// it if anything went wrong.
#[test]
fn overlapping_saves_stage_independently_and_never_appear_as_backups() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("cave.stalx");
    Database::open(&path)
        .unwrap()
        .save_project(&sample_project())
        .unwrap();
    let before = std::fs::read(&path).unwrap();

    let (a, mut first) = Database::open_staging(&path).unwrap();
    let (b, mut second) = Database::open_staging(&path).unwrap();
    assert_ne!(&*a, &*b);
    assert_eq!(
        a.parent().unwrap().canonicalize().unwrap(),
        dir.path().canonicalize().unwrap()
    );
    assert!(a.file_name().unwrap().to_string_lossy().starts_with('.'));
    first
        .save_project(&Project::new("One".to_owned(), None))
        .unwrap();
    second
        .save_project(&Project::new("Two".to_owned(), None))
        .unwrap();
    second.finish_staging(&b).unwrap();
    first.finish_staging(&a).unwrap();
    assert_eq!(
        Database::open_existing(&a)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "One"
    );
    assert_eq!(
        Database::open_existing(&b)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "Two"
    );
    assert!(Database::list_backups(&path).is_empty());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn an_injected_fault_hits_one_staging_file_only() {
    let dir = TempDir::new().unwrap();
    inject_into_next_staging(
        "CREATE TRIGGER fault BEFORE INSERT ON shots BEGIN SELECT RAISE(FAIL, 'injected'); END;",
    );
    let (_first, mut first) = Database::open_staging(&dir.path().join("first.tmp")).unwrap();
    assert!(first.save_project(&sample_project()).is_err());
    let (_second, mut second) = Database::open_staging(&dir.path().join("second.tmp")).unwrap();
    second.save_project(&sample_project()).unwrap();
}

/// A failed write outside a staging file still leaves nothing behind: the
/// helper that joins an outer transaction opens its own when there is none.
#[test]
fn a_failed_write_to_a_project_file_still_rolls_back() {
    let dir = TempDir::new().unwrap();
    let mut db = Database::open(&dir.path().join("cave.stalx")).unwrap();
    db.save_project(&sample_project()).unwrap();
    db.conn
        .execute_batch(
            "CREATE TRIGGER fault BEFORE INSERT ON loop_closures \
             BEGIN SELECT RAISE(FAIL, 'injected'); END; \
             CREATE TRIGGER late BEFORE INSERT ON project_settings \
             BEGIN SELECT RAISE(FAIL, 'injected'); END;",
        )
        .unwrap();

    let mut renamed = sample_project();
    renamed.name = "Renamed".to_string();
    renamed.sections.truncate(1);
    db.save_project(&renamed).unwrap_err();

    assert!(db.conn.is_autocommit());
    let kept = db.load_project().unwrap();
    assert_eq!(kept.name, "Staged");
    assert_eq!(kept.sections.len(), 2);
}

#[cfg(unix)]
#[test]
fn a_symlinked_destination_directory_is_supported() {
    let dir = TempDir::new().unwrap();
    let alias = dir.path().join("alias");
    std::os::unix::fs::symlink(dir.path(), &alias).unwrap();
    let (path, mut db) = Database::open_staging(&alias.join("output.stalx")).unwrap();
    db.save_project(&sample_project()).unwrap();
    db.finish_staging(&path).unwrap();
    assert_eq!(path.parent().unwrap(), dir.path().canonicalize().unwrap());
}

#[test]
fn save_recognizes_uppercase_loop_closure_columns() {
    let mut db = Database::in_memory().unwrap();
    for column in ["closure_id", "strategy", "is_aligned"] {
        db.conn
            .execute_batch(&format!(
                "ALTER TABLE loop_closures RENAME COLUMN {column} TO {};",
                column.to_ascii_uppercase()
            ))
            .unwrap();
    }
    db.save_project(&sample_project()).unwrap();
}

#[cfg(unix)]
#[test]
fn staging_sync_and_permissions_refuse_a_symlink() {
    use std::os::unix::fs::{symlink, PermissionsExt as _};
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("target");
    std::fs::write(&target, b"unchanged").unwrap();
    std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o600)).unwrap();
    let alias = dir.path().join("alias");
    symlink(&target, &alias).unwrap();
    let (_path, db) = Database::open_staging(&target).unwrap();
    assert!(db.finish_staging(&alias).is_err());
    assert!(Database::apply_save_permissions(&alias, &dir.path().join("new")).is_err());
    assert_eq!(
        target.metadata().unwrap().permissions().mode() & 0o777,
        0o600
    );
}
