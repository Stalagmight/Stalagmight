//! `legacy_settle::settle` on the two shapes SQLite leaves unfinished (a hot
//! rollback journal, a WAL with committed frames), on a clean file, and on the
//! state a settle that replaced its original passes through: the settled file
//! with the OLD sidecar still beside it.
//!
//! Plain SQLite databases built here; no fixture is read.

use std::path::{Path, PathBuf};

use rusqlite::{Connection, OpenFlags};

use super::legacy_settle::{settle, settle_with_deadline, sidecar_of};

/// Rows with values large enough that a transaction touching them spans many
/// pages.
fn committed_db(path: &Path) {
    let conn = Connection::open(path).expect("create");
    conn.execute_batch(
        "PRAGMA journal_mode = DELETE;
         CREATE TABLE t(id INTEGER PRIMARY KEY, label TEXT, pad BLOB);",
    )
    .expect("schema");
    for id in 0..40 {
        conn.execute(
            "INSERT INTO t(id, label, pad) VALUES (?1, 'committed', zeroblob(3000))",
            [id],
        )
        .expect("insert");
    }
}

/// The labels the file at `path` holds, read on a private copy of the file
/// alone (no sidecar), so the read cannot itself finish anything.
fn labels_of_the_file_alone(path: &Path) -> Vec<String> {
    let scratch = tempfile::tempdir().expect("temp");
    let copy = scratch.path().join("alone.db");
    std::fs::copy(path, &copy).expect("copy");
    let conn = Connection::open_with_flags(&copy, OpenFlags::SQLITE_OPEN_READ_ONLY).expect("open");
    let mut stmt = conn
        .prepare("SELECT DISTINCT label FROM t ORDER BY label")
        .expect("prepare");
    stmt.query_map([], |row| row.get(0))
        .expect("query")
        .collect::<Result<_, _>>()
        .expect("rows")
}

/// The file and the hot journal a kill leaves mid-transaction: a one-page
/// cache makes the transaction spill its pages into the file.
fn hot_pair(dir: &Path) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let live = dir.join("live.db");
    committed_db(&live);
    let committed = std::fs::read(&live).expect("read");
    let conn = Connection::open(&live).expect("open");
    conn.execute_batch(
        "PRAGMA cache_size = 1;
         BEGIN IMMEDIATE;
         UPDATE t SET label = 'interrupted', pad = zeroblob(3100);",
    )
    .expect("spill");
    let main = std::fs::read(&live).expect("read main");
    let journal = std::fs::read(sidecar_of(&live, "-journal")).expect("read journal");
    conn.execute_batch("ROLLBACK;").expect("rollback");
    assert_ne!(main, committed, "the transaction reached the file");
    (committed, main, journal)
}

/// The file, its WAL and WAL index as a kill leaves them after a committed
/// transaction that was never checkpointed.
fn wal_trio(dir: &Path) -> (Vec<u8>, Vec<u8>, Vec<u8>) {
    let live = dir.join("wal.db");
    committed_db(&live);
    let conn = Connection::open(&live).expect("open");
    let mode: String = conn
        .query_row("PRAGMA journal_mode = WAL", [], |row| row.get(0))
        .expect("wal");
    assert_eq!(mode, "wal");
    conn.execute_batch(
        "PRAGMA wal_autocheckpoint = 0;
         UPDATE t SET label = 'in-the-wal' WHERE id % 2 = 0;",
    )
    .expect("commit into the wal");
    let main = std::fs::read(&live).expect("read main");
    let wal = std::fs::read(sidecar_of(&live, "-wal")).expect("read wal");
    let shm = std::fs::read(sidecar_of(&live, "-shm")).expect("read shm");
    drop(conn);
    (main, wal, shm)
}

fn place(dir: &Path, name: &str, main: &[u8], sidecars: &[(&str, &[u8])]) -> PathBuf {
    let path = dir.join(name);
    std::fs::write(&path, main).expect("write main");
    for (suffix, bytes) in sidecars {
        std::fs::write(sidecar_of(&path, suffix), bytes).expect("write sidecar");
    }
    path
}

fn no_sidecars(path: &Path) {
    for suffix in ["-journal", "-wal", "-shm"] {
        assert!(
            !sidecar_of(path, suffix).exists(),
            "{suffix} is left beside the settled copy"
        );
    }
}

