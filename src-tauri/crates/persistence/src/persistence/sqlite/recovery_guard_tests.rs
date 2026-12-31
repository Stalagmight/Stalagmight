//! Repair and salvage of files that are damaged, and of files that only look it.
//!
//! All data is synthetic: projects built in memory and saved by this build, then
//! altered through a bare connection or byte by byte.

use std::path::{Path, PathBuf};

use tempfile::TempDir;

use super::{Database, RefusedSchemaObject};
use crate::models::{Project, SectionData, ShotData};

/// A saved project with enough shots that its tables span several pages.
fn project_file(dir: &TempDir) -> PathBuf {
    let path = dir.path().join("cave.stalx");
    let mut project = Project::new("Recover me".to_string(), None);
    project.add_section(SectionData {
        name: Some("Main".to_string()),
        color: "#336699".to_string(),
        shots: (0..400)
            .map(|i| ShotData {
                length: f64::from(i) + 1.0,
                comment: Some(format!("a comment long enough to fill pages, number {i}")),
                ..ShotData::default()
            })
            .collect(),
        ..SectionData::default()
    });
    Database::open(&path)
        .unwrap()
        .save_project(&project)
        .unwrap();
    path
}

fn run(path: &Path, sql: &str) {
    rusqlite::Connection::open(path)
        .unwrap()
        .execute_batch(sql)
        .unwrap();
}

/// REINDEX and VACUUM evaluate the file's own expressions, and a salvage reads
/// through its views. Both refuse before they write, so the file has no backup
/// and no change.
#[test]
fn a_schema_that_could_run_its_own_sql_is_neither_repaired_nor_salvaged() {
    for ddl in [
        "CREATE VIEW v AS SELECT 1",
        "CREATE TRIGGER t AFTER INSERT ON shots BEGIN SELECT 1; END",
        "CREATE INDEX i ON shots(abs(length))",
        "CREATE INDEX i ON shots(length) WHERE length > 1",
        "CREATE TABLE g (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL)",
        "CREATE TABLE c (a INTEGER CHECK (a > random()))",
    ] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        run(&path, ddl);
        let before = std::fs::read(&path).unwrap();

        for (what, result) in [
            ("clear undo", Database::clear_undo_history_at(&path)),
            ("repair", Database::attempt_repair(&path).map(drop)),
            ("recovery", Database::open_for_recovery(&path).map(drop)),
            ("salvage", Database::export_salvageable(&path).map(drop)),
        ] {
            let err = result.unwrap_err();
            assert!(err.is::<RefusedSchemaObject>(), "{what} ({ddl}): {err:#}");
        }

        assert_eq!(std::fs::read(&path).unwrap(), before, "{ddl}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "{ddl}");
    }
}

/// A table name that is not text SQLite can hand back must not end the check
/// early and leave the rest of the schema unseen.
#[test]
fn a_schema_the_check_cannot_read_is_not_trusted() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    run(
        &path,
        "CREATE TABLE xxxx (a INTEGER, b INTEGER GENERATED ALWAYS AS (a + 1) VIRTUAL);",
    );
    let mut bytes = std::fs::read(&path).unwrap();
    let mut from = 0;
    while let Some(at) = bytes[from..].windows(4).position(|w| w == b"xxxx") {
        bytes[from + at..from + at + 4].copy_from_slice(b"\xFF\xFE\xFF\xFE");
        from += at + 4;
    }
    assert!(from > 0, "precondition: the name must be in the file");
    std::fs::write(&path, &bytes).unwrap();

    assert!(Database::open_for_recovery(&path).is_err());
    assert!(Database::attempt_repair(&path).is_err());
    assert_eq!(std::fs::read(&path).unwrap(), bytes);
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// Damage in the data leaves the schema readable: the salvage still returns what
/// it can and names what it cannot.
#[test]
fn a_damaged_table_is_still_salvaged_around() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let root: usize = rusqlite::Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT rootpage FROM sqlite_master WHERE name = 'shots'",
            [],
            |row| row.get::<_, i64>(0),
        )
        .unwrap()
        .try_into()
        .unwrap();
    let mut bytes = std::fs::read(&path).unwrap();
    let page = 4096;
    bytes[(root - 1) * page..root * page].fill(0xAA);
    std::fs::write(&path, &bytes).unwrap();

    let salvaged = Database::export_salvageable(&path).unwrap();

    assert_eq!(salvaged.project_name.as_deref(), Some("Recover me"));
    assert_eq!(salvaged.section_count, 1);
    assert!(salvaged.full_project_json.is_none());
    assert!(
        salvaged.errors.iter().any(|e| e.contains("malformed")),
        "{:?}",
        salvaged.errors
    );
}

