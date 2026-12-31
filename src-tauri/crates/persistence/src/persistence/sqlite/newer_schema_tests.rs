//! [#649] Every opener refuses a `.stalx` a newer schema saved, and leaves it
//! byte-for-byte as it was.
//!
//! All data is synthetic: a project built in memory, saved by this build, then
//! re-stamped as if a newer build had written it. No fixture is read or written.

use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::{Database, NewerSchema, SCHEMA_VERSION};
use crate::models::Project;

/// How a file claims its version: the stamp, or (files from before the pragma)
/// the project row with the stamp left at 0.
#[derive(Clone, Copy)]
enum Claim {
    Stamp,
    ProjectRow,
}

/// A `.stalx` that claims `SCHEMA_VERSION + 1`, with one undo row so a history
/// cleanup on open would show in its bytes.
fn newer_file(dir: &TempDir, name: &str, claim: Claim) -> PathBuf {
    let path = dir.path().join(name);
    let mut db = Database::open(&path).unwrap();
    db.save_project(&Project::new("Newer".to_string(), None))
        .unwrap();
    db.save_undo_stack_with_timestamps(vec![(
        r#"{"type":"close_project"}"#.to_string(),
        r#"{"InverseCommand":{"type":"close_project"}}"#.to_string(),
        None,
    )])
    .unwrap();
    match claim {
        Claim::Stamp => db.set_user_version(SCHEMA_VERSION + 1).unwrap(),
        Claim::ProjectRow => {
            db.conn
                .execute(
                    "UPDATE project SET schema_version = ?1",
                    [SCHEMA_VERSION + 1],
                )
                .unwrap();
            db.set_user_version(0).unwrap();
        }
    }
    drop(db);
    path
}

fn assert_refused_as_newer(result: anyhow::Result<Database>, file: &str, what: &str) {
    let Err(err) = result else {
        panic!("{what}: a file from a newer schema must be refused");
    };
    let newer = err
        .chain()
        .find_map(|cause| cause.downcast_ref::<NewerSchema>())
        .unwrap_or_else(|| panic!("{what}: refused for the wrong reason: {err:#}"));
    assert_eq!(
        *newer,
        NewerSchema {
            file: file.to_string(),
            found: SCHEMA_VERSION + 1,
            supported: SCHEMA_VERSION,
        },
        "{what}"
    );
}

fn bytes(path: &Path) -> Vec<u8> {
    std::fs::read(path).unwrap()
}

#[test]
fn every_project_opener_refuses_a_newer_file_and_leaves_it_unchanged() {
    for claim in [Claim::Stamp, Claim::ProjectRow] {
        let dir = TempDir::new().unwrap();
        let path = newer_file(&dir, "newer.stalx", claim);
        let before = bytes(&path);

        let name = "newer.stalx";
        assert_refused_as_newer(Database::open(&path), name, "open");
        assert_refused_as_newer(Database::open_existing(&path), name, "open_existing");
        assert_refused_as_newer(
            Database::open_existing_untrusted(&path, 1 << 20, std::time::Duration::from_secs(5)),
            name,
            "open_existing_untrusted",
        );
        assert_refused_as_newer(Database::open_readonly(&path), name, "open_readonly");

        assert_eq!(bytes(&path), before, "a refused open wrote into the file");
        // The history cleanup the open used to run is the write most likely to
        // land; read it back on a connection that runs no migration.
        let db = Database::open_for_metadata(&path).unwrap();
        assert_eq!(db.load_undo_stack_with_timestamps().unwrap().len(), 1);
    }
}

/// The recents list reads metadata through `open_for_metadata`, which must keep
/// working so a newer project stays listed; opening it is what refuses.
#[test]
fn a_newer_file_still_reads_for_the_recents_list() {
    let dir = TempDir::new().unwrap();
    let path = newer_file(&dir, "listed.stalx", Claim::Stamp);
    let before = bytes(&path);

    let meta = Database::open_for_metadata(&path)
        .unwrap()
        .load_metadata(path.clone())
        .unwrap();
    assert_eq!(meta.name, "Newer");
    assert_eq!(bytes(&path), before);
}

#[test]
fn a_current_file_still_opens() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("current.stalx");
    {
        let mut db = Database::open(&path).unwrap();
        db.save_project(&Project::new("Current".to_string(), None))
            .unwrap();
    }
    Database::check_not_newer_at(&path).unwrap();
    assert_eq!(
        Database::open_existing(&path)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "Current"
    );
}

