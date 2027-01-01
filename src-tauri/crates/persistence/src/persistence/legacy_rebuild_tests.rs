//! Rebuilding a damaged legacy survey ([`super::legacy_rebuild`]): what comes
//! back is the undamaged survey, whatever version wrote it, and a schema that
//! lies is refused before any table is read. Synthetic surveys only.

use std::path::{Path, PathBuf};

use rusqlite::Connection;
use stalagmight_legacy::models as m;
use stalagmight_legacy::{write_v18, write_v18_with, FileShape, LegacyExtras, WriteOptions};
use tempfile::TempDir;

use super::legacy_copy::PrivateCopy;
use super::migrate::migrate_path;
use super::recovery::{export_salvageable, repair_copy, CopyRepair};
use super::schema_verdict::SchemaVerdict;

#[path = "../../../legacy/tests/support/builder.rs"]
mod builder;

fn sql(path: &Path, statements: &str) {
    Connection::open(path)
        .expect("open to tamper")
        .execute_batch(statements)
        .expect("tamper");
}

/// Damage the definition of a table that holds no survey data, so SQLite can no
/// longer read the schema while the survey itself is untouched.
fn break_the_schema(path: &Path) {
    sql(
        path,
        "PRAGMA writable_schema = ON;
         UPDATE sqlite_master SET sql = 'CREATE TXBLE ' || substr(sql, 14)
         WHERE name = 'imported_file_hashes';",
    );
}

fn verdict(path: &Path) -> SchemaVerdict {
    SchemaVerdict::of(&Connection::open(path).expect("open"))
}

/// The survey the migration makes of the file at `path`, in comparable form.
/// The path differs between the two files and is not survey content.
fn survey(path: &Path) -> serde_json::Value {
    let mut project = migrate_path(path).expect("the survey opens").project;
    project.file_path = None;
    serde_json::to_value(&project).expect("a project serializes")
}

fn write(dir: &TempDir, name: &str, bytes: &[u8]) -> PathBuf {
    let path = dir.path().join(name);
    std::fs::write(&path, bytes).expect("write");
    path
}

/// Every table the 0.6.0 save writes, with its columns in order, is defined
/// here the same way. Without this a column added to the reader but forgotten
/// here would vanish from a salvage silently.
#[test]
fn the_rebuilt_tables_are_the_ones_0_6_0_wrote() {
    let shape = |path: &Path| -> Vec<(String, String, String, i64, Option<String>, i64)> {
        let conn = Connection::open(path).expect("open");
        let mut stmt = conn
            .prepare(
                "SELECT m.name, c.name, c.type, c.\"notnull\", c.dflt_value, c.pk
                 FROM sqlite_master m, pragma_table_info(m.name) c
                 WHERE m.type = 'table' ORDER BY m.name, c.cid",
            )
            .expect("prepare");
        let rows = stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get(2)?,
                r.get(3)?,
                r.get(4)?,
                r.get(5)?,
            ))
        });
        rows.expect("query")
            .collect::<Result<_, _>>()
            .expect("rows")
    };
    let dir = TempDir::new().expect("temp dir");
    let bytes = write_v18(&builder::kitchen_sink(), &LegacyExtras::default()).expect("write");
    let original = write(&dir, "original.stalx", &bytes);
    let rebuilt = dir.path().join("rebuilt.stalx");

    let notes = super::legacy_rebuild::rebuild(
        &original,
        &rebuilt,
        true,
        super::stalx_v2::MAX_PROJECT_FILE_BYTES,
        std::time::Duration::from_mins(1),
    )
    .expect("a sound file rebuilds");

    assert!(notes.is_empty(), "{notes:?}");
    assert_eq!(shape(&rebuilt), shape(&original));
}

/// With its schema damaged, every survey the tests can build comes back whole:
/// the salvage migrates to the same project as the undamaged file. Also as
/// 0.5.5 wrote it, and as older versions did, whose migrations must still run
/// (version 11 stored pitch with the other sign).
/// Injection: stamp the rebuilt file with the current version and the older
/// ones come back without their migrations.
#[test]
fn a_salvage_behind_a_damaged_schema_is_the_whole_survey() {
    let mut compared = 0;
    for (name, project) in builder::all() {
        for shape in [FileShape::Current, FileShape::Release055] {
            // 0: a file from before the stamp, whose project row says.
            for version in [18, 17, 11, 6, 0] {
                let dir = TempDir::new().expect("temp dir");
                let options = WriteOptions {
                    shape,
                    ..WriteOptions::default()
                };
                let bytes = write_v18_with(&project, &LegacyExtras::default(), &options)
                    .expect("the 0.6.0 save");
                let sound = write(&dir, "sound.stalx", &bytes);
                sql(
                    &sound,
                    &format!(
                        "UPDATE shots SET pitch_in = 10.0, pitch_out = 10.0;
                         PRAGMA user_version = {version};
                         UPDATE project SET schema_version = {};",
                        if version == 0 { 18 } else { version }
                    ),
                );
                let damaged = write(&dir, "damaged.stalx", &std::fs::read(&sound).expect("read"));
                break_the_schema(&damaged);
                assert!(matches!(verdict(&damaged), SchemaVerdict::Unreadable(_)));

                let salvage = export_salvageable(&damaged).expect("a salvage");

                let what = format!("{name} {shape:?} v{version}: {:?}", salvage.data.errors);
                let file = salvage.project_file.as_ref().expect(&what);
                assert_eq!(survey(file), survey(&sound), "{what}");
                assert_eq!(salvage.data.errors.len(), 1, "only the warning: {what}");
                assert_eq!(salvage.data.line_count, project.lines.len(), "{what}");
                compared += 1;
            }
        }
    }
    assert_eq!(compared, 60);
}

