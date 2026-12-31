//! "Attempt Repair" and "Export Salvageable Data" on legacy (SQLite) files, as
//! the recovery dialog runs them. Every file is synthetic and made here. What a
//! refusal must prove is the same everywhere: the file, and the folder it is
//! in, are byte for byte what they were.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use rusqlite::Connection;
use tempfile::TempDir;

use super::legacy_upgrade::{Step, ACT_AT};
use super::project_add_tests::legacy_with_hot_journal;
use super::project_salvage::install_repaired;
use super::AppState;
use crate::core::events::EventSink;
use crate::persistence::legacy_copy::PrivateCopy;
use crate::persistence::recovery::{repair_copy, CopyRepair};
use crate::persistence::stalx_v2;
use crate::persistence::{BackupKind, RepairResult, SalvagedData};

struct NullSink;

impl EventSink for NullSink {
    fn emit(&self, _event: &str, _payload: serde_json::Value) {}

    fn with_app_state(&self, _f: Box<dyn FnOnce(&AppState) + Send>) -> bool {
        false
    }
}

fn state() -> AppState {
    let state = AppState::new().unwrap();
    state.set_event_sink(Arc::new(NullSink));
    state
}

const LINES: usize = 40;
const SHOTS: usize = 1000;

/// A 0.6.0 file of 40 lines with 25 shots each: enough pages that the schema,
/// the shots and their index each have their own.
fn cave(dir: &TempDir) -> PathBuf {
    use super::legacy_fixture_kit::{old, slot, write_legacy_file, Legacy};
    crate::app_dirs::init_for_test();
    let mut project = Legacy::new("Synthetic".to_owned(), None);
    let mut first = None;
    for line in 0..LINES {
        let shots = (0..SHOTS / LINES)
            .map(|i| old::ShotData {
                azimuth_in: 90.0,
                azimuth_out: 90.0,
                length: 5.0 + f64::from(u32::try_from(i).unwrap()),
                depth_in: 2.0,
                depth_out: 2.0,
                ..Default::default()
            })
            .collect();
        let id = project
            .add_line(old::LineData {
                name: Some(format!("Line {line}")),
                color: "#336699".to_owned(),
                shots,
                ..Default::default()
            })
            .id;
        first.get_or_insert(id);
    }
    project
        .set_zero_datum(
            slot(first.unwrap(), 0),
            old::GpsCoordinates::new(20.4, -87.3, 0.0).unwrap(),
        )
        .unwrap();
    let path = dir.path().join("cave.stalx");
    write_legacy_file(&path, &project);
    path
}

fn sql(path: &Path, statements: &str) {
    Connection::open(path)
        .unwrap()
        .execute_batch(statements)
        .unwrap();
}

/// Overwrite the start of a page with bytes no page starts with.
fn stomp(path: &Path, page: u32) {
    let mut bytes = std::fs::read(path).unwrap();
    let at = (page as usize - 1) * 4096 + if page == 1 { 100 } else { 0 };
    bytes[at..at + 8].fill(0xFF);
    std::fs::write(path, bytes).unwrap();
}

fn root_page(path: &Path, name: &str) -> u32 {
    Connection::open(path)
        .unwrap()
        .query_row(
            "SELECT rootpage FROM sqlite_master WHERE name = ?1",
            [name],
            |r| r.get(0),
        )
        .unwrap()
}

/// The pages under the schema's root, in order.
fn schema_pages(path: &Path) -> Vec<u32> {
    let bytes = std::fs::read(path).unwrap();
    assert_eq!(bytes[100], 5, "the schema has child pages");
    let cells = usize::from(u16::from_be_bytes([bytes[103], bytes[104]]));
    let page = |at: usize| u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
    let mut pages: Vec<u32> = (0..cells)
        .map(|i| {
            page(usize::from(u16::from_be_bytes([
                bytes[112 + 2 * i],
                bytes[113 + 2 * i],
            ])))
        })
        .collect();
    pages.push(page(108));
    pages
}

/// Claim a free page fewer than there are: what a repair can put right.
fn miscount_free_pages(path: &Path) {
    sql(
        path,
        "CREATE TABLE junk (a); INSERT INTO junk VALUES (zeroblob(200000)); DROP TABLE junk;",
    );
    let mut bytes = std::fs::read(path).unwrap();
    bytes[36..40].copy_from_slice(&7_u32.to_be_bytes());
    std::fs::write(path, bytes).unwrap();
}