#[test]
fn a_hot_journal_is_rolled_back_into_the_file() {
    let dir = tempfile::tempdir().expect("temp");
    let (committed, main, journal) = hot_pair(dir.path());
    let copy = place(dir.path(), "copy.db", &main, &[("-journal", &journal)]);
    assert!(
        labels_of_the_file_alone(&copy).contains(&"interrupted".to_owned()),
        "precondition: the file alone holds the half-written transaction"
    );

    settle(&copy).expect("settles");

    no_sidecars(&copy);
    assert_eq!(labels_of_the_file_alone(&copy), ["committed"]);
    assert_eq!(
        std::fs::read(&copy).expect("read"),
        committed,
        "the rollback restores the committed bytes exactly"
    );
}

/// The state an upgrade passes through after its settled copy replaced the
/// original: the settled file with the original's hot journal still beside
/// it. SQLite replays that journal again (a rollback is idempotent), so the
/// pair still opens as the committed survey and the file does not change.
#[test]
fn the_settled_file_beside_its_old_hot_journal_is_still_the_committed_one() {
    let dir = tempfile::tempdir().expect("temp");
    let (committed, main, journal) = hot_pair(dir.path());
    let first = place(dir.path(), "first.db", &main, &[("-journal", &journal)]);
    settle(&first).expect("settles");
    let settled = std::fs::read(&first).expect("read");
    let again = place(dir.path(), "again.db", &settled, &[("-journal", &journal)]);

    settle(&again).expect("settles again");

    no_sidecars(&again);
    assert_eq!(std::fs::read(&again).expect("read"), committed);
}

#[test]
fn a_wal_is_checkpointed_into_the_file() {
    let dir = tempfile::tempdir().expect("temp");
    let (main, wal, shm) = wal_trio(dir.path());
    let copy = place(
        dir.path(),
        "copy.db",
        &main,
        &[("-wal", &wal), ("-shm", &shm)],
    );
    assert_eq!(
        labels_of_the_file_alone(&copy),
        ["committed"],
        "precondition: the file alone misses the commit in the WAL"
    );

    settle(&copy).expect("settles");

    no_sidecars(&copy);
    assert_eq!(labels_of_the_file_alone(&copy), ["committed", "in-the-wal"]);
}

/// The WAL counterpart of the replay above: the checkpointed file with the
/// original's WAL (and a stale index) still beside it reads the same.
#[test]
fn the_settled_file_beside_its_old_wal_is_still_the_committed_one() {
    let dir = tempfile::tempdir().expect("temp");
    let (main, wal, shm) = wal_trio(dir.path());
    let first = place(
        dir.path(),
        "first.db",
        &main,
        &[("-wal", &wal), ("-shm", &shm)],
    );
    settle(&first).expect("settles");
    let settled = std::fs::read(&first).expect("read");
    let again = place(
        dir.path(),
        "again.db",
        &settled,
        &[("-wal", &wal), ("-shm", &shm)],
    );

    settle(&again).expect("settles again");

    no_sidecars(&again);
    assert_eq!(
        labels_of_the_file_alone(&again),
        ["committed", "in-the-wal"]
    );
}

#[test]
fn a_clean_file_is_left_as_it_was() {
    let dir = tempfile::tempdir().expect("temp");
    let path = dir.path().join("clean.db");
    committed_db(&path);
    let before = std::fs::read(&path).expect("read");

    settle(&path).expect("settles");

    no_sidecars(&path);
    assert_eq!(std::fs::read(&path).expect("read"), before);
}

#[test]
fn a_file_that_is_not_a_database_is_refused() {
    let dir = tempfile::tempdir().expect("temp");
    let path = place(dir.path(), "text.db", b"{\"format\":\"stalx\"}\n", &[]);
    assert!(settle(&path).is_err());
}

#[test]
fn settling_refuses_schema_code_and_preserves_the_typed_reason() {
    let dir = tempfile::tempdir().expect("temp");
    let path = dir.path().join("altered.db");
    committed_db(&path);
    Connection::open(&path)
        .expect("open")
        .execute_batch("CREATE VIEW unexpected AS SELECT label FROM t")
        .expect("view");
    let before = std::fs::read(&path).expect("before");
    let error = settle(&path).expect_err("view must be refused");
    let refused = error
        .downcast_ref::<super::RefusedSchemaObject>()
        .expect("typed refusal");
    assert_eq!(refused.name, "unexpected");
    assert_eq!(std::fs::read(&path).expect("after"), before);
}

#[test]
fn settling_checks_the_deadline_even_for_short_statements() {
    let dir = tempfile::tempdir().expect("temp");
    let path = dir.path().join("short.db");
    committed_db(&path);
    assert!(settle_with_deadline(
        &path,
        std::time::Duration::ZERO,
        super::stalx_v2::MAX_PROJECT_FILE_BYTES
    )
    .is_err());
    settle(&path).expect("the same file settles within the normal budget");
}