/// The mode that reads past damage turns off SQLite's own comparison of an
/// entry with its SQL, so a table can hide from the usual guard behind another
/// name, and a view or trigger behind another type. Each is refused before a
/// table is read.
#[test]
fn a_damaged_schema_that_also_lies_is_refused() {
    let hidden_generated = "ALTER TABLE project RENAME TO project_old;
        CREATE TABLE project (id INTEGER PRIMARY KEY, location TEXT, created_at TEXT,
            modified_at TEXT, schema_version INTEGER,
            name TEXT AS (hex(zeroblob(1000 + id))) VIRTUAL);
        INSERT INTO project (id) VALUES (1);
        PRAGMA writable_schema = ON;
        UPDATE sqlite_master SET name = 'harmless', tbl_name = 'harmless'
            WHERE name = 'project';";
    let insert = |kind: &str, name: &str, root: i64, sql: &str| {
        format!(
            "PRAGMA writable_schema = ON;
             INSERT INTO sqlite_master VALUES ('{kind}', '{name}', '{name}', {root}, '{sql}');"
        )
    };
    let trigger = "CREATE TRIGGER t AFTER INSERT ON shots BEGIN DELETE FROM shots; END";
    for (what, tamper) in [
        ("generated column", hidden_generated.to_owned()),
        ("trigger", insert("trigger", "t", 0, trigger)),
        ("trigger typed table", insert("table", "t", 2, trigger)),
        ("view", insert("view", "v", 0, "CREATE VIEW v AS SELECT 1")),
        (
            "view typed table",
            insert("table", "v", 2, "CREATE VIEW v AS SELECT 1"),
        ),
        (
            "virtual table",
            insert("table", "v", 0, "CREATE VIRTUAL TABLE v USING fts5(x)"),
        ),
        (
            "comment before the keyword",
            insert("table", "v", 2, "CREATE/**/TABLE zero(x)"),
        ),
        (
            "trigger behind a comment",
            insert("table", "t", 2, &format!("/*x*/{trigger}")),
        ),
        (
            "view behind a line comment",
            insert("table", "v", 2, "--x\nCREATE VIEW v AS SELECT 1"),
        ),
        (
            "virtual table behind a comment",
            insert("table", "v", 2, "/*x*/CREATE VIRTUAL TABLE v USING fts5(x)"),
        ),
        (
            "trigger split by a comment",
            insert("table", "t", 2, &trigger.replacen(' ', "/*x*/", 1)),
        ),
        (
            "comment that never ends",
            insert("table", "v", 2, "/*x CREATE VIEW v AS SELECT 1"),
        ),
        (
            "pragma name",
            "CREATE TABLE pragma_table_list (x);".to_owned(),
        ),
        (
            "name that is not text",
            "CREATE TABLE zzz (a); PRAGMA writable_schema = ON;
             UPDATE sqlite_master SET name = CAST(x'7aff7a' AS TEXT) WHERE name = 'zzz';"
                .to_owned(),
        ),
        (
            "plain generated column",
            "ALTER TABLE sections ADD COLUMN g AS (length(name));".to_owned(),
        ),
    ] {
        let dir = TempDir::new().expect("temp dir");
        let bytes = write_v18(&builder::kitchen_sink(), &LegacyExtras::default()).expect("write");
        let path = write(&dir, "cave.stalx", &bytes);
        // The damage first: a tampered schema may refuse any further change.
        sql(
            &path,
            &format!(
                "{tamper} PRAGMA writable_schema = ON;
                 UPDATE sqlite_master SET sql = 'CREATE TXBLE ' || substr(sql, 14)
                 WHERE name = 'imported_file_hashes';"
            ),
        );

        let error = export_salvageable(&path).map(|s| s.data).expect_err(what);

        assert!(
            error.to_string().contains("Nothing was read from it"),
            "{what}: {error}"
        );
    }
}

/// A row that points nowhere, a value that is not text and a lost project row
/// each cost only themselves.
#[test]
fn what_cannot_be_used_is_left_out_and_named() {
    let dir = TempDir::new().expect("temp dir");
    let bytes = write_v18(&builder::kitchen_sink(), &LegacyExtras::default()).expect("write");
    let path = write(&dir, "cave.stalx", &bytes);
    sql(
        &path,
        "PRAGMA foreign_keys = OFF;
         INSERT INTO station_merges (station_a_section, station_a_index, station_b_section,
             station_b_index, merged_at) VALUES (9998, 0, 9999, 0, '2023-11-14T22:13:20+00:00');
         UPDATE station_comments SET comment = CAST(x'61ff62' AS TEXT);
         DELETE FROM project;",
    );

    let salvage = export_salvageable(&path).expect("a salvage");

    assert_eq!(
        salvage.data.errors,
        [
            "Left out because the line they belong to could not be read: station merges (1).",
            "The project's name, location and dates could not be read.",
        ]
    );
    let project = migrate_path(salvage.project_file.as_ref().expect("a project"))
        .expect("it opens")
        .project;
    assert_eq!(project.name, "Recovered project");
    assert_eq!(project.lines().len(), builder::kitchen_sink().lines.len());
}

/// A 0.6.0 file of one line per entry of `lines`, each shot `lengths` metres,
/// every station of the first line named `S0`, `S1`, ...
fn named_line(dir: &TempDir, lines: &[&[f64]]) -> PathBuf {
    let mut project = m::Project::new("Gaps".to_owned(), None);
    for (n, lengths) in lines.iter().enumerate() {
        let id = project
            .add_line(m::LineData {
                name: Some(format!("Line {n}")),
                color: "#336699".to_owned(),
                shots: lengths
                    .iter()
                    .enumerate()
                    .map(|(i, length)| m::ShotData {
                        // The same in every line: 0.6.0 allows it.
                        uuid: Some(format!("shot-{i}")),
                        azimuth_in: 90.0,
                        azimuth_out: 90.0,
                        length: *length,
                        depth_in: 2.0,
                        depth_out: 2.0,
                        ..Default::default()
                    })
                    .collect(),
                ..Default::default()
            })
            .id;
        if n == 0 {
            for i in 0..=lengths.len() {
                let station = m::StationRef::new(id, u32::try_from(i).expect("small"));
                project
                    .set_station_name(station, &format!("S{i}"))
                    .expect("a name");
            }
        }
    }
    write(
        dir,
        "cave.stalx",
        &write_v18(&project, &LegacyExtras::default()).expect("write"),
    )
}

/// Make the shots of the first line numbered `lost` unusable.
fn lose_shots(path: &Path, lost: &[usize]) {
    for number in lost {
        sql(
            path,
            &format!(
                "UPDATE shots SET length = x'00' WHERE sequence_order = {number}
                 AND section_id = (SELECT MIN(id) FROM sections);"
            ),
        );
    }
}

fn query<T: rusqlite::types::FromSql>(path: &Path, sql: &str) -> Vec<T> {
    Connection::open(path)
        .expect("open")
        .prepare(sql)
        .expect("prepare")
        .query_map([], |row| row.get(0))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
}