fn folder(path: &Path) -> BTreeMap<String, Vec<u8>> {
    std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|entry| {
            let entry = entry.unwrap();
            (
                entry.file_name().to_string_lossy().into_owned(),
                std::fs::read(entry.path()).unwrap(),
            )
        })
        .collect()
}

fn repair(path: &Path) -> RepairResult {
    state().repair_project_file(path).unwrap()
}

/// Repair must refuse, saying `why`, and touch nothing.
fn assert_not_repaired(path: &Path, why: &str) {
    let before = folder(path);
    let result = repair(path);
    assert!(!result.success, "{}", result.message);
    assert!(result.message.contains(why), "{}", result.message);
    assert_eq!(result.backup_path, "");
    assert!(folder(path) == before, "the folder changed: {why}");
}

/// Salvage must leave the folder alone, and what it returns must open as a
/// project with the counts it claims.
fn salvage(path: &Path) -> SalvagedData {
    let before = folder(path);
    let data = AppState::salvage_project_file(path).unwrap();
    assert!(folder(path) == before, "the folder changed");
    if let Some(json) = &data.full_project_json {
        let decoded =
            stalx_v2::decode(json.as_bytes(), &stalx_v2::DecodeOptions::default()).unwrap();
        let lines = decoded.project.lines();
        assert_eq!(lines.len(), data.line_count);
        assert_eq!(
            lines.iter().map(|l| l.shots.len()).sum::<usize>(),
            data.shot_count
        );
        assert!(decoded.extras.speleodb.is_none());
    }
    data
}

/// A file whose schema could run its own SQL is neither repaired nor read,
/// whether the open calls it unsafe or, because the check itself fails on it,
/// damaged (which is what offers the repair).
/// Injection: treat `RefusedSchema` as damage in `legacy_without_repair` and
/// run `repair_copy` on any verdict, and the files come back rewritten.
#[test]
fn a_hostile_file_is_neither_repaired_nor_read() {
    let trigger = "CREATE TRIGGER t AFTER INSERT ON sections BEGIN DELETE FROM shots; END";
    let unsafe_code = "UNSAFE_FILE";
    let hides_as_damage = "CORRUPT";
    for (what, code, tamper) in [
        ("view", unsafe_code, "CREATE VIEW v AS SELECT 1;".to_owned()),
        ("trigger", unsafe_code, format!("{trigger};")),
        (
            "expression index",
            unsafe_code,
            "CREATE INDEX i ON shots(length(hex(zeroblob(10 + depth_in))));".to_owned(),
        ),
        (
            "generated column",
            unsafe_code,
            "ALTER TABLE sections ADD COLUMN g AS (length(name));".to_owned(),
        ),
        (
            "check",
            unsafe_code,
            "CREATE TABLE c (x CHECK (length(zeroblob(10)) > 0));".to_owned(),
        ),
        (
            "virtual table",
            unsafe_code,
            "PRAGMA writable_schema = ON;
             INSERT INTO sqlite_master
             VALUES ('table', 'v', 'v', 0, 'CREATE VIRTUAL TABLE v USING fts5(x)');"
                .to_owned(),
        ),
        (
            "project typed TABLE",
            unsafe_code,
            "PRAGMA writable_schema = ON;
             UPDATE sqlite_master SET type = 'TABLE' WHERE name = 'project';"
                .to_owned(),
        ),
        (
            "trigger typed table",
            hides_as_damage,
            format!(
                "PRAGMA writable_schema = ON;
                 INSERT INTO sqlite_master VALUES ('table', 't', 't', 2, '{trigger}');"
            ),
        ),
        (
            "trigger behind a comment",
            hides_as_damage,
            format!(
                "PRAGMA writable_schema = ON;
                 INSERT INTO sqlite_master VALUES ('table', 't', 't', 2, '/*x*/{trigger}');"
            ),
        ),
        (
            "view behind a line comment",
            hides_as_damage,
            "PRAGMA writable_schema = ON;
             INSERT INTO sqlite_master
             VALUES ('table', 'v', 'v', 2, '--x' || char(10) || 'CREATE VIEW v AS SELECT 1');"
                .to_owned(),
        ),
        (
            "virtual table behind a comment",
            hides_as_damage,
            "PRAGMA writable_schema = ON;
             INSERT INTO sqlite_master
             VALUES ('table', 'v', 'v', 2, '/*x*/CREATE VIRTUAL TABLE v USING fts5(x)');"
                .to_owned(),
        ),
        (
            "check under another name",
            hides_as_damage,
            "CREATE TABLE aaa (x, CHECK (length(hex(zeroblob(10 + x))) > 0));
             INSERT INTO aaa VALUES (1);
             PRAGMA writable_schema = ON;
             UPDATE sqlite_master SET name = 'bbb' WHERE name = 'aaa';"
                .to_owned(),
        ),
        (
            "name that is not text",
            hides_as_damage,
            "CREATE INDEX i ON shots(length(hex(zeroblob(10 + depth_in))));
             CREATE TABLE zzz (a);
             PRAGMA writable_schema = ON;
             UPDATE sqlite_master SET name = CAST(x'7aff7a' AS TEXT),
                 tbl_name = CAST(x'7aff7a' AS TEXT),
                 sql = CAST(x'435245415445205441424c4520227aff7a2220286129' AS TEXT)
             WHERE name = 'zzz';"
                .to_owned(),
        ),
    ] {
        let dir = TempDir::new().unwrap();
        let path = cave(&dir);
        sql(&path, &tamper);
        let before = folder(&path);

        let Err(open) = state().do_load_project_full(path.clone()) else {
            unreachable!("{what}: the load must refuse it");
        };
        assert_eq!(open.code, code, "{what}: {}", open.message);
        // The reason, not just "damaged", also for the ones that hide as it.
        assert_not_repaired(&path, "another program changed the file");
        if what.contains("trigger") {
            assert_not_repaired(&path, "This file contains a trigger named \"t\".");
        }
        let error = AppState::salvage_project_file(&path).unwrap_err();
        assert!(
            error.contains("Nothing was read from it"),
            "{what}: {error}"
        );
        assert!(folder(&path) == before, "{what}: the folder changed");
    }
}

