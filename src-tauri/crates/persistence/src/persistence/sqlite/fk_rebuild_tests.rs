//! The rebuild that gives a file from before schema v2 its foreign keys: nothing
//! the file holds may be lost, and the result must be a file that saves.
//!
//! All data is synthetic: projects built in memory and saved by this build, then
//! re-stamped or rebuilt by hand in an older shape.

use tempfile::TempDir;

use super::{Database, ResolvedWarning, SCHEMA_VERSION};
use crate::models::{
    AzimuthReference, ClosureStrategy, CorrectionSource, GpsCoordinates, LoopClosure,
    NorthReference, Project, SectionData, ShotData, StationKey, StationRef, ZeroDatum,
};

/// A project that fills every table the rebuild touches, and the station tables
/// it does not, with values in every column that was added over the years.
fn full_project() -> Project {
    let mut project = Project::new("Ancient".to_string(), None);
    for (name, shots) in [("Main", 4), ("Side", 3)] {
        project.add_section(SectionData {
            name: Some(name.to_string()),
            color: "#336699".to_string(),
            shots: (0..shots)
                .map(|i| ShotData {
                    length: 5.0 + f64::from(i),
                    ..ShotData::default()
                })
                .collect(),
            ..SectionData::default()
        });
    }
    project.ensure_shot_uuids();
    project.sections[0].azimuth_reference = Some(AzimuthReference {
        north: NorthReference::Magnetic,
        correction: 12.5,
        source: CorrectionSource::Manual,
    });
    project.sections[0].reverse_parity = true;
    let (main, side) = (project.sections[0].id, project.sections[1].id);
    let key = |project: &Project, section, station| -> StationKey {
        project
            .key_for_ref(StationRef::new(section, station))
            .unwrap()
    };
    let (a, b) = (key(&project, main, 4), key(&project, side, 3));
    project.loop_closures.push(LoopClosure {
        id: 7,
        station_a: a.clone(),
        station_b: b.clone(),
        path_length: 30.0,
        misclosure_distance: 0.5,
        error_percentage: 1.7,
        horizontal_misclosure: 0.4,
        vertical_misclosure: 0.3,
        strategy: ClosureStrategy::Batch,
        is_aligned: true,
    });
    project.zero_datums.push(ZeroDatum {
        station_ref: key(&project, main, 0),
        gps: GpsCoordinates {
            latitude: 20.5,
            longitude: -87.25,
            depth_reference: 0.0,
        },
        accuracy_m: None,
        entrance: None,
    });
    project.station_comments.insert(a, "a comment".to_string());
    project.station_names.insert(b, "B3".to_string());
    project.section_offsets.insert(side, (1.5, 2.5));
    project
}

/// `project` saved, with one ignored warning, as a file that claims `version`.
fn file_claiming(dir: &TempDir, project: &Project, version: i32) -> std::path::PathBuf {
    let path = dir.path().join("ancient.stalx");
    let mut db = Database::open(&path).unwrap();
    db.save_project(project).unwrap();
    db.save_resolved_warnings_bulk(&[ResolvedWarning {
        section_id: project.sections[0].id,
        shot_id: 1,
        warning_code: "SHORT_SHOT".to_string(),
        resolved_at: chrono::Utc::now(),
        resolved_comment: Some("checked".to_string()),
        shot_uuid: project.sections[0].shots[1].uuid.clone(),
    }])
    .unwrap();
    db.conn
        .execute_batch(&format!(
            "UPDATE project SET schema_version = {version}; PRAGMA user_version = 0;"
        ))
        .unwrap();
    path
}

/// Every table that names a parent table in a foreign key, with that parent.
fn references(db: &Database) -> Vec<(String, String)> {
    db.conn
        .prepare(
            "SELECT m.name, f.\"table\" FROM sqlite_master AS m, \
             pragma_foreign_key_list(m.name) AS f WHERE m.type = 'table' ORDER BY m.name",
        )
        .unwrap()
        .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap()
}

fn pragma(db: &Database, name: &str) -> i64 {
    db.conn
        .query_row(&format!("PRAGMA {name}"), [], |row| row.get(0))
        .unwrap()
}

#[test]
fn a_rebuilt_file_keeps_every_column_and_every_reference() {
    let dir = TempDir::new().unwrap();
    let project = full_project();
    let path = file_claiming(&dir, &project, 1);
    let before = {
        let db = Database::open_for_metadata(&path).unwrap();
        serde_json::to_value(db.load_project().unwrap()).unwrap()
    };

    let mut db = Database::open_existing(&path).unwrap();

    assert_eq!(pragma(&db, "user_version"), i64::from(SCHEMA_VERSION));
    let loaded = db.load_project().unwrap();
    assert_eq!(serde_json::to_value(&loaded).unwrap(), before);
    // Spelled out, because these are the ones the rebuild is known to drop when
    // it names its columns by hand, and a test that compares two losses passes.
    assert_eq!(
        loaded.sections[0].azimuth_reference,
        project.sections[0].azimuth_reference
    );
    assert_eq!(
        loaded.sections[0].shots[2].uuid,
        project.sections[0].shots[2].uuid
    );
    assert!(loaded.loop_closures[0].is_aligned);
    assert_eq!(loaded.station_comments.len(), 1);
    assert_eq!(loaded.station_names.len(), 1);
    let ignored = db.load_resolved_warnings().unwrap();
    assert_eq!(ignored.len(), 1);
    assert_eq!(ignored[0].shot_uuid, project.sections[0].shots[1].uuid);

    let references = references(&db);
    for table in ["station_comments", "station_names", "shots"] {
        assert!(references.iter().any(|(from, _)| from == table), "{table}");
    }
    assert!(
        references.iter().all(|(_, to)| to == "sections"),
        "{references:?}"
    );

    // The proof that no reference dangles: every table is emptied and refilled.
    db.save_project(&loaded).unwrap();
    assert_eq!(
        serde_json::to_value(db.load_project().unwrap()).unwrap(),
        before
    );
    let index: i64 = db
        .conn
        .query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE name = 'idx_shots_section' AND tbl_name = 'shots'",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(index, 1);
}