/// Whichever shots of a line are lost, every station left has the name it had,
/// and no two shots meet that did not. Shot `i` is `10 + i` metres long and runs
/// from `S{i}` to `S{i+1}`.
/// Injection: skip `cut_at_missing_shots` and the names move up a station from
/// the first gap on.
#[test]
fn no_station_takes_another_ones_name_whatever_is_lost() {
    const SHOTS: usize = 6;
    let lengths: Vec<f64> = (10..16).map(f64::from).collect();
    for mask in 1_usize..1 << SHOTS {
        let lost: Vec<usize> = (0..SHOTS).filter(|i| mask & (1 << i) != 0).collect();
        let dir = TempDir::new().expect("temp dir");
        let path = named_line(&dir, &[&lengths, &[7.0]]);
        lose_shots(&path, &lost);

        let salvage = export_salvageable(&path).expect("a salvage");

        let what = format!("lost {lost:?}: {:?}", salvage.data.errors);
        let file = salvage.project_file.as_ref().expect(&what);
        let ends: Vec<String> = query(
            file,
            "SELECT CAST(s.length AS INTEGER) || ' ' || a.name || ' ' || b.name FROM shots s
             JOIN station_names a ON a.section_id = s.section_id
                 AND a.station_index = s.sequence_order
             JOIN station_names b ON b.section_id = s.section_id
                 AND b.station_index = s.sequence_order + 1
             ORDER BY s.length",
        );
        let kept: Vec<usize> = (0..SHOTS).filter(|i| !lost.contains(i)).collect();
        let expected: Vec<String> = kept
            .iter()
            .map(|i| format!("{} S{i} S{}", 10 + i, i + 1))
            .collect();
        assert_eq!(ends, expected, "{what}");
        let mut stations: Vec<usize> = kept.iter().flat_map(|i| [*i, i + 1]).collect();
        stations.dedup();
        // A line with no shots left still has its start.
        let names = stations.len().max(1);
        let stored: Vec<i64> = query(file, "SELECT COUNT(*) FROM station_names");
        assert_eq!(stored, [i64::try_from(names).expect("small")], "{what}");
        assert_eq!(
            salvage
                .data
                .errors
                .iter()
                .any(|note| note.contains("station names")),
            names < SHOTS + 1,
            "{what}"
        );
        migrate_path(file).expect(&what);
    }
}

/// What names a station goes with it when its line is cut: a merge, a datum, a
/// comment, the GPS table, the section and the credits. The other line, whose
/// shot has the same uuid, keeps its own.
#[test]
fn a_line_cut_at_a_lost_shot_keeps_what_was_on_it() {
    let dir = TempDir::new().expect("temp dir");
    let path = named_line(&dir, &[&[10.0, 11.0, 12.0], &[7.0]]);
    let ids: Vec<i64> = query(&path, "SELECT id FROM sections ORDER BY id");
    let (main, side) = (ids[0], ids[1]);
    sql(
        &path,
        &format!(
            "INSERT INTO station_merges (station_a_section, station_a_index, station_b_section,
                 station_b_index, merged_at)
                 VALUES ({main}, 2, {side}, 0, '2023-11-14T22:13:20+00:00');
             INSERT INTO zero_datums (section_id, station_index, latitude, longitude,
                 depth_reference) VALUES ({main}, 3, 20.5, -87.25, 0.0);
             INSERT INTO zero_datum_extras (position, section_id, station_index, shot_uuid,
                 in_zero_datums, accuracy_m) VALUES (0, {main}, 3, 'shot-2', 1, 4.0);
             INSERT INTO station_comments VALUES ({main}, 1, 'before'), ({main}, 2, 'after');
             INSERT INTO shot_credits (section_id, shot_uuid, surveyors)
                 VALUES ({main}, 'shot-2', 'Ada'), ({side}, 'shot-2', 'Bo');
             UPDATE sections SET azimuth_north = 'true';"
        ),
    );
    lose_shots(&path, &[1]);

    let salvage = export_salvageable(&path).expect("a salvage");

    let file = salvage.project_file.as_ref().expect("a project");
    let part: i64 = query(
        file,
        "SELECT id FROM sections WHERE name = 'Line 0 (part 2)'",
    )[0];
    assert!(part != main && part != side);
    let at = |table: &str, columns: &str| -> Vec<String> {
        query(file, &format!("SELECT {columns} FROM {table} ORDER BY 1"))
    };
    let on = "section_id || ':' || station_index";
    assert_eq!(
        at(
            "station_merges",
            "station_a_section || ':' || station_a_index || '=' ||
             station_b_section || ':' || station_b_index"
        ),
        [format!("{part}:0={side}:0")]
    );
    assert_eq!(at("zero_datums", on), [format!("{part}:1")]);
    assert_eq!(at("zero_datum_extras", on), [format!("{part}:1")]);
    assert_eq!(
        at("station_comments", &format!("comment || {on}")),
        [format!("after{part}:0"), format!("before{main}:1")]
    );
    assert_eq!(
        at("shot_credits", "surveyors || section_id"),
        [format!("Ada{part}"), format!("Bo{side}")]
    );
    assert_eq!(
        at("sections", "id || ' ' || azimuth_north").len(),
        3,
        "each piece keeps its line's north reference"
    );
    assert_eq!(salvage.data.line_count, 3);
    assert_eq!(
        salvage.data.errors,
        [
            "Damaged shots left out: 1.",
            "Shots are missing from the middle of \"Line 0\", so it is now 2 lines: \"Line 0\" and \
             \"Line 0 (part 2)\". Join them where you know how they connect: until \
             then the map may not show the later part where it really is.",
        ]
    );
    migrate_path(file).expect("it opens");
}