/// Hostile and damaged at once: a readable schema is judged as hostile, an
/// unreadable one is not repaired either, and salvage refuses both.
#[test]
fn a_hostile_file_that_is_also_damaged_is_refused_the_same() {
    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    sql(&path, "CREATE VIEW v AS SELECT 1;");
    let shots = root_page(&path, "shots");
    stomp(&path, shots);
    assert_not_repaired(&path, "a view named \"v\"");

    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    sql(
        &path,
        "CREATE VIEW v AS SELECT 1;
         PRAGMA writable_schema = ON;
         UPDATE sqlite_master SET sql = 'CREATE TXBLE ' || substr(sql, 14)
         WHERE name = 'zero_datums';",
    );
    assert_not_repaired(&path, "a view named \"v\"");
    let error = AppState::salvage_project_file(&path).unwrap_err();
    assert!(error.contains("a view named \"v\""), "{error}");
}

/// Damage to the schema itself: never repaired, and the salvage brings back as
/// much as the damage left within reach.
#[test]
fn a_file_with_an_unreadable_schema_is_salvaged_not_repaired() {
    type Damage = fn(&Path);
    let cases: [(&str, Damage, usize, usize); 5] = [
        (
            "one definition",
            |path| {
                sql(
                    path,
                    "PRAGMA writable_schema = ON;
                     UPDATE sqlite_master SET sql = 'CREATE TXBLE ' || substr(sql, 14)
                     WHERE name = 'zero_datums';",
                );
            },
            LINES,
            SHOTS,
        ),
        (
            "last schema page",
            |path| stomp(path, *schema_pages(path).last().unwrap()),
            LINES,
            SHOTS,
        ),
        (
            "first schema page",
            |path| stomp(path, schema_pages(path)[0]),
            0,
            0,
        ),
        ("schema root", |path| stomp(path, 1), 0, 0),
        (
            "half the file",
            |path| {
                let bytes = std::fs::read(path).unwrap();
                std::fs::write(path, &bytes[..bytes.len() / 2]).unwrap();
            },
            0,
            0,
        ),
    ];
    for (what, damage, lines, shots) in cases {
        let dir = TempDir::new().unwrap();
        let path = cave(&dir);
        damage(&path);
        let Err(open) = state().do_load_project_full(path.clone()) else {
            unreachable!("{what}: the load must refuse it");
        };
        assert_eq!(open.code, "CORRUPT", "{what}");
        assert!(
            open.message
                .starts_with("\"cave.stalx\" is damaged and cannot be opened normally."),
            "{what}: {}",
            open.message
        );

        assert_not_repaired(&path, "a repair is not safe");

        let data = salvage(&path);
        let found = format!("{what}: {:?}", data.errors);
        assert_eq!(
            (data.line_count, data.shot_count),
            (lines, shots),
            "{found}"
        );
        assert_eq!(data.full_project_json.is_some(), lines > 0, "{found}");
        assert_eq!(data.lines_json.is_some(), lines > 0, "{found}");
        assert!(
            data.errors[0].contains("list of tables is damaged"),
            "{found}"
        );
    }
}