#[test]
fn the_path_check_refuses_only_a_newer_file() {
    let dir = TempDir::new().unwrap();
    for claim in [Claim::Stamp, Claim::ProjectRow] {
        let path = newer_file(&dir, "check.stalx", claim);
        let before = bytes(&path);
        let err = Database::check_not_newer_at(&path).unwrap_err();
        assert_eq!(err.file, "check.stalx");
        assert_eq!(err.found, SCHEMA_VERSION + 1);
        assert_eq!(bytes(&path), before);
        std::fs::remove_file(&path).unwrap();
    }

    // Not this refusal: the caller's own path reports these.
    let garbage = dir.path().join("garbage.stalx");
    std::fs::write(&garbage, b"not a database at all").unwrap();
    Database::check_not_newer_at(&garbage).unwrap();
    Database::check_not_newer_at(&dir.path().join("missing.stalx")).unwrap();
}

#[test]
fn repair_refuses_a_newer_file_before_it_backs_up_or_rewrites_it() {
    let dir = TempDir::new().unwrap();
    let path = newer_file(&dir, "repair.stalx", Claim::Stamp);
    let before = bytes(&path);

    let err = Database::attempt_repair(&path).unwrap_err();

    assert!(err.downcast_ref::<NewerSchema>().is_some(), "{err:#}");
    assert_eq!(bytes(&path), before, "the repair's VACUUM must not run");
    assert!(
        !path.with_extension("stalx.backup").exists(),
        "nothing to back up when nothing is repaired"
    );
}

/// `ensure_schema_version` holds the same rule on its own, so a caller that
/// reaches it without going through an opener cannot migrate the file either.
#[test]
fn the_migration_chain_refuses_a_newer_file_on_its_own() {
    for claim in [Claim::Stamp, Claim::ProjectRow] {
        let dir = TempDir::new().unwrap();
        let path = newer_file(&dir, "chain.stalx", claim);
        let before = bytes(&path);
        let db = Database::from_connection(rusqlite::Connection::open(&path).unwrap(), Some(&path))
            .unwrap();

        let err = db.ensure_schema_version().unwrap_err();

        assert_eq!(
            err.downcast_ref::<NewerSchema>().map(|n| n.file.as_str()),
            Some("chain.stalx"),
            "{err:#}"
        );
        drop(db);
        assert_eq!(bytes(&path), before);
    }
}

/// The JSON `.stalx` a newer Stalagmight writes, in the spellings a header check
/// has to recognise: compact, pretty-printed, after whitespace or a byte order
/// mark, and with a version token this build has never seen.
const JSON_FILES: [&[u8]; 5] = [
    br#"{"format":"stalx","version":2,"solver":1,"sections":[]}"#,
    b"{\n  \"format\" : \"stalx\",\r\n\t\"version\" : 2,\n  \"solver\": 1\n}\n",
    b" \t\r\n{\"format\":\"stalx\",\"version\":2}",
    b"\xEF\xBB\xBF{\"format\":\"stalx\",\"version\":2}",
    br#"{"format":"stalx","version": 3}"#,
];

/// Every way this crate opens a `.stalx`, by name.
fn every_open(path: &Path) -> Vec<(&'static str, anyhow::Result<()>)> {
    let deadline = std::time::Duration::from_secs(5);
    vec![
        ("open", Database::open(path).map(drop)),
        ("open_existing", Database::open_existing(path).map(drop)),
        (
            "open_existing_untrusted",
            Database::open_existing_untrusted(path, 1 << 20, deadline).map(drop),
        ),
        ("open_readonly", Database::open_readonly(path).map(drop)),
        (
            "open_for_recovery",
            Database::open_for_recovery(path).map(drop),
        ),
        (
            "export_salvageable",
            Database::export_salvageable(path).map(drop),
        ),
        ("attempt_repair", Database::attempt_repair(path).map(drop)),
        (
            "check_not_newer_at",
            Database::check_not_newer_at(path).map_err(anyhow::Error::new),
        ),
    ]
}

/// Both metadata probes must recognize a JSON file.
fn every_metadata_probe(path: &Path) -> Vec<(&'static str, anyhow::Result<()>)> {
    vec![
        (
            "open_for_metadata",
            Database::open_for_metadata(path).map(drop),
        ),
        (
            "open_for_metadata_recovering",
            Database::open_for_metadata_recovering(path).map(drop),
        ),
    ]
}