/// One value of the wrong type, or a column gone from a table, costs that value
/// and nothing else: the reader alone would refuse the whole project over it.
#[test]
fn damaged_details_never_cost_the_survey() {
    for (tamper, note) in [
        (
            "UPDATE project SET location = x'00ff';",
            "Values that could not be read in the project details were left blank or set to a \
             default: 1.",
        ),
        (
            "ALTER TABLE project DROP COLUMN location;",
            "The file no longer says this about its project details: location.",
        ),
        (
            "UPDATE project SET created_at = 'yesterday';",
            "Values that could not be read in the project details were left blank or set to a \
             default: 1.",
        ),
        (
            "ALTER TABLE sections DROP COLUMN surveyor; ALTER TABLE sections DROP COLUMN date;
             ALTER TABLE sections DROP COLUMN color;",
            "The file no longer says this about its lines: surveyor, date, color.",
        ),
        (
            "UPDATE sections SET date = x'00', color = x'00' WHERE id = 1;",
            "Values that could not be read in the lines were left blank or set to a default: 2.",
        ),
        (
            "UPDATE shots SET left_distance = 'wide' WHERE id = 1;",
            "Values that could not be read in the shots were left blank or set to a default: 1.",
        ),
    ] {
        let dir = TempDir::new().expect("temp dir");
        let path = named_line(&dir, &[&[10.0, 11.0], &[7.0]]);
        sql(&path, tamper);

        let salvage = export_salvageable(&path).expect("a salvage");

        assert_eq!(salvage.data.errors, [note], "{tamper}");
        assert_eq!((salvage.data.line_count, salvage.data.shot_count), (2, 3));
        let file = salvage.project_file.as_ref().expect(tamper);
        assert_eq!(migrate_path(file).expect(tamper).project.lines().len(), 2);
    }
}

/// A table the file should have and does not is a loss the user must hear of,
/// not an empty list.
#[test]
fn a_missing_table_is_reported() {
    for (table, note, shots) in [
        (
            "shots",
            "The file has no list of shots, so none could be read.",
            0,
        ),
        (
            "station_merges",
            "The file has no list of station merges, so none could be read.",
            3,
        ),
        (
            "loop_closures",
            "The file has no list of loop closures, so none could be read.",
            3,
        ),
    ] {
        let dir = TempDir::new().expect("temp dir");
        let path = named_line(&dir, &[&[10.0, 11.0], &[7.0]]);
        sql(&path, &format!("DROP TABLE {table};"));
        break_the_schema(&path);

        let salvage = export_salvageable(&path).expect("a salvage");

        let errors = &salvage.data.errors;
        assert!(errors.iter().any(|e| e == note), "{table}: {errors:?}");
        assert_eq!(
            (salvage.data.line_count, salvage.data.shot_count),
            (2, shots)
        );
    }
}

/// Without a stamp or a project row, only the shots say how old the file is.
/// One that stores a flag needs the steps that turn it into a kind: taken for a
/// current file, its references would be lost, or the file not open at all.
/// Injection: stamp the newest version and the salvage does not open.
#[test]
fn an_unstamped_old_file_without_a_project_row_is_still_migrated() {
    let make = |dir: &TempDir, with_row: bool| {
        let path = named_line(dir, &[&[10.0, 11.0, 12.0], &[7.0]]);
        sql(
            &path,
            "ALTER TABLE shots ADD COLUMN is_reference INTEGER NOT NULL DEFAULT 0;
             UPDATE shots SET is_reference = 1 WHERE id = 2;
             ALTER TABLE shots DROP COLUMN kind;
             UPDATE project SET schema_version = 12, name = 'Recovered project';
             PRAGMA user_version = 0;",
        );
        if !with_row {
            sql(&path, "DELETE FROM project;");
        }
        path
    };
    let dir = TempDir::new().expect("temp dir");
    let sound = survey(&make(&dir, true));
    let dir = TempDir::new().expect("temp dir");
    let salvage = export_salvageable(&make(&dir, false)).expect("a salvage");

    let recovered = survey(salvage.project_file.as_ref().expect("it opens"));
    assert_eq!(recovered["lines"], sound["lines"]);
    let kinds: Vec<&serde_json::Value> = recovered["lines"][0]["shots"]
        .as_array()
        .expect("shots")
        .iter()
        .map(|shot| &shot["kind"])
        .collect();
    assert!(kinds[1] != kinds[0], "the flagged shot is not a plain one");
}

/// Point every entry of the interior b-tree page `page` at `child`.
fn point_all_at(bytes: &mut [u8], page: u32, child: u32) {
    let start = (page as usize - 1) * 512;
    assert_eq!(bytes[start], 5, "an interior table page");
    let u16_at =
        |bytes: &[u8], at: usize| usize::from(u16::from_be_bytes([bytes[at], bytes[at + 1]]));
    for i in 0..u16_at(bytes, start + 3) {
        let cell = start + u16_at(bytes, start + 12 + 2 * i);
        bytes[cell..cell + 4].copy_from_slice(&child.to_be_bytes());
    }
    bytes[start + 8..start + 12].copy_from_slice(&child.to_be_bytes());
}

/// A few pages that list each other many times over hold millions of rows. The
/// copy stops at what a file of that size can hold, and says it stopped.
/// Injection: ignore the budget and the rebuild reads all of them.
#[test]
fn a_table_larger_than_its_file_is_cut_off() {
    let dir = TempDir::new().expect("temp dir");
    let bytes = write_v18(&builder::hub(3), &LegacyExtras::default()).expect("write");
    let path = write(&dir, "cave.stalx", &bytes);
    sql(
        &path,
        "PRAGMA page_size = 512; VACUUM;
         WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 4000)
         INSERT INTO shots (section_id, sequence_order, azimuth_in, azimuth_out, length,
             depth_in, depth_out) SELECT 1, 1000 + x, 0, 0, 1, 1, 1 FROM c;",
    );
    let root: u32 = Connection::open(&path)
        .expect("open")
        .query_row(
            "SELECT rootpage FROM sqlite_master WHERE name = 'shots'",
            [],
            |r| r.get(0),
        )
        .expect("root");
    let mut bytes = std::fs::read(&path).expect("read");
    let first_child = |bytes: &[u8], page: u32| {
        let start = (page as usize - 1) * 512;
        let cell = start + usize::from(u16::from_be_bytes([bytes[start + 12], bytes[start + 13]]));
        u32::from_be_bytes(bytes[cell..cell + 4].try_into().expect("a page number"))
    };
    // Three interior pages under the root, each listing only the next.
    let interior: Vec<u32> = (2..=u32::try_from(bytes.len() / 512).expect("pages"))
        .filter(|page| *page != root && bytes[(*page as usize - 1) * 512] == 5)
        .take(3)
        .collect();
    let leaf = first_child(&bytes, interior[2]);
    point_all_at(&mut bytes, root, interior[0]);
    point_all_at(&mut bytes, interior[0], interior[1]);
    point_all_at(&mut bytes, interior[1], interior[2]);
    point_all_at(&mut bytes, interior[2], leaf);
    std::fs::write(&path, &bytes).expect("write");

    let salvage = export_salvageable(&path).expect("a salvage");

    assert!(
        salvage
            .data
            .errors
            .iter()
            .any(|note| note.starts_with("The file is damaged where it stores shots:")),
        "{:?}",
        salvage.data.errors
    );
}