/// Damage outside the schema that SQLite cannot repair in place writes nothing
/// either. A damaged index loses nothing in a salvage; a damaged table loses
/// what it held, and the salvage says so.
#[test]
fn damage_a_repair_cannot_fix_is_left_to_the_salvage() {
    for (table, shots, notes) in [("idx_shots_section", SHOTS, 0), ("shots", 0, 1)] {
        let dir = TempDir::new().unwrap();
        let path = cave(&dir);
        let page = root_page(&path, table);
        stomp(&path, page);

        assert_not_repaired(&path, "too damaged to repair in place");

        let data = salvage(&path);
        assert_eq!(data.line_count, LINES);
        assert_eq!(data.shot_count, shots, "{table}");
        assert_eq!(data.errors.len(), notes, "{:?}", data.errors);
    }
}

/// The damage 0.6.0's repair does fix: the project opens again, and the backup
/// is the damaged file.
#[test]
fn a_repairable_file_is_repaired_behind_a_backup() {
    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    miscount_free_pages(&path);
    let damaged = std::fs::read(&path).unwrap();
    assert!(state().do_load_project_full(path.clone()).is_err());

    let result = repair(&path);

    assert!(result.success, "{}", result.message);
    assert_eq!(
        result.message,
        "The project opens again. The damaged original is kept as cave.stalx.backup."
    );
    let after = folder(&path);
    assert_eq!(
        after.keys().collect::<Vec<_>>(),
        ["cave.stalx", "cave.stalx.backup"]
    );
    assert!(after["cave.stalx.backup"] == damaged);
    let opened = state();
    opened.do_load_project_full(path).unwrap();
    assert_eq!(opened.get_project_state().unwrap().lines().len(), LINES);
}

/// A repairable file whose newest commit is still in the WAL beside it.
fn damaged_with_wal(dir: &TempDir) -> PathBuf {
    let made = TempDir::new().unwrap();
    let live = cave(&made);
    miscount_free_pages(&live);
    let conn = Connection::open(&live).unwrap();
    conn.pragma_update(None, "journal_mode", "WAL").unwrap();
    conn.execute_batch(
        "PRAGMA wal_autocheckpoint = 0; UPDATE project SET name = 'Committed in the WAL';",
    )
    .unwrap();
    for name in ["cave.stalx", "cave.stalx-wal"] {
        std::fs::copy(live.with_file_name(name), dir.path().join(name)).unwrap();
    }
    dir.path().join("cave.stalx")
}

/// What an unfinished save left beside the file is part of it: the repaired
/// file and the backup both hold it, and each opens by itself.
/// Injection: back up the main file alone and the backup is the older survey.
#[test]
fn a_repair_keeps_what_the_wal_holds() {
    let dir = TempDir::new().unwrap();
    let path = damaged_with_wal(&dir);

    let result = repair(&path);

    assert!(result.success, "{}", result.message);
    assert_eq!(
        folder(&path).keys().collect::<Vec<_>>(),
        ["cave.stalx", "cave.stalx.backup"],
        "no sidecar is left to replay into the repaired file"
    );
    for file in [path, PathBuf::from(&result.backup_path)] {
        let name: String = Connection::open(&file)
            .unwrap()
            .query_row("SELECT name FROM project", [], |r| r.get(0))
            .unwrap();
        assert_eq!(name, "Committed in the WAL", "{}", file.display());
    }
}