fn assert_newer(result: &anyhow::Result<()>, what: &str) {
    let err = result.as_ref().unwrap_err();
    let newer = err
        .downcast_ref::<NewerSchema>()
        .unwrap_or_else(|| panic!("{what}: refused for the wrong reason: {err:#}"));
    assert_eq!(newer.found, SCHEMA_VERSION + 1, "{what}");
    assert_eq!(newer.supported, SCHEMA_VERSION, "{what}");
}

fn names_in(dir: &TempDir) -> Vec<String> {
    let mut names: Vec<String> = std::fs::read_dir(dir.path())
        .unwrap()
        .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    names.sort();
    names
}

/// To SQLite a JSON project is "not a database", which the app reports as a
/// corrupt file and offers to repair. It must read as what it is instead, and
/// nothing may write to it or beside it.
#[test]
fn a_json_project_is_refused_as_newer_and_never_touched() {
    for json in JSON_FILES {
        let dir = TempDir::new().unwrap();
        let path = dir.path().join("json.stalx");
        std::fs::write(&path, json).unwrap();

        for (what, result) in every_open(&path)
            .into_iter()
            .chain(every_metadata_probe(&path))
        {
            assert_newer(&result, what);
        }

        assert_eq!(bytes(&path), json);
        assert_eq!(names_in(&dir), ["json.stalx"], "no backup, no journal");
    }
}

/// Converting a project in place leaves the old file's journal under the same
/// name if the machine stopped at the wrong moment. SQLite would play it back
/// into the JSON file on the first read-write open.
#[test]
fn a_journal_beside_a_json_project_is_never_played_into_it() {
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("json.stalx");
    let (_, journal) = interrupted_write(&dir, SCHEMA_VERSION);
    let journal_path = dir.path().join("json.stalx-journal");
    // As long as the database the journal belongs to, so its size is no reason
    // for SQLite to discard it.
    let mut json = JSON_FILES[0].to_vec();
    json.resize(64 * 1024, b' ');
    std::fs::write(&path, &json).unwrap();
    std::fs::write(&journal_path, &journal).unwrap();

    for (what, result) in every_open(&path)
        .into_iter()
        .chain(every_metadata_probe(&path))
    {
        assert_newer(&result, what);
    }

    assert_eq!(bytes(&path), json);
    assert_eq!(bytes(&journal_path), journal);
}

/// Only the JSON project's own opening counts. Anything else stays the damaged
/// or foreign file it is, for the recovery dialog to handle.
#[test]
fn other_text_is_not_mistaken_for_a_json_project() {
    let others: [&[u8]; 13] = [
        br#"{"format":"stalx","version":"#,
        br#"{"format":"stalx","version": 1}"#,
        br#"{"format":"stalx","version":"next"}"#,
        br#"{"format":"stalx","version":02}"#,
        br#"{"format":"stalx","version":2.5}"#,
        br#"{"format":"stalx","version":3e2}"#,
        b"",
        b"{",
        br#"{"format":"stalx"}"#,
        br#"{"format":"stalx","versions":2}"#,
        br#"{"format":"other","version":2}"#,
        br#"{"version":2,"format":"stalx"}"#,
        br#"[{"format":"stalx","version":2}]"#,
    ];
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("other.stalx");
    for other in others {
        std::fs::write(&path, other).unwrap();
        Database::check_not_newer_at(&path).unwrap();
        let err = Database::open_existing(&path).err().unwrap();
        assert!(!err.is::<NewerSchema>(), "{other:?}: {err:#}");
    }
}

/// A database of schema `version` caught mid-write, as a kill leaves it: its
/// bytes and its journal.
fn interrupted_write(dir: &TempDir, version: i32) -> (Vec<u8>, Vec<u8>) {
    let scratch = dir.path().join("scratch");
    std::fs::create_dir(&scratch).unwrap();
    let path = scratch.join("write.stalx");
    Database::open(&path)
        .unwrap()
        .save_project(&Project::new("Interrupted".to_string(), None))
        .unwrap();
    let conn = rusqlite::Connection::open(&path).unwrap();
    // One page of cache, so the transaction reaches the file before it ends.
    conn.execute_batch(&format!(
        "PRAGMA user_version = {version};
         PRAGMA cache_size = 1;
         BEGIN IMMEDIATE;
         UPDATE project SET name = 'half written';
         CREATE TABLE filler (value TEXT);
         INSERT INTO filler VALUES (hex(zeroblob(40000)));"
    ))
    .unwrap();
    let interrupted = bytes(&path);
    let journal = bytes(&scratch.join("write.stalx-journal"));
    drop(conn);
    std::fs::remove_dir_all(&scratch).unwrap();
    (interrupted, journal)
}