/// REINDEX, VACUUM and the quick check run on a clean verdict only. Each file
/// here gets past an ordinary guard as "corrupt", and VACUUM alone would
/// rewrite it with its trigger or CHECK live.
/// Injection: run the repair on `Unreadable` too, and the first case comes back
/// `Repaired` or `Failed` with the copy rewritten.
#[test]
fn the_repair_runs_nothing_on_a_schema_it_cannot_vouch_for() {
    for tamper in [
        "PRAGMA writable_schema = ON;
         INSERT INTO sqlite_master VALUES ('table', 't', 't', 2,
             'CREATE TRIGGER t AFTER INSERT ON sections BEGIN DELETE FROM shots; END');",
        "CREATE TABLE aaa (x, CHECK (length(hex(zeroblob(10 + x))) > 0));
         INSERT INTO aaa VALUES (1);
         PRAGMA writable_schema = ON;
         UPDATE sqlite_master SET name = 'bbb' WHERE name = 'aaa';",
        "CREATE INDEX i ON shots(length(hex(zeroblob(10 + depth_in))));
         CREATE TABLE zzz (a);
         PRAGMA writable_schema = ON;
         UPDATE sqlite_master SET name = CAST(x'7aff7a' AS TEXT),
             tbl_name = CAST(x'7aff7a' AS TEXT),
             sql = CAST(x'435245415445205441424c4520227aff7a2220286129' AS TEXT)
         WHERE name = 'zzz';",
    ] {
        let dir = TempDir::new().expect("temp dir");
        let bytes = write_v18(&builder::kitchen_sink(), &LegacyExtras::default()).expect("write");
        let path = write(&dir, "cave.stalx", &bytes);
        sql(&path, tamper);
        let copy = PrivateCopy::of(&path).expect("a copy");
        let before = std::fs::read(copy.path()).expect("read");

        let outcome = repair_copy(&copy);

        assert!(matches!(outcome, CopyRepair::Refused(_)), "{outcome:?}");
        assert_eq!(std::fs::read(copy.path()).expect("read"), before);
    }
}

/// Busy and I/O errors say nothing about the file, damage is damage, and
/// anything else a schema read reports is something the file chose.
#[test]
fn a_failed_check_is_never_taken_for_a_clean_one() {
    let failure = |code: i32| {
        SchemaVerdict::of_error(&rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(code),
            None,
        ))
    };
    for code in [
        rusqlite::ffi::SQLITE_BUSY,
        rusqlite::ffi::SQLITE_IOERR,
        rusqlite::ffi::SQLITE_CANTOPEN,
        rusqlite::ffi::SQLITE_INTERRUPT,
    ] {
        assert!(
            matches!(failure(code), SchemaVerdict::TryAgain(_)),
            "{code}"
        );
    }
    for code in [rusqlite::ffi::SQLITE_CORRUPT, rusqlite::ffi::SQLITE_NOTADB] {
        assert!(
            matches!(failure(code), SchemaVerdict::Unreadable(_)),
            "{code}"
        );
    }
    for error in [
        rusqlite::Error::InvalidQuery,
        rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_TOOBIG),
            None,
        ),
    ] {
        assert!(matches!(
            SchemaVerdict::of_error(&error),
            SchemaVerdict::Hostile(_)
        ));
    }
}

#[test]
fn an_oversized_line_name_only_costs_its_summary_row() {
    let dir = TempDir::new().expect("temp dir");
    let path = named_line(&dir, &[&[3.0], &[4.0]]);
    let length = 16 * 1024 * 1024 + 1;
    Connection::open(&path)
        .expect("open")
        .execute(
            "UPDATE sections SET name=?1 WHERE name='Line 0'",
            ["x".repeat(length)],
        )
        .expect("large line name");
    stalagmight_legacy::open_path(
        &path,
        &stalagmight_legacy::OpenOptions {
            with_adjusted: false,
            ..Default::default()
        },
    )
    .expect("the whole project opens");
    let salvage = export_salvageable(&path).expect("a salvage");
    let file = salvage.project_file.as_ref().expect("whole project");
    assert_eq!(
        query::<i64>(file, "SELECT max(length(name)) FROM sections"),
        [i64::try_from(length).expect("length")]
    );
    assert_eq!(query::<i64>(file, "SELECT count(*) FROM sections"), [2]);
    let list: Vec<serde_json::Value> =
        serde_json::from_str(salvage.data.lines_json.as_deref().expect("summary"))
            .expect("line list");
    assert_eq!(salvage.data.line_count, list.len());
    assert_eq!(list.len(), 1);
    assert_eq!(list[0]["name"], "Line 1");
    assert_eq!(salvage.data.errors.len(), 1);
    assert!(salvage.data.errors[0].contains("too large"));
}

#[test]
fn ordinary_migration_splits_gaps_before_resolving_stations_and_shot_warnings() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 11., 12., 13., 14.], &[7.]]);
    let ids: Vec<u32> = query(&path, "SELECT id FROM sections ORDER BY id");
    let (main, side) = (ids[0], ids[1]);
    sql(
        &path,
        &format!(
            "DELETE FROM shots WHERE section_id = {main} AND sequence_order = 2;
         UPDATE shots SET kind = 99 WHERE section_id = {main} AND sequence_order = 4;
         INSERT INTO station_comments VALUES ({main}, 4, 'beyond gap');
         INSERT INTO station_merges (station_a_section, station_a_index, station_b_section,
             station_b_index, merged_at) VALUES ({main}, 5, {side}, 0, '2023-11-14T22:13:20+00:00');
         INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
             VALUES ({main}, 4, 20.5, -87.25, 0.0);
         INSERT INTO resolved_warnings (section_id, shot_id, shot_uuid, warning_code, resolved_at)
             VALUES ({main}, 4, 'shot-4', 'length', '2023-11-14T22:13:20+00:00'),
                    ({main}, 1, NULL, 'positional', '2023-11-14T22:13:20+00:00');"
        ),
    );
    let before = std::fs::read(&path).unwrap();
    let migrated = migrate_path(&path).unwrap();
    let project = &migrated.project;
    let first = project.line(main).unwrap();
    let part = project
        .lines()
        .iter()
        .find(|line| line.id != main && line.id != side)
        .unwrap();
    assert_eq!(first.shots.len(), 2);
    assert_eq!(part.shots.len(), 2);
    assert_ne!(first.shots[1].to, part.start);
    assert_eq!(project.station(part.start).unwrap().name, "S3");
    let fourth = project.station(part.shots[0].to).unwrap();
    assert_eq!(fourth.name, "S4");
    assert_eq!(fourth.comment.as_deref(), Some("beyond gap"));
    assert_eq!(project.datums[0].station, fourth.id);
    assert_eq!(part.shots[1].to, project.line(side).unwrap().start);
    let warning = &migrated.extras.unrecognised_shot_kinds[0];
    assert_eq!(
        (warning.line_id, warning.shot_number, warning.shot_id),
        (part.id, 2, part.shots[1].id)
    );
    assert_eq!(migrated.extras.ignored_warnings.len(), 1);
    assert_eq!(migrated.extras.ignored_warnings[0].shot, part.shots[1].uuid);
    assert_eq!(std::fs::read(&path).unwrap(), before);
}