/// The shape the first builds wrote: no foreign keys, few columns, and the
/// virtual flag as a boolean under its first name.
#[test]
fn a_file_of_the_first_shape_is_rebuilt() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("first.stalx");
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(
            "CREATE TABLE project (id INTEGER PRIMARY KEY, name TEXT NOT NULL, location TEXT,
                 created_at TEXT NOT NULL, modified_at TEXT NOT NULL,
                 schema_version INTEGER NOT NULL);
             INSERT INTO project VALUES (1, 'First', NULL, '2025-01-01T00:00:00Z',
                 '2025-01-01T00:00:00Z', 1);
             CREATE TABLE sections (id INTEGER PRIMARY KEY, name TEXT, surveyor TEXT, date TEXT,
                 color TEXT NOT NULL, created_at TEXT NOT NULL);
             INSERT INTO sections VALUES (3, 'Main', 'Ann', '2025-01-01', '#ff0000',
                 '2025-01-01T00:00:00Z');
             CREATE TABLE shots (id INTEGER PRIMARY KEY, section_id INTEGER NOT NULL,
                 sequence_order INTEGER NOT NULL, azimuth_in REAL NOT NULL,
                 azimuth_out REAL NOT NULL, length REAL NOT NULL, depth_in REAL NOT NULL,
                 depth_out REAL NOT NULL, pitch_in REAL, pitch_out REAL, left_distance REAL,
                 right_distance REAL, up_distance REAL, down_distance REAL, comment TEXT,
                 is_virtual INTEGER NOT NULL DEFAULT 0, marker_index INTEGER, temperature REAL);
             INSERT INTO shots (section_id, sequence_order, azimuth_in, azimuth_out, length,
                 depth_in, depth_out, is_virtual)
                 VALUES (3, 0, 10, 10, 5, 0, 0, 0), (3, 1, 20, 20, 6, 0, 0, -1);
             CREATE TABLE undo_stack (id INTEGER PRIMARY KEY, sequence INTEGER NOT NULL,
                 command_json TEXT NOT NULL, undo_data_json TEXT NOT NULL,
                 executed_at TEXT NOT NULL);",
        )
        .unwrap();

    // `open`, not `open_existing`: it creates every current table first, so the
    // station tables already reference `sections` when the rebuild starts.
    let mut db = Database::open(&path).unwrap();

    let kinds: Vec<i64> = db
        .conn
        .prepare("SELECT kind FROM shots ORDER BY sequence_order")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    assert_eq!(kinds, [0, 1], "any true flag is a virtual shot");
    let project = db.load_project().unwrap();
    assert_eq!(project.sections[0].shots.len(), 2);
    db.save_project(&project).unwrap();
}

/// A table this build does not know may reference `sections` too.
#[test]
fn a_table_this_build_does_not_know_keeps_its_rows_and_its_reference() {
    let dir = TempDir::new().unwrap();
    let project = full_project();
    let path = file_claiming(&dir, &project, 1);
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch(&format!(
            "CREATE TABLE cave_sections (section_id INTEGER NOT NULL, label TEXT,
                 FOREIGN KEY (section_id) REFERENCES sections(id) ON DELETE CASCADE);
             INSERT INTO cave_sections VALUES ({}, 'kept');",
            project.sections[0].id
        ))
        .unwrap();

    let mut db = Database::open_existing(&path).unwrap();

    assert_eq!(db.unknown_tables().unwrap(), ["cave_sections"]);
    assert!(references(&db).contains(&("cave_sections".to_string(), "sections".to_string())));
    // Rewriting `sections` would cascade into that row, so it is refused.
    let loaded = db.load_project().unwrap();
    db.save_project(&loaded).unwrap_err();
    let label: String = db
        .conn
        .query_row("SELECT label FROM cave_sections", [], |row| row.get(0))
        .unwrap();
    assert_eq!(label, "kept");
}

/// A rebuild that fails half way changes nothing, and leaves the connection
/// enforcing foreign keys.
#[test]
fn a_failed_rebuild_rolls_back_and_restores_the_pragmas() {
    let db = Database::in_memory().unwrap();
    db.conn
        .execute_batch(
            // `color` may be NULL here, which the current table does not accept.
            "DROP TABLE sections;
             CREATE TABLE sections (id INTEGER PRIMARY KEY, color TEXT, created_at TEXT);
             INSERT INTO sections VALUES (1, NULL, '2025-01-01T00:00:00Z');",
        )
        .unwrap();

    db.rebuild_tables_with_foreign_keys().unwrap_err();

    assert_eq!(pragma(&db, "foreign_keys"), 1);
    assert_eq!(pragma(&db, "legacy_alter_table"), 0);
    assert!(db.conn.is_autocommit(), "no transaction left open");
    assert!(!db.table_exists("sections_old").unwrap());
    let rows: i64 = db
        .conn
        .query_row("SELECT COUNT(*) FROM sections", [], |row| row.get(0))
        .unwrap();
    assert_eq!(rows, 1);
}