/// With the schema itself destroyed there is nothing to repair and nothing to
/// salvage, but the salvage still answers with a list of what failed.
#[test]
fn a_file_with_no_readable_schema_reports_instead_of_refusing() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let mut bytes = std::fs::read(&path).unwrap();
    bytes[100..4096].fill(0xAA);
    std::fs::write(&path, &bytes).unwrap();

    let salvaged = Database::export_salvageable(&path).unwrap();
    assert!(salvaged.project_name.is_none());
    assert!(!salvaged.errors.is_empty());

    let err = Database::attempt_repair(&path).unwrap_err();
    assert!(format!("{err:#}").contains("too damaged"), "{err:#}");
    assert_eq!(std::fs::read(&path).unwrap(), bytes, "left as it was");
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

/// A healthy file with a stale index is what a repair is for.
#[test]
fn a_repair_still_repairs() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let before = std::fs::read(&path).unwrap();

    let (backup, ok) = Database::attempt_repair(&path).unwrap();

    assert!(ok);
    assert_eq!(std::fs::read(backup).unwrap(), before);
    assert_eq!(
        Database::open_existing(&path)
            .unwrap()
            .load_project()
            .unwrap()
            .name,
        "Recover me"
    );
}

#[test]
fn repair_checks_the_committed_schema_without_consuming_the_journal() {
    for hostile in [true, false] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        let journal = dir.path().join("cave.stalx-journal");
        run(
            &path,
            if hostile {
                "CREATE VIEW hostile AS SELECT 1;"
            } else {
                "PRAGMA user_version=0; UPDATE project SET schema_version=19;"
            },
        );
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA cache_size=1; BEGIN IMMEDIATE; UPDATE shots SET length=42;")
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        let log = std::fs::read(&journal).unwrap();
        drop(conn);
        std::fs::write(&path, &before).unwrap();
        std::fs::write(&journal, &log).unwrap();
        assert!(Database::open_for_metadata(&path).is_err());

        assert_rejected_without_recovery(&path, &journal, &before, &log, hostile);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}

fn assert_rejected_without_recovery(
    path: &Path,
    sidecar: &Path,
    before: &[u8],
    log: &[u8],
    hostile: bool,
) {
    #[cfg(unix)]
    {
        let alias = path.with_file_name("alias.stalx");
        std::os::unix::fs::symlink(path, &alias).unwrap();
        for open in [
            Database::open_existing,
            Database::open_for_metadata_recovering,
        ] {
            let err = open(&alias).err().unwrap();
            assert!(
                err.is::<RefusedSchemaObject>() || err.is::<super::NewerSchema>(),
                "{err:#}"
            );
            assert_eq!(std::fs::read(path).unwrap(), before);
            assert_eq!(std::fs::read(sidecar).unwrap(), log);
        }
        std::fs::remove_file(alias).unwrap();
    }
    for result in [
        Database::open(path).map(drop),
        Database::open_existing(path).map(drop),
        Database::open_for_metadata_recovering(path).map(drop),
        Database::attempt_repair(path).map(drop),
    ] {
        let err = result.unwrap_err();
        if hostile {
            assert!(err.is::<RefusedSchemaObject>(), "{err:#}");
        } else {
            assert_eq!(
                err.downcast_ref::<super::NewerSchema>().unwrap().file,
                "cave.stalx"
            );
        }
        assert_eq!(std::fs::read(path).unwrap(), before);
        assert_eq!(std::fs::read(sidecar).unwrap(), log);
    }
}