/// A file a kill caught mid-save opens once its journal is rolled back, so
/// there is nothing to repair, and nothing is written.
#[test]
fn a_file_with_a_hot_journal_needs_no_repair() {
    crate::app_dirs::init_for_test();
    let dir = TempDir::new().unwrap();
    let path = legacy_with_hot_journal(dir.path());
    let before = folder(&path);

    let result = repair(&path);

    assert!(result.success, "{}", result.message);
    assert!(result.message.starts_with("Nothing to repair"));
    assert!(folder(&path) == before);
    assert!(salvage(&path).full_project_json.is_some());
}

/// A copy of the file at `path`, repaired, and its original as it was.
fn repaired_copy(path: &Path) -> (PrivateCopy, PathBuf) {
    let copy = PrivateCopy::of(path).unwrap();
    let CopyRepair::Repaired { original } = repair_copy(&copy) else {
        unreachable!("a sound copy repairs");
    };
    (copy, original)
}

/// The repaired copy never replaces a file that changed after it was copied,
/// nor one that gained a sidecar. The folder is left exactly as the other
/// program made it: no backup, no staged file.
/// Injection: keep the backup of an install that wrote nothing.
#[test]
fn a_file_that_changes_during_the_repair_is_left_alone() {
    type Change = fn(&Path);
    let changes: [Change; 3] = [
        |path| sql(path, "UPDATE project SET name = 'Edited meanwhile';"),
        |path| std::fs::write(path.with_file_name("cave.stalx-wal"), b"frames").unwrap(),
        |path| std::fs::remove_file(path).unwrap(),
    ];
    for change in changes {
        let dir = TempDir::new().unwrap();
        let path = cave(&dir);
        let (copy, original) = repaired_copy(&path);
        change(&path);
        let changed = folder(&path);

        let error = install_repaired(&path, &copy, &original).unwrap_err();

        assert!(error.contains("Nothing was changed"), "{error}");
        assert!(folder(&path) == changed, "the folder changed: {error}");
    }
}

/// Another program commits to the WAL while the repair is being installed. Its
/// commit is never lost. Until the original is replaced nothing is left behind;
/// after it, the original is whole, its WAL is back beside it, and the backup
/// stays.
/// Injection: drop the last look at the sidecars, and the commit goes with them.
#[test]
fn a_commit_to_the_wal_during_the_install_is_kept() {
    for (step, untouched) in [(Step::Staged, true), (Step::BeforeSetAside, false)] {
        let dir = TempDir::new().unwrap();
        let path = damaged_with_wal(&dir);
        let wal = path.with_file_name("cave.stalx-wal");
        let (copy, original) = repaired_copy(&path);
        let mut committed = std::fs::read(&wal).unwrap();
        committed.extend_from_slice(b"another commit");
        let (at, bytes) = (wal.clone(), committed.clone());
        ACT_AT.with(|act| {
            *act.borrow_mut() = Some((step, Box::new(move || std::fs::write(at, bytes).unwrap())));
        });
        let mut expected = folder(&path);
        expected.insert("cave.stalx-wal".to_owned(), committed);

        let error = install_repaired(&path, &copy, &original).unwrap_err();

        assert!(ACT_AT.with(|act| act.borrow().is_none()), "{step:?} ran");
        assert!(
            error.contains("was changed by another program"),
            "{step:?}: {error}"
        );
        if !untouched {
            let whole = std::fs::read(&original).unwrap();
            expected.insert("cave.stalx".to_owned(), whole.clone());
            expected.insert("cave.stalx.backup".to_owned(), whole);
        }
        let after = folder(&path);
        assert_eq!(
            after.keys().collect::<Vec<_>>(),
            expected.keys().collect::<Vec<_>>(),
            "{step:?}"
        );
        assert!(after == expected, "{step:?}: a file changed");
    }
}