#[test]
fn a_super_journal_pointer_is_refused_before_rollback() {
    let dir = tempfile::tempdir().expect("temp");
    let (_, main, mut hot) = hot_pair(dir.path());
    let magic: [u8; 8] = hot[..8].try_into().expect("magic");
    let name = b"copy.db-mj000000900";
    let checksum: u32 = name.iter().copied().map(u32::from).sum();
    hot.extend_from_slice(name);
    hot.extend(u32::try_from(name.len()).expect("length").to_be_bytes());
    hot.extend(checksum.to_be_bytes());
    hot.extend(magic);
    let copy = place(dir.path(), "copy.db", &main, &[("-journal", &hot)]);
    // A budget the journal fits in, so the pointer is what refuses it.
    let budget = main.len().max(hot.len()) as u64;
    let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), budget)
        .expect_err("super-journal pointer");
    assert!(error.to_string().contains("super-journal"), "{error}");
    assert_eq!(std::fs::read(&copy).expect("unchanged"), main);
    assert_eq!(
        std::fs::read(sidecar_of(&copy, "-journal")).expect("journal"),
        hot
    );
}

#[cfg(unix)]
#[test]
fn a_short_super_journal_is_refused_without_touching_its_target() {
    // Keep the absolute name within eleven bytes without changing the process directory.
    let dir = tempfile::Builder::new()
        .prefix("")
        .rand_bytes(4)
        .tempdir_in("/tmp")
        .expect("short temp path");
    let target = dir.path().join("t");
    std::fs::write(&target, b"keep").expect("target");
    let modified = target
        .metadata()
        .expect("metadata")
        .modified()
        .expect("time");
    let name = target.as_os_str().as_encoded_bytes();
    let checksum: u32 = name.iter().copied().map(u32::from).sum();
    let mut journal = name.to_vec();
    journal.extend(u32::try_from(name.len()).expect("length").to_be_bytes());
    journal.extend(checksum.to_be_bytes());
    journal.extend(b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7");
    assert!((17..=27).contains(&journal.len()));
    let copy = dir.path().join("copy.db");
    committed_db(&copy);
    std::fs::write(sidecar_of(&copy, "-journal"), &journal).expect("journal");
    let error = settle_with_deadline(
        &copy,
        std::time::Duration::from_secs(30),
        super::stalx_v2::MAX_PROJECT_FILE_BYTES,
    )
    .expect_err("short super-journal pointer");
    assert!(error.to_string().contains("super-journal"), "{error}");
    assert_eq!(std::fs::read(&target).expect("unchanged"), b"keep");
    assert_eq!(
        target
            .metadata()
            .expect("metadata")
            .modified()
            .expect("time"),
        modified
    );
    assert_eq!(
        std::fs::read(sidecar_of(&copy, "-journal")).expect("journal"),
        journal
    );
}

#[test]
fn rollback_refuses_oversized_database_and_page_numbers_before_writing() {
    let dir = tempfile::tempdir().expect("temp");
    let (_, main, journal) = hot_pair(dir.path());
    let word = |at| u32::from_be_bytes(journal[at..at + 4].try_into().expect("word"));
    let sector = word(20) as usize;
    let page_size = word(24) as usize;
    let cap = main.len() as u64;
    let past_end = u32::try_from(main.len() / page_size + 1)
        .expect("page")
        .to_be_bytes();
    for (count, field) in [(1_u32, 16), (1, sector), (u32::MAX, sector)] {
        let mut hot = journal[..sector + page_size + 8].to_vec();
        hot[8..12].copy_from_slice(&count.to_be_bytes());
        hot[field..field + 4].copy_from_slice(&past_end);
        let copy = place(dir.path(), "bounded.db", &main, &[("-journal", &hot)]);
        let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), cap)
            .expect_err("rollback exceeds the limit");
        assert!(error.to_string().contains("too large"), "{error}");
        assert_eq!(std::fs::read(&copy).expect("read"), main);
        assert_eq!(
            std::fs::read(sidecar_of(&copy, "-journal")).expect("journal"),
            hot
        );
    }
}

#[test]
fn rollback_checks_later_sectors_and_uses_the_database_page_size_for_old_journals() {
    let dir = tempfile::tempdir().expect("temp");
    let (_, main, journal) = hot_pair(dir.path());
    let sector = u32::from_be_bytes(journal[20..24].try_into().expect("sector")) as usize;
    let page = u32::from_be_bytes(journal[24..28].try_into().expect("page")) as usize;
    let mut segment = journal[..sector + page + 8].to_vec();
    segment[8..12].copy_from_slice(&1_u32.to_be_bytes());
    segment[24..28].fill(0);
    let mut hot = segment.clone();
    hot.resize(hot.len().next_multiple_of(sector), 0);
    segment[sector..sector + 4].copy_from_slice(&u32::MAX.to_be_bytes());
    hot.extend(segment);
    let copy = place(dir.path(), "later.db", &main, &[("-journal", &hot)]);
    let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), main.len() as u64)
        .expect_err("later page outside the budget");
    assert!(error.to_string().contains("page number"), "{error}");
    assert_eq!(std::fs::read(&copy).expect("unchanged"), main);
}