#[test]
fn newer_wal_stamp_takes_priority_over_unfamiliar_objects() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let mut live = Database::open_existing(&path).unwrap();
    let newer = super::SCHEMA_VERSION + 1;
    live.conn
        .execute_batch(&format!(
            "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
             BEGIN; PRAGMA user_version={newer}; CREATE VIEW future AS SELECT 1; COMMIT;"
        ))
        .unwrap();
    let wal = path.with_extension("stalx-wal");
    let before = std::fs::read(&path).unwrap();
    let frames = std::fs::read(&wal).unwrap();
    let error = live.check_live_for_save().unwrap_err();
    assert_eq!(
        error.downcast_ref::<super::NewerSchema>().unwrap().found,
        newer
    );
    drop(live);
    std::fs::write(&path, &before).unwrap();
    std::fs::write(&wal, &frames).unwrap();
    assert_eq!(super::sqlite_stamp(&before), Some(super::SCHEMA_VERSION));
    assert_rejected_without_recovery(&path, &wal, &before, &frames, false);
    assert_eq!(
        Database::check_not_newer_at(&path).unwrap_err().found,
        newer
    );
    assert!(!path.with_extension("stalx-shm").exists());
}

#[test]
fn recovery_keeps_the_value_limit_after_schema_checks() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let db = Database::open_for_recovery(&path).unwrap();
    assert_eq!(
        db.conn
            .limit(rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH)
            .unwrap(),
        16 * 1024 * 1024
    );
}

#[test]
fn writable_opens_check_changes_committed_only_to_the_wal() {
    for hostile in [true, false] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        let conn = rusqlite::Connection::open(&path).unwrap();
        conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
            .unwrap();
        conn.execute_batch(if hostile {
            "CREATE VIEW hostile AS SELECT 1;"
        } else {
            "PRAGMA user_version=19;"
        })
        .unwrap();
        let wal = path.with_extension("stalx-wal");
        let before = std::fs::read(&path).unwrap();
        let log = std::fs::read(&wal).unwrap();
        drop(conn);
        std::fs::write(&path, &before).unwrap();
        std::fs::write(&wal, &log).unwrap();
        assert_rejected_without_recovery(&path, &wal, &before, &log, hostile);
        for open in [
            Database::open_readonly,
            Database::open_for_save_check,
            Database::open_for_recovery,
        ] {
            let error = open(&path).err().unwrap();
            assert!(error.is::<RefusedSchemaObject>() || error.is::<super::NewerSchema>());
            assert!(!path.with_extension("stalx-shm").exists());
        }
        assert_eq!(Database::check_not_newer_at(&path).is_err(), !hostile);
        let metadata = Database::open_for_metadata(&path);
        if hostile {
            assert!(metadata.err().unwrap().is::<RefusedSchemaObject>());
        } else {
            let metadata = metadata.unwrap();
            assert_eq!(metadata.get_user_version().unwrap(), 19);
            assert_eq!(
                metadata.load_metadata(path.clone()).unwrap().name,
                "Recover me"
            );
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read(&wal).unwrap(), log);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}

#[cfg(unix)]
#[test]
fn repair_and_writable_opens_refuse_pipes_before_copying() {
    for suffix in ["", "-journal", "-wal"] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        if suffix.is_empty() {
            std::fs::remove_file(&path).unwrap();
        }
        let pipe = path.with_extension(format!("stalx{suffix}"));
        assert!(std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap()
            .success());
        for result in [
            Database::attempt_repair(&path).map(drop),
            Database::open(&path).map(drop),
            Database::open_existing(&path).map(drop),
            Database::open_readonly(&path).map(drop),
            Database::open_for_recovery(&path).map(drop),
        ] {
            let error = result.unwrap_err();
            assert!(error.to_string().contains("regular file"), "{error:#}");
        }
    }
}

#[test]
fn private_schema_checks_are_bounded_and_stay_beside_the_database() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    super::probe::vet_copy(&path, super::probe::Limits::default(), |conn| {
        let copy = Path::new(conn.path().unwrap_or_default());
        let parent = copy
            .parent()
            .ok_or_else(|| anyhow::anyhow!("no probe directory"))?;
        assert_eq!(
            parent.parent().map(Path::canonicalize).transpose()?,
            Some(dir.path().canonicalize()?)
        );
        assert!(parent
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .starts_with(".stalagmight-probe-"));
        assert_eq!(
            conn.limit(rusqlite::limits::Limit::SQLITE_LIMIT_LENGTH)?,
            16 * 1024 * 1024
        );
        super::check_untrusted_schema(conn)
    })
    .unwrap();
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn probes_reject_sparse_sidecars_before_copying_them() {
    for suffix in ["-wal", "-journal"] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        let sidecar = path.with_extension(format!("stalx{suffix}"));
        std::fs::File::create(&sidecar)
            .unwrap()
            .set_len(2 << 30)
            .unwrap();
        for result in [
            Database::attempt_repair(&path).map(drop),
            Database::open_existing(&path).map(drop),
        ] {
            let error = result.unwrap_err();
            assert!(error.to_string().contains("size limit"), "{error:#}");
        }
        assert_eq!(sidecar.metadata().unwrap().len(), 2 << 30);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}