#[test]
fn negative_sequence_moves_station_keys_from_the_high_end() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 11., 12.], &[7.]]);
    sql(
        &path,
        "UPDATE shots SET sequence_order = -1 WHERE sequence_order = 2;",
    );
    let conn = Connection::open(&path).unwrap();
    stalagmight_legacy::persistence::legacy_gaps::cut_at_missing_shots(&conn, true).unwrap();
    let names: Vec<String> = query(
        &path,
        "SELECT station_index || name FROM station_names ORDER BY station_index",
    );
    assert_eq!(names, ["1S0", "2S1", "3S2"]);
}

#[test]
fn shot_warning_uses_survey_position_when_sequence_numbers_start_above_zero() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 11., 12.]]);
    sql(
        &path,
        "UPDATE shots SET sequence_order = sequence_order + 10;
                UPDATE shots SET kind = 99 WHERE sequence_order = 11;",
    );
    let migrated = migrate_path(&path).unwrap();
    let line = &migrated.project.lines()[0];
    let warning = &migrated.extras.unrecognised_shot_kinds[0];
    assert_eq!(warning.shot_number, 2);
    assert_eq!(warning.shot_id, line.shots[1].id);
}

#[test]
fn ordinary_splits_require_a_free_line_id_before_moving_shots() {
    for remaining in [0, 1] {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(&format!(
            "CREATE TABLE sections(id INTEGER PRIMARY KEY, name TEXT);
             CREATE TABLE shots(section_id INTEGER, sequence_order INTEGER);
             INSERT INTO shots VALUES (0,0),(0,2);
             WITH RECURSIVE ids(id) AS (SELECT 0 UNION ALL SELECT id+1 FROM ids WHERE id < {})
             INSERT INTO sections SELECT id, 'Line' FROM ids;",
            m::MAX_LINE_ID - remaining
        ))
        .unwrap();
        let result = stalagmight_legacy::persistence::legacy_gaps::split_for_open(&conn);
        assert_eq!(result.is_ok(), remaining == 1, "{result:?}");
        let shots: Vec<(u32, u32)> = conn
            .prepare("SELECT section_id, sequence_order FROM shots ORDER BY rowid")
            .unwrap()
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap();
        assert_eq!(
            shots,
            [
                (0, 0),
                if remaining == 1 {
                    (m::MAX_LINE_ID, 0)
                } else {
                    (0, 2)
                }
            ]
        );
    }
}

#[test]
fn a_uuid_ignore_follows_its_piece_even_when_another_line_keeps_that_uuid() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 11., 12.], &[7.]]);
    let ids: Vec<u32> = query(&path, "SELECT id FROM sections ORDER BY id");
    let (main, side) = (ids[0], ids[1]);
    sql(
        &path,
        &format!(
            "DELETE FROM shots WHERE sequence_order=1;
         UPDATE shots SET uuid='shot-2' WHERE section_id={side};
         INSERT INTO resolved_warnings(section_id,shot_id,shot_uuid,warning_code,resolved_at)
         VALUES ({main},2,'shot-2','length','2023-11-14T22:13:20+00:00');"
        ),
    );
    let migrated = migrate_path(&path).unwrap();
    let part = migrated
        .project
        .lines()
        .iter()
        .find(|line| !ids.contains(&line.id))
        .unwrap();
    assert_eq!(migrated.extras.ignored_warnings[0].shot, part.shots[0].uuid);
}

#[test]
fn duplicate_sequence_order_cannot_bypass_sparse_split() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 11., 12.]]);
    let main: u32 = query(&path, "SELECT MIN(id) FROM sections")[0];
    sql(
        &path,
        &format!(
            "PRAGMA foreign_keys = OFF;
             CREATE TABLE shots_dup AS SELECT * FROM shots;
             DROP TABLE shots;
             ALTER TABLE shots_dup RENAME TO shots;
             UPDATE shots SET sequence_order = 0 WHERE section_id = {main} AND sequence_order = 1;
             INSERT INTO station_comments VALUES ({main}, 2, 'after gap'), ({main}, 3, 'terminal');"
        ),
    );
    let migrated = migrate_path(&path).unwrap();
    assert_eq!(migrated.extras.load_changes.split_lines, 1);
    assert_eq!(migrated.project.lines().len(), 3);
    let third = migrated
        .project
        .lines()
        .iter()
        .find(|line| line.shots.len() == 1 && (line.shots[0].length - 12.0).abs() < 1e-9)
        .expect("shot at sequence_order 2 becomes its own piece");
    let start = migrated.project.station(third.start).unwrap();
    let end = migrated.project.station(third.shots[0].to).unwrap();
    assert_eq!(start.name, "S2");
    assert_eq!(start.comment.as_deref(), Some("after gap"));
    assert_eq!(end.name, "S3");
    assert_eq!(end.comment.as_deref(), Some("terminal"));
}