/// What an interrupted save left may be newer than the damaged project, and
/// Recovery offers it: a repair, of either format, leaves it there.
/// Injection: install with `write_atomic` and both are swept away.
#[test]
fn a_repair_keeps_the_interrupted_saves_beside_the_file() {
    // The name an old build stages under, and one of this build's, of a
    // process that is gone.
    let left = ["cave.stalx.tmp", "cave.stalx.4194305.7.0badf00d.tmp"];
    let legacy = TempDir::new().unwrap();
    let path = cave(&legacy);
    for name in left {
        std::fs::copy(&path, path.with_file_name(name)).unwrap();
        sql(
            &path.with_file_name(name),
            "UPDATE project SET name = 'Newer survey';",
        );
    }
    miscount_free_pages(&path);
    let version_2 = TempDir::new().unwrap();
    let path_2 = super::project_salvage_tests::damaged_file(version_2.path());
    for name in left {
        std::fs::copy(path.with_file_name(name), path_2.with_file_name(name)).unwrap();
    }
    for path in [path, path_2] {
        let before = folder(&path);

        let result = repair(&path);

        assert!(result.success, "{}", result.message);
        let after = folder(&path);
        for name in left {
            assert!(after[name] == before[name], "{name}");
        }
        let offered = AppState::list_project_backups(&path)
            .into_iter()
            .filter(|b| b.kind == BackupKind::InterruptedSave)
            .count();
        assert_eq!(offered, left.len());
    }
}

/// The exported copy is converted already when it opens, so what the conversion
/// would say on an open is said now: here, a shot of no known kind, which is
/// taken for a reference.
/// Injection: drop `conversion_notes` and nothing says so.
#[test]
fn a_salvage_says_what_the_conversion_changed() {
    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    sql(&path, "UPDATE shots SET kind = x'07' WHERE id = 3;");
    miscount_free_pages(&path);

    let data = salvage(&path);

    assert_eq!(
        data.errors,
        [
            "The kind of shot 3 of \"Line 0\" could not be read, so it is marked as a reference, \
          which is not counted as passage."
        ]
    );
}

/// A file from a newer build is not this one's to repair or read.
#[test]
fn a_newer_legacy_file_is_refused_untouched() {
    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    sql(&path, "PRAGMA user_version = 99;");
    let before = folder(&path);
    for error in [
        state().repair_project_file(&path).unwrap_err(),
        AppState::salvage_project_file(&path).unwrap_err(),
    ] {
        assert!(error.contains("Update Stalagmight to open it."), "{error}");
    }
    assert!(folder(&path) == before);
}

/// An I/O error or a refused schema is not damage: no repair runs on either.
#[test]
fn only_damage_is_repaired() {
    use super::project_salvage::legacy_without_repair;
    use crate::persistence::migrate::{LegacyError, MigrateError};
    let refused = |error| legacy_without_repair(Err(&MigrateError::Legacy(error))).unwrap();
    let io = refused(LegacyError::Io(std::io::Error::other("disk full")));
    assert!(!io.success);
    assert!(io.message.contains("then try again"), "{}", io.message);
    let hostile = refused(LegacyError::RefusedSchema(
        crate::persistence::RefusedSchemaObject {
            what: "a view",
            name: "v".to_owned(),
        },
    ));
    assert!(!hostile.success);
    assert!(!hostile.message.contains("not damaged"));
}

#[test]
fn legacy_export_counts_the_lines_in_the_payload_it_can_return() {
    let dir = TempDir::new().unwrap();
    let path = cave(&dir);
    Connection::open(&path)
        .unwrap()
        .execute(
            "UPDATE sections SET name=?1 WHERE name='Line 0'",
            ["x".repeat(16 * 1024 * 1024)],
        )
        .unwrap();
    let rows = |data: &SalvagedData| {
        serde_json::from_str::<Vec<serde_json::Value>>(data.lines_json.as_deref().unwrap())
            .unwrap()
            .len()
    };
    let whole = salvage(&path);
    assert!(whole.full_project_json.is_some());
    assert_eq!(whole.line_count, LINES);
    assert_eq!(rows(&whole), LINES - 1);

    // The legacy reader can list two lines with the same id. Conversion
    // needs unique ids to associate the stations with their lines.
    sql(
        &path,
        "ALTER TABLE sections RENAME TO originals;
         CREATE TABLE sections AS SELECT * FROM originals;
         UPDATE sections SET id=(SELECT id FROM originals WHERE name='Line 1') WHERE name='Line 2';",
    );
    let summary = salvage(&path);
    assert!(summary.full_project_json.is_none());
    assert_eq!(summary.line_count, LINES - 1);
    assert_eq!(summary.line_count, rows(&summary));
}