#[test]
fn untrusted_probes_share_the_callers_copy_budget_and_deadline() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let size = i32::try_from(path.metadata().unwrap().len()).unwrap();
    std::fs::write(path.with_extension("stalx-wal"), b"abcd").unwrap();
    for (limit, deadline, reason) in [
        (size + 3, std::time::Duration::from_secs(10), "size limit"),
        (size + 4, std::time::Duration::ZERO, "timed out"),
    ] {
        let error = Database::open_existing_untrusted(&path, limit, deadline)
            .err()
            .unwrap();
        assert!(error.to_string().contains(reason), "{error:#}");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    }
}

#[cfg(unix)]
#[test]
fn probes_refuse_symlinked_sidecars_even_when_dangling() {
    for suffix in ["-wal", "-journal"] {
        let dir = TempDir::new().unwrap();
        let path = project_file(&dir);
        let sidecar = path.with_extension(format!("stalx{suffix}"));
        let target = dir.path().join("unrelated");
        std::os::unix::fs::symlink(&target, &sidecar).unwrap();
        for exists in [false, true] {
            if exists {
                std::fs::write(&target, b"unchanged").unwrap();
            }
            for result in [
                Database::attempt_repair(&path).map(drop),
                Database::open_existing(&path).map(drop),
            ] {
                assert!(result.unwrap_err().to_string().contains("regular file"));
            }
            assert!(sidecar.is_symlink());
            assert_eq!(target.exists(), exists);
        }
        assert_eq!(std::fs::read(&target).unwrap(), b"unchanged");
    }
}

#[test]
fn readonly_geometry_uses_hardened_pragmas() {
    let dir = TempDir::new().unwrap();
    let db = Database::open_readonly(&project_file(&dir)).unwrap();
    for (pragma, expected) in [("cell_size_check", 1), ("mmap_size", 0)] {
        let actual: i64 = db
            .conn
            .pragma_query_value(None, pragma, |row| row.get(0))
            .unwrap();
        assert_eq!(actual, expected, "{pragma}");
    }
}

#[cfg(unix)]
#[test]
fn neither_open_nor_repair_creates_a_dangling_symlinks_target() {
    let dir = TempDir::new().unwrap();
    let target = dir.path().join("elsewhere");
    let link = dir.path().join("alias.stalx");
    std::os::unix::fs::symlink(&target, &link).unwrap();
    assert!(Database::open(&link).is_err());
    assert!(!target.exists());

    let path = project_file(&dir);
    let backup = path.with_extension("stalx.backup");
    std::os::unix::fs::symlink(&target, &backup).unwrap();
    let before = std::fs::read(&path).unwrap();
    assert!(Database::attempt_repair(&path).is_err());
    assert!(backup.is_symlink());
    assert!(!target.exists());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn repair_and_backup_both_include_committed_wal_frames() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let wal = path.with_extension("stalx-wal");
    let conn = rusqlite::Connection::open(&path).unwrap();
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;
                        UPDATE project SET name='Committed in WAL';",
    )
    .unwrap();
    let before = std::fs::read(&path).unwrap();
    let frames = std::fs::read(&wal).unwrap();
    drop(conn);
    std::fs::write(&path, before).unwrap();
    std::fs::write(&wal, frames).unwrap();

    let (backup, ok) = Database::attempt_repair(&path).unwrap();
    assert!(ok);
    assert!(!wal.exists());
    assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
    for file in [path, backup] {
        assert_eq!(
            Database::open_existing(&file)
                .unwrap()
                .load_project()
                .unwrap()
                .name,
            "Committed in WAL"
        );
    }
}