/// A read-only look at such a file fails on the journal, which used to end the
/// path check with "nothing wrong found".
#[test]
fn a_newer_file_with_a_journal_to_roll_back_is_refused_unchanged() {
    let dir = TempDir::new().unwrap();
    let (interrupted, journal) = interrupted_write(&dir, SCHEMA_VERSION + 1);
    let path = dir.path().join("newer.stalx");
    let journal_path = dir.path().join("newer.stalx-journal");
    std::fs::write(&path, &interrupted).unwrap();
    std::fs::write(&journal_path, &journal).unwrap();
    assert!(
        rusqlite::Connection::open_with_flags(&path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .unwrap()
            .query_row("SELECT COUNT(*) FROM project", [], |row| row
                .get::<_, i64>(0))
            .is_err(),
        "precondition: the journal must block a read-only connection"
    );

    for (what, result) in every_open(&path) {
        assert_newer(&result, what);
    }

    assert_eq!(bytes(&path), interrupted);
    assert_eq!(bytes(&journal_path), journal);
}

/// A later schema may use what this build refuses as hostile. The file is newer,
/// not dangerous, and the remedy is the update.
#[test]
fn a_newer_file_with_unfamiliar_schema_objects_is_refused_as_newer() {
    for ddl in [
        "CREATE VIEW totals AS SELECT COUNT(*) FROM shots",
        "CREATE TABLE lines (id INTEGER PRIMARY KEY, kind TEXT CHECK (kind IN ('a', 'b')))",
        "CREATE INDEX named_sections ON sections(name) WHERE name IS NOT NULL",
        "CREATE TRIGGER touch AFTER INSERT ON shots BEGIN SELECT 1; END",
    ] {
        let dir = TempDir::new().unwrap();
        let path = newer_file(&dir, "newer.stalx", Claim::Stamp);
        rusqlite::Connection::open(&path)
            .unwrap()
            .execute_batch(ddl)
            .unwrap();
        let before = bytes(&path);

        for (what, result) in every_open(&path) {
            assert_newer(&result, &format!("{what} ({ddl})"));
        }

        assert_eq!(bytes(&path), before);
        assert_eq!(names_in(&dir), ["newer.stalx"]);
    }
}

/// The version only the project row carries is found once the file is open, on
/// the recovery paths too.
#[test]
fn salvage_and_repair_refuse_a_newer_project_row() {
    let dir = TempDir::new().unwrap();
    let path = newer_file(&dir, "row.stalx", Claim::ProjectRow);
    let before = bytes(&path);

    for (what, result) in every_open(&path) {
        assert_newer(&result, what);
    }

    assert_eq!(bytes(&path), before);
}

#[test]
fn metadata_probes_apply_defensive_settings_before_reading_tables() {
    use rusqlite::config::DbConfig;
    let dir = TempDir::new().unwrap();
    let path = dir.path().join("current.stalx");
    drop(Database::open(&path).unwrap());
    for db in [
        Database::open_schema_probe(&path),
        Database::open_for_metadata(&path),
        Database::open_for_metadata_recovering(&path),
    ] {
        let db = db.unwrap();
        assert!(db
            .conn
            .db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE)
            .unwrap());
        assert!(!db
            .conn
            .db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA)
            .unwrap());
        let pragma = |name| {
            db.conn
                .pragma_query_value(None, name, |r| r.get::<_, i64>(0))
                .unwrap()
        };
        assert_eq!(pragma("mmap_size"), 0);
        assert_eq!(pragma("cell_size_check"), 1);
    }
}

#[test]
fn uppercase_project_version_is_still_a_version_claim() {
    let dir = TempDir::new().unwrap();
    let path = newer_file(&dir, "case.stalx", Claim::ProjectRow);
    rusqlite::Connection::open(&path)
        .unwrap()
        .execute_batch("ALTER TABLE project RENAME COLUMN schema_version TO SCHEMA_VERSION;")
        .unwrap();
    assert_refused_as_newer(Database::open_existing(&path), "case.stalx", "uppercase");
    assert!(Database::check_not_newer_at(&path).is_err());
}

#[cfg(unix)]
#[test]
fn newer_file_names_are_safe_in_both_header_and_row_errors() {
    for claim in [Claim::Stamp, Claim::ProjectRow] {
        let dir = TempDir::new().unwrap();
        let path = newer_file(&dir, "cave\n\"\u{202e}.stalx", claim);
        assert_refused_as_newer(Database::open_existing(&path), "cave.stalx", "unsafe name");
    }
}