#[test]
fn sole_line_missing_first_shot_keeps_both_surviving_endpoints_and_reports_change() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 15.]]);
    let main: u32 = query(&path, "SELECT MIN(id) FROM sections")[0];
    sql(
        &path,
        &format!(
            "DELETE FROM shots WHERE section_id = {main} AND sequence_order = 0;
             INSERT INTO station_comments VALUES ({main}, 0, 'lost start'),
                 ({main}, 1, 'surviving start'), ({main}, 2, 'surviving end');
             INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                 VALUES ({main}, 1, 20.5, -87.25, 0.0), ({main}, 2, 20.5002, -87.2498, 0.0);"
        ),
    );
    let migrated = migrate_path(&path).unwrap();
    assert_eq!(migrated.extras.load_changes.trimmed_lines, 1);
    assert!(migrated.extras.load_changes.dropped_station_rows > 0);
    assert_eq!(migrated.project.lines().len(), 1);
    let line = &migrated.project.lines()[0];
    assert_eq!(line.shots.len(), 1);
    assert!((line.shots[0].length - 15.0).abs() < 1e-9);
    let start = migrated.project.station(line.start).unwrap();
    let end = migrated.project.station(line.shots[0].to).unwrap();
    assert_eq!(start.name, "S1");
    assert_eq!(start.comment.as_deref(), Some("surviving start"));
    assert_eq!(end.name, "S2");
    assert_eq!(end.comment.as_deref(), Some("surviving end"));
    assert_eq!(migrated.project.datums.len(), 2);
    assert_eq!(migrated.project.datums[0].station, start.id);
    assert!((migrated.project.datums[0].gps.latitude - 20.5).abs() < 1e-9);
    assert_eq!(migrated.project.datums[1].station, end.id);
    assert!((migrated.project.datums[1].gps.latitude - 20.5002).abs() < 1e-9);
}

#[test]
fn large_gap_split_with_many_merges_is_fast_and_respects_deadline() {
    let build_db = || {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE sections(id INTEGER PRIMARY KEY, name TEXT);
             CREATE TABLE shots(section_id INTEGER, sequence_order INTEGER, uuid TEXT);
             CREATE TABLE station_merges(
                 station_a_section INTEGER, station_a_index INTEGER,
                 station_b_section INTEGER, station_b_index INTEGER
             );
             INSERT INTO sections VALUES (1, 'Sparse'), (2, 'Anchor');
             INSERT INTO shots VALUES (2, 0, 'anchor-0');
             WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
             INSERT INTO shots SELECT 1, i * 2, 'u-' || i FROM n;
             WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 4999)
             INSERT INTO station_merges SELECT 1, i * 2 + 1, 2, 0 FROM n;",
        )
        .unwrap();
        conn
    };

    let expired_conn = build_db();
    let err = stalagmight_legacy::persistence::legacy_gaps::split_for_open_before(
        &expired_conn,
        Some(std::time::Instant::now()),
    )
    .unwrap_err();
    assert!(
        err.to_string().contains("interrupted"),
        "expected deadline interrupt, got: {err}"
    );

    let conn = build_db();
    let started = std::time::Instant::now();
    let repair = stalagmight_legacy::persistence::legacy_gaps::split_for_open_before(
        &conn,
        Some(started + std::time::Duration::from_secs(10)),
    )
    .unwrap();
    let elapsed = started.elapsed();
    assert!(
        elapsed < std::time::Duration::from_secs(5),
        "5000 pieces + 5000 merges took too long: {elapsed:?}"
    );
    assert_eq!(repair.split_lines, 1);
    assert_eq!(repair.dropped_station_rows, 0);
    assert_eq!(repair.split_line_parents.len(), 4999);
    let surviving: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM station_merges WHERE station_a_index = 1",
            [],
            |row| row.get(0),
        )
        .unwrap();
    assert_eq!(surviving, 5000);
}

#[test]
fn older_schema_zero_datum_extras_without_start_shot_uuid_preserves_fixes_after_leading_gap() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 15.], &[12.]]);
    let lines: Vec<u32> = query(&path, "SELECT id FROM sections ORDER BY id");
    let (line_a, line_b) = (lines[0], lines[1]);
    let shot0_uuid: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_a],
            |row| row.get(0),
        )
        .unwrap();
    let shot_b0_uuid: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_b],
            |row| row.get(0),
        )
        .unwrap();

    // Older zero_datum_extras table without the optional start_shot_uuid column:
    // line_a has a placement datum at station 1 (which moves to station 0 once
    // shot 0 is deleted), and line_b has an unrelated GPS fix at station 1.
    sql(
        &path,
        &format!(
            "DELETE FROM shots WHERE section_id = {line_a} AND sequence_order = 0;
             INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                 VALUES ({line_a}, 1, 20.5, -87.25, 0.0);
             DROP TABLE IF EXISTS zero_datum_extras;
             CREATE TABLE zero_datum_extras (
                 position INTEGER PRIMARY KEY,
                 section_id INTEGER NOT NULL,
                 station_index INTEGER NOT NULL,
                 shot_uuid TEXT,
                 in_zero_datums INTEGER NOT NULL,
                 latitude REAL,
                 longitude REAL,
                 depth_reference REAL,
                 accuracy_m REAL
             );
             INSERT INTO zero_datum_extras
                 (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, accuracy_m)
             VALUES
                 (0, {line_a}, 1, '{shot0_uuid}', 1, NULL, NULL, NULL, 2.5),
                 (1, {line_b}, 1, '{shot_b0_uuid}', 0, 20.501, -87.251, 0.0, 3.5);"
        ),
    );

    let migrated = migrate_path(&path).unwrap();
    assert_eq!(migrated.project.datums.len(), 2);
    assert_eq!(migrated.project.datums[0].accuracy_m, Some(2.5));
    assert_eq!(migrated.project.datums[1].accuracy_m, Some(3.5));
    assert!((migrated.project.datums[1].gps.latitude - 20.501).abs() < 1e-9);
}

#[test]
fn gap_on_line_a_does_not_reanchor_stale_station_zero_fix_on_intact_line_b() {
    let dir = TempDir::new().unwrap();
    let path = named_line(&dir, &[&[10., 15.], &[12.]]);
    let lines: Vec<u32> = query(&path, "SELECT id FROM sections ORDER BY id");
    let (line_a, line_b) = (lines[0], lines[1]);
    let shot_a0_uuid: String = Connection::open(&path)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_a],
            |row| row.get(0),
        )
        .unwrap();

    // Line A loses shot 0 so its station 1 moves to station 0 and must be
    // reanchored. Intact Line B has no gap, and carries a stale station-0 GPS
    // fix with a non-null shot_uuid that must remain rejected.
    sql(
        &path,
        &format!(
            "DELETE FROM shots WHERE section_id = {line_a} AND sequence_order = 0;
             INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                 VALUES ({line_a}, 1, 20.5, -87.25, 0.0);
             INSERT INTO zero_datum_extras
                 (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, accuracy_m, start_shot_uuid, entrance)
             VALUES
                 (0, {line_a}, 1, '{shot_a0_uuid}', 1, NULL, NULL, NULL, 2.5, NULL, 0),
                 (1, {line_b}, 0, 'stale-shot-uuid', 0, 21.0, -88.0, 0.0, 4.0, NULL, 0);"
        ),
    );

    let migrated = migrate_path(&path).unwrap();
    assert_eq!(
        migrated.project.datums.len(),
        1,
        "only the moved datum on line A should survive; stale fix on intact line B must stay rejected"
    );
    assert!((migrated.project.datums[0].gps.latitude - 20.5).abs() < 1e-9);
}