#[test]
fn schema_limits_apply_only_during_the_probe() {
    use rusqlite::limits::Limit;
    let mut conn = rusqlite::Connection::open_in_memory().unwrap();
    let old = conn.limit(Limit::SQLITE_LIMIT_LENGTH).unwrap();
    super::probe::Limits::default()
        .run(&mut conn, |db| {
            assert_eq!(db.limit(Limit::SQLITE_LIMIT_LENGTH)?, 16 * 1024 * 1024);
            super::check_untrusted_schema(db)
        })
        .unwrap();
    assert_eq!(conn.limit(Limit::SQLITE_LIMIT_LENGTH).unwrap(), old);
}

#[test]
fn an_empty_wal_index_does_not_exempt_the_wal_from_probe_limits() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let wal = path.with_extension("stalx-wal");
    let shm = path.with_extension("stalx-shm");
    std::fs::File::create(&wal)
        .unwrap()
        .set_len(2 << 30)
        .unwrap();
    std::fs::write(&shm, []).unwrap();
    for open in [
        Database::open_readonly,
        Database::open_for_metadata,
        Database::open_for_recovery,
    ] {
        let error = open(&path).err().unwrap();
        assert!(error.to_string().contains("size limit"), "{error:#}");
        assert_eq!(shm.metadata().unwrap().len(), 0);
        assert_eq!(wal.metadata().unwrap().len(), 2 << 30);
    }
}

#[test]
fn standalone_open_limits_the_size_of_schema_sql() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    run(&path, "CREATE TABLE padding (value TEXT);
        PRAGMA writable_schema=ON;
        UPDATE sqlite_master SET sql='CREATE TABLE padding (' || printf('%*s', 16777216, '') || 'value TEXT)'
          WHERE name='padding';");
    for error in [
        Database::open_existing(&path).err().unwrap(),
        Database::clear_undo_history_at(&path).unwrap_err(),
    ] {
        assert!(format!("{error:#}").contains("too big"), "{error:#}");
    }
}

#[cfg(unix)]
#[test]
fn live_identity_handles_non_utf8_names_and_replacement() {
    use std::os::unix::ffi::OsStrExt as _;
    let dir = TempDir::new().unwrap();
    let path = dir
        .path()
        .join(std::ffi::OsStr::from_bytes(b"project-\xff.stalx"));
    let db = Database::open(&path).unwrap();
    assert!(db.is_open_file(&path).unwrap());
    let original = dir.path().join("original.stalx");
    std::fs::rename(&path, &original).unwrap();
    std::fs::write(&path, []).unwrap();
    assert!(!db.is_open_file(&path).unwrap());
    assert!(db.is_open_file(&original).unwrap());
}

#[test]
fn legacy_schema_version_is_read_under_the_value_limit() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    run(
        &path,
        "PRAGMA user_version=0; UPDATE project SET schema_version=zeroblob(16777217)",
    );
    for open in [
        Database::open_for_save_check,
        Database::open_readonly,
        Database::open_for_recovery,
        Database::open_for_metadata_recovering,
        Database::open_existing,
    ] {
        let error = open(&path).err().unwrap();
        assert_eq!(
            error
                .downcast_ref::<rusqlite::Error>()
                .and_then(rusqlite::Error::sqlite_error_code),
            Some(rusqlite::ErrorCode::TooBig),
            "{error:#}"
        );
    }
}

#[test]
fn standalone_wal_refusal_leaves_no_project_sidecars() {
    for versions in [[2, 2], [1, 2], [2, 1]] {
        for sql in [
            "CREATE VIEW hostile AS SELECT 1",
            "PRAGMA user_version=0; UPDATE project SET schema_version=999",
        ] {
            let dir = TempDir::new().unwrap();
            let path = project_file(&dir);
            run(&path, "PRAGMA journal_mode=WAL");
            run(&path, sql);
            let mut before = std::fs::read(&path).unwrap();
            assert_eq!(before[18..20], [2, 2]);
            before[18..20].copy_from_slice(&versions);
            std::fs::write(&path, &before).unwrap();
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
            if sql.starts_with("CREATE") {
                assert!(Database::open_for_metadata(&path)
                    .err()
                    .unwrap()
                    .is::<RefusedSchemaObject>());
            } else {
                let db = Database::open_for_metadata(&path).unwrap();
                assert!(db.has_project_data().unwrap());
            }
            for open in [
                Database::open_readonly,
                Database::open_existing,
                Database::open,
            ] {
                let error = open(&path).err().unwrap();
                assert!(
                    error.is::<RefusedSchemaObject>() || error.is::<super::NewerSchema>(),
                    "{error:#}"
                );
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
                assert_eq!(std::fs::read(&path).unwrap(), before);
            }
        }
    }
}