#[test]
fn an_inactive_or_truncated_journal_does_not_prevent_settlement() {
    let dir = tempfile::tempdir().expect("temp");
    let (main, _, journal) = hot_pair(dir.path());
    for inactive in [vec![0; 4096], journal[..16].to_vec()] {
        let copy = place(dir.path(), "inactive.db", &main, &[("-journal", &inactive)]);
        settle(&copy).expect("no rollback");
        assert_eq!(std::fs::read(&copy).expect("unchanged"), main);
        no_sidecars(&copy);
    }
}

#[test]
fn settling_refuses_wal_growth_before_writing_past_the_cap() {
    let dir = tempfile::tempdir().expect("temp");
    let live = dir.path().join("live.db");
    committed_db(&live);
    let conn = Connection::open(&live).expect("open");
    conn.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA wal_autocheckpoint = 0;
         INSERT INTO t(label, pad) VALUES ('new', zeroblob(100000));",
    )
    .expect("commit into WAL");
    let main = std::fs::read(&live).expect("main");
    let wal = std::fs::read(sidecar_of(&live, "-wal")).expect("wal");
    let copy = place(dir.path(), "bounded.db", &main, &[("-wal", &wal)]);
    let cap = main.len() as u64;
    let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), cap)
        .expect_err("the committed database would exceed the limit");
    assert!(error.to_string().contains("too large"), "{error}");
    assert_eq!(std::fs::metadata(&copy).expect("metadata").len(), cap);
    settle(&copy).expect("larger budget");
    assert!(std::fs::metadata(&copy).expect("metadata").len() > cap);
}

#[test]
fn rollback_refuses_sector_256_hiding_high_pgno_at_offset_512() {
    let dir = tempfile::tempdir().expect("temp");
    let (_, main, _) = hot_pair(dir.path());
    let page_size = 4096_usize;
    let mut hot = vec![0u8; 512 + 4 + page_size + 4];
    hot[0..8].copy_from_slice(b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7");
    hot[8..12].copy_from_slice(&1_u32.to_be_bytes());
    hot[16..20].copy_from_slice(&1_u32.to_be_bytes());
    hot[20..24].copy_from_slice(&256_u32.to_be_bytes());
    hot[24..28].copy_from_slice(&(page_size as u32).to_be_bytes());
    hot[512..516].copy_from_slice(&1_000_000_u32.to_be_bytes());

    let copy = place(dir.path(), "sector256.db", &main, &[("-journal", &hot)]);
    let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), main.len() as u64)
        .expect_err("sub-512 sector must be refused");
    assert!(error.to_string().contains("geometry"), "{error}");
    assert_eq!(std::fs::read(&copy).expect("unchanged"), main);
}

#[test]
fn settling_refuses_wal_frame_with_high_pgno_even_with_small_db_size() {
    let dir = tempfile::tempdir().expect("temp");
    let live = dir.path().join("live.db");
    committed_db(&live);
    let main = std::fs::read(&live).expect("main");
    let page_size = 4096_u32;
    let mut wal = vec![0u8; 32 + 24 + page_size as usize];
    wal[0..4].copy_from_slice(&0x377f_0682_u32.to_be_bytes());
    wal[4..8].copy_from_slice(&3_007_000_u32.to_be_bytes());
    wal[8..12].copy_from_slice(&page_size.to_be_bytes());
    wal[16..24].copy_from_slice(&[9, 8, 7, 6, 5, 4, 3, 2]);
    // High frame pgno paired with a small commit db_size.
    wal[32..36].copy_from_slice(&1_000_000_u32.to_be_bytes());
    wal[36..40].copy_from_slice(&2_u32.to_be_bytes());
    wal[40..48].copy_from_slice(&[9, 8, 7, 6, 5, 4, 3, 2]);

    let copy = place(dir.path(), "wal_pgno.db", &main, &[("-wal", &wal)]);
    let error = settle_with_deadline(&copy, std::time::Duration::from_secs(30), 1024 * 1024)
        .expect_err("WAL frame pgno past cap must be refused");
    assert!(error.to_string().contains("WAL page number"), "{error}");
    assert_eq!(std::fs::read(&copy).expect("unchanged"), main);
}