#[test]
fn gap_on_broken_line_preserves_stale_mirror_rejection_on_intact_line() {
    let dir = TempDir::new().unwrap();
    let path_without_gap = named_line(&dir, &[&[10., 15.], &[12., 8.]]);
    let lines: Vec<u32> = query(&path_without_gap, "SELECT id FROM sections ORDER BY id");
    let (line_a, line_b) = (lines[0], lines[1]);
    let shot_b0_uuid: String = Connection::open(&path_without_gap)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_b],
            |row| row.get(0),
        )
        .unwrap();
    let shot_b1_uuid: String = Connection::open(&path_without_gap)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 1",
            [line_b],
            |row| row.get(0),
        )
        .unwrap();

    // Intact line B has a real zero_datums row at station 0, PLUS a stale
    // placement mirror at station 2 (matching shot_b1_uuid, no zero_datums row)
    // and a valid GPS fix at station 1. Because of the stale mirror,
    // datum_extras must be rejected as a whole, leaving only the base datum.
    sql(
        &path_without_gap,
        &format!(
            "INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                 VALUES ({line_b}, 0, 20.5, -87.25, 0.0);
             INSERT INTO zero_datum_extras
                 (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, accuracy_m, start_shot_uuid, entrance)
             VALUES
                 (0, {line_b}, 0, NULL, 1, NULL, NULL, NULL, 1.5, NULL, 0),
                 (1, {line_b}, 2, '{shot_b1_uuid}', 1, NULL, NULL, NULL, 2.0, NULL, 0),
                 (2, {line_b}, 1, '{shot_b0_uuid}', 0, 20.6, -87.3, 0.0, 3.0, NULL, 0);"
        ),
    );
    let path_with_gap = dir.path().join("with-gap.stalx");
    std::fs::copy(&path_without_gap, &path_with_gap).unwrap();
    // Create a shot gap on separate line A only.
    sql(
        &path_with_gap,
        &format!("DELETE FROM shots WHERE section_id = {line_a} AND sequence_order = 0;"),
    );

    let without_gap = migrate_path(&path_without_gap).unwrap();
    let with_gap = migrate_path(&path_with_gap).unwrap();
    assert_eq!(without_gap.project.datums.len(), 1);
    assert_eq!(
        with_gap.project.datums.len(),
        1,
        "gap repair on line A must not delete the stale mirror on intact line B"
    );
    assert!((with_gap.project.datums[0].gps.latitude - 20.5).abs() < 1e-9);
}

#[test]
fn malformed_in_zero_datums_row_is_tolerated_with_and_without_shot_gap() {
    let dir = TempDir::new().unwrap();
    let path_without_gap = named_line(&dir, &[&[10., 15.], &[12.]]);
    let lines: Vec<u32> = query(&path_without_gap, "SELECT id FROM sections ORDER BY id");
    let (line_a, line_b) = (lines[0], lines[1]);
    let shot_b0_uuid: String = Connection::open(&path_without_gap)
        .unwrap()
        .query_row(
            "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
            [line_b],
            |row| row.get(0),
        )
        .unwrap();

    sql(
        &path_without_gap,
        &format!(
            "INSERT INTO zero_datums (section_id, station_index, latitude, longitude, depth_reference)
                 VALUES ({line_b}, 0, 20.5, -87.25, 0.0);
             INSERT INTO zero_datum_extras
                 (position, section_id, station_index, shot_uuid, in_zero_datums, latitude, longitude, depth_reference, accuracy_m, start_shot_uuid, entrance)
             VALUES
                 (0, {line_b}, 0, NULL, 1, NULL, NULL, NULL, 2.0, NULL, 0),
                 (1, {line_b}, 1, '{shot_b0_uuid}', 'not-an-int', 20.6, -87.3, 0.0, 3.0, NULL, 0);"
        ),
    );
    let path_with_gap = dir.path().join("malformed-with-gap.stalx");
    std::fs::copy(&path_without_gap, &path_with_gap).unwrap();
    sql(
        &path_with_gap,
        &format!("DELETE FROM shots WHERE section_id = {line_a} AND sequence_order = 0;"),
    );

    let without_gap = migrate_path(&path_without_gap).unwrap();
    let with_gap = migrate_path(&path_with_gap).unwrap();
    assert_eq!(without_gap.project.datums.len(), 1);
    assert_eq!(with_gap.project.datums.len(), 1);
    assert_eq!(
        with_gap.project.datums[0].accuracy_m,
        without_gap.project.datums[0].accuracy_m
    );
}

#[test]
fn rebuild_enforces_page_cap_when_gap_splitting_duplicates_large_section_name() {
    let dir = TempDir::new().unwrap();
    let damaged = named_line(&dir, &[&[10.0; 25]]);
    let big_name = "L".repeat(20_000);
    Connection::open(&damaged)
        .unwrap()
        .execute("UPDATE sections SET name = ?1", [&big_name])
        .unwrap();
    // Delete every odd shot so gap-splitting clones the 20 KB section row 12+ times
    // (~240+ KB), blowing past a tight 128 KiB rebuild page cap.
    sql(&damaged, "DELETE FROM shots WHERE sequence_order % 2 = 1;");

    let rebuilt = dir.path().join("rebuilt-capped.stalx");
    let max_bytes = 128 * 1024;
    let err = super::legacy_rebuild::rebuild(
        &damaged,
        &rebuilt,
        true,
        max_bytes,
        std::time::Duration::from_secs(10),
    )
    .expect_err("tight max_bytes must bound gap-split section amplification");
    assert!(
        matches!(err, super::legacy_rebuild::RebuildError::Failed(_)),
        "{err:?}"
    );
    if let Ok(meta) = std::fs::metadata(&rebuilt) {
        assert!(
            meta.len() <= max_bytes,
            "rebuilt file grew to {} bytes past {max_bytes}",
            meta.len()
        );
    }
}