#[test]
fn creation_never_adopts_an_orphaned_sidecar() {
    use crate::persistence::plnx::PlnxStore;

    for suffix in ["-wal", "-journal", "-shm"] {
        let dir = TempDir::new().unwrap();
        for name in ["project.stalx", "plans.plnx"] {
            let path = dir.path().join(name);
            let sidecar = super::probe::sidecar(&path, suffix);
            let refused = || {
                assert!(super::probe::regular_file_exists(&path).is_err());
                if name == "project.stalx" {
                    assert!(Database::open(&path).is_err());
                } else {
                    assert!(PlnxStore::open(&path).is_err());
                }
                assert!(!path.exists());
            };
            std::fs::write(&sidecar, b"preserve").unwrap();
            refused();
            assert_eq!(std::fs::read(&sidecar).unwrap(), b"preserve");
            #[cfg(unix)]
            {
                std::fs::remove_file(&sidecar).unwrap();
                let target = dir.path().join("missing");
                std::os::unix::fs::symlink(&target, &sidecar).unwrap();
                refused();
                assert_eq!(std::fs::read_link(&sidecar).unwrap(), target);
                assert!(!target.exists());
            }
        }
    }
}

#[cfg(unix)]
#[test]
fn inherited_history_cleanup_neither_creates_nor_follows_a_symlink() {
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir);
    let alias = dir.path().join("alias.stalx");
    assert!(Database::clear_undo_history_at(&alias).is_err());
    assert!(!alias.exists());
    Database::open_existing(&path)
        .unwrap()
        .save_undo_stack(vec![("{}".into(), "{}".into())])
        .unwrap();
    let before = std::fs::read(&path).unwrap();
    std::os::unix::fs::symlink(&path, &alias).unwrap();
    assert!(Database::clear_undo_history_at(&alias).is_err());
    assert!(alias.is_symlink());
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn empty_tables_observe_the_download_deadline_before_prepare() {
    use std::time::{Duration, Instant};
    let conn = rusqlite::Connection::open_in_memory().unwrap();
    let mut names = Vec::new();
    for index in 0..256 {
        let name = format!("empty_{index}");
        conn.execute(&format!("CREATE TABLE {name}(value)"), [])
            .unwrap();
        names.push(name);
    }
    // A prepare after expiry would reach this name and report a missing table.
    names.push("missing".into());
    let expires = Instant::now() + Duration::from_nanos(1);
    let error = Database::scan_tables(&conn, names, expires).unwrap_err();
    assert!(error.to_string().contains("deadline exceeded"), "{error:#}");
}

#[cfg(unix)]
#[test]
fn readonly_probe_accepts_a_symlinked_tmpdir() {
    use std::fs;
    use std::os::unix::fs::{symlink, PermissionsExt as _};
    const SOURCE: &str = "STALAGMIGHT_TEST_READONLY_PROBE";
    if let Some(path) = std::env::var_os(SOURCE) {
        let copy = super::probe::vet_copy(
            Path::new(&path),
            super::probe::Limits::default(),
            super::check_untrusted_schema,
        )
        .unwrap();
        assert!(copy
            .path
            .starts_with(std::env::temp_dir().canonicalize().unwrap()));
        return;
    }

    // Isolate TMPDIR from parallel tests, including tempfile's own directory lookup.
    let dir = TempDir::new().unwrap();
    let path = project_file(&dir).canonicalize().unwrap();
    let scratch = TempDir::new().unwrap();
    let alias = dir.path().join("tmp");
    symlink(scratch.path(), &alias).unwrap();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o500)).unwrap();
    let output = std::process::Command::new(std::env::current_exe().unwrap())
        .arg("readonly_probe_accepts_a_symlinked_tmpdir")
        .env(SOURCE, &path)
        .env("TMPDIR", alias)
        .output();
    fs::set_permissions(dir.path(), fs::Permissions::from_mode(0o700)).unwrap();
    let output = output.unwrap();
    assert!(output.status.success(), "{output:?}");
}
