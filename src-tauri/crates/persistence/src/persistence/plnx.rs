//! `.plnx` sibling store (#244): named dive-plan snapshots in a standalone SQLite
//! file next to the `.stalx`. Deliberately independent of the `.stalx` [`Database`]
//! (different schema, different lifecycle) - it reuses only the rusqlite plumbing.
//!
//! Atomicity/durability come from SQLite's in-place ACID transactions (rollback
//! journal + `synchronous=FULL`), which is the right model for an incrementally
//! maintained store: a single insert/update/delete either commits whole or rolls
//! back, and a power loss leaves the old-or-new committed file, never a torn one.
//! (The `.stalx` uses tmp->rename because it rewrites the whole file from the
//! in-memory project; a maintained row store does not.)
//!
//! The snapshot payload stays an opaque JSON string here; serde/model types live in
//! the state layer that owns the domain (`core::state::dive_plan`).
//!
//! A `.plnx` is exchanged between people like a `.stalx`, so its schema is input:
//! every open here refuses one that could run SQL the file chose
//! ([`check_untrusted_schema`]) before it reads a table.

use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags, OptionalExtension as _};
use std::path::{Path, PathBuf};
use std::sync::{Condvar, Mutex};
use std::time::Duration;

use super::sqlite::{check_untrusted_schema, file_name_of, probe, RefusedSchemaObject};
use crate::models::{NewerSchema, DIVE_PLAN_SCHEMA_VERSION};

/// `.plnx` file/table schema version (distinct from the payload schema version).
const PLNX_SCHEMA_VERSION: i32 = 1;

/// The newest plan payload this build reads (`dive_plans.schema_version`). It
/// fills fields it does not know with defaults, so a newer plan must be refused:
/// it would load as a different dive and be saved back without the rest.
const PLAN_SCHEMA_VERSION: i32 = DIVE_PLAN_SCHEMA_VERSION as i32;

/// Two overlapping commands each open their own connection; wait briefly for the
/// lock instead of surfacing an immediate `SQLITE_BUSY` as a failed command.
const BUSY_TIMEOUT: Duration = Duration::from_secs(5);

/// A dive plan's metadata row (no payload) for cheap listing.
pub struct PlnxMeta {
    pub id: i64,
    pub name: String,
    pub created_at: String,
    pub updated_at: String,
}

/// A full dive plan row: metadata plus the opaque snapshot JSON.
pub struct PlnxRow {
    pub meta: PlnxMeta,
    pub snapshot_json: String,
}

// Closing a raw header descriptor releases every POSIX lock this process
// holds on the inode. Serialize from the first probe through SQLite close,
// including other names for the same file. Unrelated plans remain independent.
static ACTIVE: Mutex<Vec<ActivePlan>> = Mutex::new(Vec::new());
static AVAILABLE: Condvar = Condvar::new();

struct ActivePlan {
    path: PathBuf,
    #[cfg(unix)]
    inode: Option<(u64, u64)>,
}

impl ActivePlan {
    fn new(path: &Path) -> Self {
        Self {
            path: path.to_owned(),
            #[cfg(unix)]
            inode: path.metadata().ok().map(|meta| {
                use std::os::unix::fs::MetadataExt as _;
                (meta.dev(), meta.ino())
            }),
        }
    }

    fn conflicts(&self, other: &Self) -> bool {
        if self.path == other.path {
            return true;
        }
        // Keep the original inode protected even if another program moves it.
        #[cfg(unix)]
        if let (Some(a), Some(b)) = (self.inode, other.inode) {
            return a == b;
        }
        super::sqlite::same_file_on_disk(&self.path, &other.path)
    }
}

struct PlanFileGuard(PathBuf);

impl PlanFileGuard {
    fn acquire(path: &Path) -> Self {
        let mut active = ACTIVE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        loop {
            let plan = ActivePlan::new(path);
            if !active.iter().any(|other| other.conflicts(&plan)) {
                active.push(plan);
                return Self(path.to_owned());
            }
            active = AVAILABLE
                .wait(active)
                .unwrap_or_else(std::sync::PoisonError::into_inner);
        }
    }

    #[cfg(unix)]
    fn record_creation(&self) {
        let mut active = ACTIVE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(plan) = active.iter_mut().find(|plan| plan.path == self.0) {
            *plan = ActivePlan::new(&self.0);
        }
    }
}

impl Drop for PlanFileGuard {
    fn drop(&mut self) {
        let mut active = ACTIVE
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        active.retain(|plan| plan.path != self.0);
        AVAILABLE.notify_all();
    }
}

pub struct PlnxStore {
    // Drop order matters. Close SQLite before removing the copy or releasing the guard.
    conn: Connection,
    _copy: Option<probe::PrivateCopy>,
    _guard: Option<PlanFileGuard>,
}

impl PlnxStore {
    /// Open or create the `.plnx` at `path`, ensuring the schema. Identity metadata
    /// (which project this file belongs to) is stamped separately via
    /// [`ensure_identity`](Self::ensure_identity).
    pub fn open(path: &Path) -> Result<Self> {
        let resolved;
        let path = if path.is_symlink() {
            resolved = path.canonicalize()?;
            resolved.as_path()
        } else {
            path
        };
        let (path, flags) = probe::writable_path(path)?;
        let guard = PlanFileGuard::acquire(&path);
        check_writable_header(&path)?;
        vet_sidecars(&path)?;
        let conn = connect_vetted(&path, flags)?;
        #[cfg(unix)]
        if flags.contains(OpenFlags::SQLITE_OPEN_CREATE) {
            guard.record_creation();
        }
        check_file_not_newer(&conn)?;
        // Crash-safe in-place writes; ignore pragma failures (defaults are already safe).
        let _ = conn.pragma_update(None, "journal_mode", "DELETE");
        let _ = conn.pragma_update(None, "synchronous", "FULL");
        let store = Self {
            conn,
            _copy: None,
            _guard: Some(guard),
        };
        store.init_schema()?;
        store.set_user_version(PLNX_SCHEMA_VERSION)?;
        Ok(store)
    }

    /// Open the existing `.plnx` at `path` to read plans, writing nothing: no
    /// table is created and no version stamped, so it works on read-only media
    /// and never syncs the disk. A file without the tables reads as empty.
    pub fn open_readonly(path: &Path) -> Result<Self> {
        let store = open_for_reading(path)?;
        check_file_not_newer(&store.conn)?;
        Ok(store)
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self> {
        let conn =
            Connection::open_in_memory().context("Failed to create in-memory dive-plan db")?;
        let store = Self {
            conn,
            _copy: None,
            _guard: None,
        };
        store.init_schema()?;
        store.set_user_version(PLNX_SCHEMA_VERSION)?;
        Ok(store)
    }

    fn init_schema(&self) -> Result<()> {
        self.conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS dive_plans (
                 id             INTEGER PRIMARY KEY AUTOINCREMENT,
                 name           TEXT    NOT NULL,
                 created_at     TEXT    NOT NULL,
                 updated_at     TEXT    NOT NULL,
                 schema_version INTEGER NOT NULL,
                 snapshot_json  TEXT    NOT NULL
             );
             CREATE TABLE IF NOT EXISTS plnx_meta (
                 id                 INTEGER PRIMARY KEY CHECK (id = 1),
                 project_created_at TEXT,
                 project_name       TEXT,
                 app_schema_version INTEGER
             );",
        )?;
        Ok(())
    }

    fn set_user_version(&self, v: i32) -> Result<()> {
        self.conn.pragma_update(None, "user_version", v)?;
        Ok(())
    }

    /// The project identity (`created_at`) this file was stamped with, if any.
    pub fn stored_project_created_at(&self) -> Result<Option<String>> {
        match self.conn.query_row(
            "SELECT project_created_at FROM plnx_meta WHERE id = 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        ) {
            Ok(v) => Ok(v),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// The project identity stamped into the file at `path`, read without creating
    /// the file, a table or a version stamp: ownership must be resolved BEFORE
    /// anything may change a `Foreign` file. Reads a newer Stalagmight's file too;
    /// the open that follows refuses it.
    ///
    /// `Ok(None)` when there is no file, no `plnx_meta` table yet, or no row in it
    /// (a `Fresh` file). Only "no such table" is swallowed; any other error
    /// (corruption, I/O, permissions, a refused schema) propagates.
    pub fn probe_stored_project_created_at(path: &Path) -> Result<Option<String>> {
        if !path.exists() {
            return Ok(None);
        }
        let store = open_for_reading(path)?;
        match store.conn.query_row(
            "SELECT project_created_at FROM plnx_meta WHERE id = 1",
            [],
            |row| row.get::<_, Option<String>>(0),
        ) {
            Ok(v) => Ok(v),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            // No `plnx_meta` table yet (schema was never initialized on this file) - not
            // owned by anyone. "No such table" has the bare SQLITE_ERROR code, so match on
            // the message. rusqlite reports it as SqliteFailure, or as SqlInputError when
            // SQLite also gives a byte offset into the SQL; accept both (guard test below,
            // rusqlite 0.41 / SQLite 3.54). Any other failure (corruption, I/O) propagates.
            Err(
                rusqlite::Error::SqliteFailure(_, Some(ref msg))
                | rusqlite::Error::SqlInputError { ref msg, .. },
            ) if msg.contains("no such table") => Ok(None),
            Err(e) => Err(e.into()),
        }
    }

    /// Stamp the file's project identity if it is not stamped yet (a no-op once set,
    /// so re-saving never rewrites it).
    pub fn ensure_identity(&self, project_created_at: &str, project_name: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO plnx_meta (id, project_created_at, project_name, app_schema_version)
             VALUES (1, ?1, ?2, ?3)
             ON CONFLICT(id) DO NOTHING",
            rusqlite::params![project_created_at, project_name, PLNX_SCHEMA_VERSION],
        )?;
        Ok(())
    }

    /// All plans, newest activity first.
    pub fn list(&self) -> Result<Vec<PlnxMeta>> {
        if !self.has_plans_table()? {
            return Ok(Vec::new());
        }
        let mut stmt = self.conn.prepare(
            "SELECT id, name, created_at, updated_at
               FROM dive_plans ORDER BY updated_at DESC, id DESC",
        )?;
        let rows = stmt
            .query_map([], |r| {
                Ok(PlnxMeta {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    created_at: r.get(2)?,
                    updated_at: r.get(3)?,
                })
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(rows)
    }

    /// Whether the file has a `dive_plans` table: a read-only open does not
    /// create it in a file that never held a plan.
    fn has_plans_table(&self) -> Result<bool> {
        Ok(self.conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'dive_plans' COLLATE NOCASE)",
            [],
            |row| row.get(0),
        )?)
    }

    /// Refuse plan `id` if a newer Stalagmight saved it. An unknown id passes.
    fn check_plan_not_newer(&self, id: i64) -> Result<()> {
        let found: Option<i32> = self
            .conn
            .query_row(
                "SELECT schema_version FROM dive_plans WHERE id = ?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        match found {
            Some(found) if found > PLAN_SCHEMA_VERSION => Err(anyhow::Error::new(NewerSchema {
                file: file_name_of(&self.conn),
                found,
                supported: PLAN_SCHEMA_VERSION,
            })),
            _ => Ok(()),
        }
    }

    /// One plan's full row (with snapshot), or `None` if `id` is unknown. A plan
    /// a newer Stalagmight saved is refused ([`PLAN_SCHEMA_VERSION`]).
    pub fn get(&self, id: i64) -> Result<Option<PlnxRow>> {
        if !self.has_plans_table()? {
            return Ok(None);
        }
        let mut stmt = self.conn.prepare(
            "SELECT id, name, created_at, updated_at, schema_version, snapshot_json
               FROM dive_plans WHERE id = ?1",
        )?;
        let mut rows = stmt.query([id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        let found: i32 = row.get(4)?;
        if found > PLAN_SCHEMA_VERSION {
            return Err(NewerSchema {
                file: file_name_of(&self.conn),
                found,
                supported: PLAN_SCHEMA_VERSION,
            }
            .into());
        }
        Ok(Some(PlnxRow {
            meta: PlnxMeta {
                id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            },
            snapshot_json: row.get(5)?,
        }))
    }

    /// Insert a new plan; `now` seeds both created_at and updated_at.
    pub fn insert(
        &self,
        name: &str,
        now: &str,
        schema_version: i32,
        snapshot_json: &str,
    ) -> Result<PlnxMeta> {
        self.conn.execute(
            "INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
             VALUES (?1, ?2, ?2, ?3, ?4)",
            rusqlite::params![name, now, schema_version, snapshot_json],
        )?;
        let id = self.conn.last_insert_rowid();
        Ok(PlnxMeta {
            id,
            name: name.to_string(),
            created_at: now.to_string(),
            updated_at: now.to_string(),
        })
    }

    /// Update an existing plan's name + snapshot, bumping updated_at. Returns the
    /// refreshed metadata, or `None` if `id` is unknown. A plan a newer
    /// Stalagmight saved is refused and left as it is.
    pub fn update(
        &self,
        id: i64,
        name: &str,
        now: &str,
        schema_version: i32,
        snapshot_json: &str,
    ) -> Result<Option<PlnxMeta>> {
        let changed = self.conn.execute(
            "UPDATE dive_plans
                SET name = ?2, updated_at = ?3, schema_version = ?4, snapshot_json = ?5
              WHERE id = ?1 AND schema_version <= ?6",
            rusqlite::params![
                id,
                name,
                now,
                schema_version,
                snapshot_json,
                PLAN_SCHEMA_VERSION
            ],
        )?;
        if changed == 0 {
            // Unknown, or one the condition above kept from being overwritten.
            self.check_plan_not_newer(id)?;
            return Ok(None);
        }
        Ok(self.get(id)?.map(|row| row.meta))
    }

    /// Delete a plan; `true` if a row was removed.
    pub fn delete(&self, id: i64) -> Result<bool> {
        let removed = self
            .conn
            .execute("DELETE FROM dive_plans WHERE id = ?1", [id])?;
        Ok(removed > 0)
    }
}

/// The first SQLite read on a writable handle can consume a hot journal.
fn check_writable_header(path: &Path) -> Result<()> {
    use std::io::Read as _;
    if !probe::regular_file_exists(path)? {
        return Ok(());
    }
    let mut file = probe::open_regular(path, true)?;
    let mut bytes = [0; 64];
    if let Err(e) = file.read_exact(&mut bytes) {
        if e.kind() == std::io::ErrorKind::UnexpectedEof {
            return Ok(());
        }
        return Err(e.into());
    }
    if let Some(found) = super::sqlite::sqlite_stamp(&bytes).filter(|v| *v > PLNX_SCHEMA_VERSION) {
        return Err(NewerSchema {
            file: super::sqlite::display_file_name(path),
            found,
            supported: PLNX_SCHEMA_VERSION,
        }
        .into());
    }
    Ok(())
}

/// Refuse a `.plnx` whose file format is newer than this build's.
fn check_file_not_newer(conn: &Connection) -> Result<()> {
    let stored: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if stored > PLNX_SCHEMA_VERSION {
        return Err(anyhow::Error::new(NewerSchema {
            file: file_name_of(conn),
            found: stored,
            supported: PLNX_SCHEMA_VERSION,
        }));
    }
    Ok(())
}

fn vet_sidecars(path: &Path) -> Result<()> {
    probe::vet_before_open(path, probe::Limits::default(), check_compatible)
}

fn check_compatible(conn: &Connection) -> Result<()> {
    check_plan_schema(conn)?;
    check_file_not_newer(conn)
}

/// A connection for reading the existing `.plnx` at `path`, its schema vetted.
///
/// Read-only, with one exception: a save that was cut short leaves a journal
/// only a writable connection can roll back, and until it is, nothing can read
/// the file. That one reopens writable, so SQLite finishes the rollback any
/// later open would make, and writes nothing else.
fn open_for_reading(path: &Path) -> Result<PlnxStore> {
    let path = probe::existing_path(path)?;
    let guard = PlanFileGuard::acquire(&path);
    // Even reads can require a writable WAL index. Keep it on the vetted
    // copy so a checkpointed file also works on read-only media.
    let copy = match probe::inspect_files(&path)? {
        probe::DatabaseFiles::Wal => Some(probe::vet_copy(
            &path,
            probe::Limits::default(),
            check_compatible,
        )?),
        probe::DatabaseFiles::WithJournal => {
            probe::vet_copy(&path, probe::Limits::default(), check_compatible)?;
            None
        }
        probe::DatabaseFiles::Standalone => None,
        probe::DatabaseFiles::Missing => anyhow::bail!("missing dive-plan file"),
    };
    let source = copy.as_ref().map_or(&path, |copy| &copy.path);
    let conn = connect_for_reading(source)?;
    Ok(PlnxStore {
        conn,
        _copy: copy,
        _guard: Some(guard),
    })
}

fn connect_for_reading(source: &Path) -> Result<Connection> {
    match connect_vetted(source, OpenFlags::SQLITE_OPEN_READ_ONLY) {
        Err(error) if needs_a_rollback(&error) => {
            // A hot journal can arrive after the initial inspection.
            check_writable_header(source)?;
            vet_sidecars(source)?;
            connect_vetted(source, OpenFlags::SQLITE_OPEN_READ_WRITE)
        }
        result => result,
    }
}

fn connect_vetted(path: &Path, access: OpenFlags) -> Result<Connection> {
    let mut conn = Connection::open_with_flags(
        path,
        access | OpenFlags::SQLITE_OPEN_NO_MUTEX | OpenFlags::SQLITE_OPEN_NOFOLLOW,
    )
    .context("Failed to open dive-plan file")?;
    conn.busy_timeout(BUSY_TIMEOUT)?;
    probe::Limits::default().run_bounded(&mut conn, check_plan_schema)?;
    Ok(conn)
}

fn check_plan_schema(conn: &Connection) -> Result<()> {
    match check_untrusted_schema(conn) {
        Ok(()) => Ok(()),
        // An object this build does not know, in a newer file: the remedy is the
        // update, so say that instead.
        Err(error) if error.is::<RefusedSchemaObject>() => {
            check_file_not_newer(conn)?;
            Err(error)
        }
        Err(error) => Err(error),
    }
}

/// Whether a read-only open failed because the file has a journal to roll back.
fn needs_a_rollback(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<rusqlite::Error>()
        .and_then(rusqlite::Error::sqlite_error)
        .is_some_and(|e| e.extended_code == rusqlite::ffi::SQLITE_READONLY_ROLLBACK)
}

#[cfg(test)]
mod tests {
    #![expect(
        clippy::unwrap_used,
        clippy::panic,
        reason = "tests build from known-valid literals; a failed unwrap should fail the test"
    )]
    use super::*;

    #[test]
    fn plan_reads_stay_bounded_after_schema_checks() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plan.plnx");
        drop(PlnxStore::open(&path).unwrap());
        let conn = Connection::open(&path).unwrap();
        conn.execute(
            "INSERT INTO dive_plans VALUES (1, 'Large', '', '', 1, CAST(zeroblob(?1) AS TEXT))",
            [16 * 1024 * 1024 + 1],
        )
        .unwrap();
        drop(conn);
        for open in [PlnxStore::open_readonly, PlnxStore::open] {
            let store = open(&path).unwrap();
            let error = store
                .get(1)
                .err()
                .unwrap()
                .downcast::<rusqlite::Error>()
                .unwrap();
            assert_eq!(error.sqlite_error_code(), Some(rusqlite::ErrorCode::TooBig));
        }
    }

    #[test]
    fn insert_get_list_delete_round_trip() {
        let store = PlnxStore::in_memory().unwrap();
        assert!(store.list().unwrap().is_empty());

        let a = store
            .insert("Deep push", "2026-07-06T10:00:00Z", 1, r#"{"a":1}"#)
            .unwrap();
        let b = store
            .insert("Shallow", "2026-07-06T11:00:00Z", 1, r#"{"b":2}"#)
            .unwrap();
        assert_ne!(a.id, b.id);

        // Newest updated_at first.
        let list = store.list().unwrap();
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].id, b.id);
        assert_eq!(list[1].id, a.id);

        let got = store.get(a.id).unwrap().unwrap();
        assert_eq!(got.meta.name, "Deep push");
        assert_eq!(got.snapshot_json, r#"{"a":1}"#);

        assert!(store.delete(a.id).unwrap());
        assert!(!store.delete(a.id).unwrap()); // second delete is a no-op
        assert_eq!(store.list().unwrap().len(), 1);
        assert!(store.get(a.id).unwrap().is_none());
    }

    #[test]
    fn update_changes_snapshot_and_bumps_updated_at() {
        let store = PlnxStore::in_memory().unwrap();
        let m = store
            .insert("Plan", "2026-07-06T10:00:00Z", 1, r#"{"v":1}"#)
            .unwrap();

        let updated = store
            .update(m.id, "Plan v2", "2026-07-06T12:00:00Z", 1, r#"{"v":2}"#)
            .unwrap()
            .unwrap();
        assert_eq!(updated.name, "Plan v2");
        assert_eq!(updated.created_at, "2026-07-06T10:00:00Z"); // created_at is preserved
        assert_eq!(updated.updated_at, "2026-07-06T12:00:00Z"); // updated_at bumped
        assert_eq!(
            store.get(m.id).unwrap().unwrap().snapshot_json,
            r#"{"v":2}"#
        );
    }

    #[test]
    fn update_missing_id_returns_none() {
        let store = PlnxStore::in_memory().unwrap();
        assert!(store
            .update(999, "x", "2026-07-06T10:00:00Z", 1, "{}")
            .unwrap()
            .is_none());
    }

    #[test]
    fn identity_stamp_is_write_once() {
        let store = PlnxStore::in_memory().unwrap();
        assert!(store.stored_project_created_at().unwrap().is_none());

        store
            .ensure_identity("2026-01-01T00:00:00Z", "Cave A")
            .unwrap();
        assert_eq!(
            store.stored_project_created_at().unwrap().as_deref(),
            Some("2026-01-01T00:00:00Z")
        );

        // A second (different) stamp must NOT overwrite the first - the file keeps
        // its original owner so a re-save can never silently re-key it.
        store
            .ensure_identity("2099-12-31T00:00:00Z", "Cave B")
            .unwrap();
        assert_eq!(
            store.stored_project_created_at().unwrap().as_deref(),
            Some("2026-01-01T00:00:00Z")
        );
    }

    #[test]
    fn probe_stored_project_created_at_on_a_never_opened_file_is_none_and_does_not_init_schema() {
        let dir = std::env::temp_dir().join(format!("plnx_probe_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("probe.plnx");
        let _ = std::fs::remove_file(&path);

        // The file does not exist yet at all - Connection::open creates an empty sqlite
        // file with no tables and user_version 0.
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path).unwrap(),
            None
        );

        // The probe must NOT have run init_schema/set_user_version: reopening via a real
        // Connection shows user_version is still 0 and no dive_plans/plnx_meta tables exist.
        let conn = Connection::open(&path).unwrap();
        let user_version: i32 = conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(user_version, 0, "probe must not touch user_version");
        let table_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master WHERE type = 'table' AND name IN ('dive_plans', 'plnx_meta')",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(table_count, 0, "probe must not create any tables");
        drop(conn);

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn probe_stored_project_created_at_on_a_stamped_file_reads_it_without_mutating() {
        let dir = std::env::temp_dir().join(format!("plnx_probe_test2_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("probe_stamped.plnx");
        let _ = std::fs::remove_file(&path);

        {
            let store = PlnxStore::open(&path).unwrap();
            store
                .ensure_identity("2026-01-01T00:00:00Z", "Cave A")
                .unwrap();
        }

        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path)
                .unwrap()
                .as_deref(),
            Some("2026-01-01T00:00:00Z")
        );

        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    #[test]
    fn persists_across_reopen_on_a_temp_file() {
        let dir = std::env::temp_dir().join(format!("plnx_test_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("cave.plnx");
        let _ = std::fs::remove_file(&path);

        {
            let store = PlnxStore::open(&path).unwrap();
            store
                .ensure_identity("2026-05-05T00:00:00Z", "Cave")
                .unwrap();
            store
                .insert("P1", "2026-07-06T10:00:00Z", 1, r#"{"x":1}"#)
                .unwrap();
        }
        {
            let store = PlnxStore::open(&path).unwrap();
            assert_eq!(
                store.stored_project_created_at().unwrap().as_deref(),
                Some("2026-05-05T00:00:00Z")
            );
            let list = store.list().unwrap();
            assert_eq!(list.len(), 1);
            assert_eq!(list[0].name, "P1");
        }
        let _ = std::fs::remove_file(&path);
        let _ = std::fs::remove_dir(&dir);
    }

    /// [#649] A `.plnx` a newer Stalagmight wrote is refused, and `open` does not
    /// stamp this build's version over it on the way.
    #[test]
    fn a_newer_plnx_is_refused_and_left_unchanged() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("cave.plnx");
        {
            let store = PlnxStore::open(&path).unwrap();
            store
                .ensure_identity("2026-05-05T00:00:00Z", "Cave")
                .unwrap();
            store
                .insert("P1", "2026-07-06T10:00:00Z", 1, r#"{"x":1}"#)
                .unwrap();
            store.set_user_version(PLNX_SCHEMA_VERSION + 1).unwrap();
        }
        let before = std::fs::read(&path).unwrap();

        let Err(err) = PlnxStore::open(&path) else {
            panic!("a newer .plnx must be refused");
        };

        assert_eq!(
            err.downcast_ref::<NewerSchema>(),
            Some(&NewerSchema {
                file: "cave.plnx".to_owned(),
                found: PLNX_SCHEMA_VERSION + 1,
                supported: PLNX_SCHEMA_VERSION,
            }),
            "{err:#}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        // The identity probe the plan commands run first still reads it.
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path)
                .unwrap()
                .as_deref(),
            Some("2026-05-05T00:00:00Z")
        );
    }

    /// A `.plnx` holding one plan of payload version `plan_version`.
    fn plan_file(dir: &tempfile::TempDir, plan_version: i32) -> (PathBuf, i64) {
        let path = dir.path().join("cave.plnx");
        let store = PlnxStore::open(&path).unwrap();
        store
            .ensure_identity("2026-05-05T00:00:00Z", "Cave")
            .unwrap();
        let plan = store
            .insert("P1", "2026-07-06T10:00:00Z", plan_version, r#"{"x":1}"#)
            .unwrap();
        (path, plan.id)
    }

    /// Every way the store opens a file, by name.
    fn every_open(path: &Path) -> [(&'static str, Result<()>); 3] {
        [
            ("open", PlnxStore::open(path).map(drop)),
            ("open_readonly", PlnxStore::open_readonly(path).map(drop)),
            (
                "probe",
                PlnxStore::probe_stored_project_created_at(path).map(drop),
            ),
        ]
    }

    const HOSTILE: [&str; 4] = [
        "CREATE VIEW v AS SELECT 1",
        "CREATE TRIGGER t AFTER INSERT ON dive_plans BEGIN DELETE FROM dive_plans; END",
        "CREATE INDEX i ON dive_plans(abs(id))",
        "CREATE TABLE c (a INTEGER CHECK (a > random()))",
    ];

    #[test]
    fn a_plan_file_that_could_run_its_own_sql_is_refused_unchanged() {
        for ddl in HOSTILE {
            let dir = tempfile::TempDir::new().unwrap();
            let (path, _) = plan_file(&dir, 1);
            Connection::open(&path).unwrap().execute_batch(ddl).unwrap();
            let before = std::fs::read(&path).unwrap();

            for (what, result) in every_open(&path) {
                let err = result.unwrap_err();
                assert!(err.is::<RefusedSchemaObject>(), "{what} ({ddl}): {err:#}");
            }

            assert_eq!(std::fs::read(&path).unwrap(), before, "{ddl}");
        }
    }

    /// The same objects in a newer file are a format this build does not know,
    /// not an attack.
    #[test]
    fn unfamiliar_objects_in_a_newer_plan_file_read_as_newer() {
        for ddl in HOSTILE {
            let dir = tempfile::TempDir::new().unwrap();
            let (path, _) = plan_file(&dir, 1);
            let conn = Connection::open(&path).unwrap();
            conn.execute_batch(ddl).unwrap();
            conn.pragma_update(None, "user_version", PLNX_SCHEMA_VERSION + 1)
                .unwrap();
            drop(conn);

            for (what, result) in every_open(&path) {
                let err = result.unwrap_err();
                assert!(err.is::<NewerSchema>(), "{what} ({ddl}): {err:#}");
            }
        }
    }

    /// Reading a newer plan would fill what this build does not know with
    /// defaults, and saving it would write those over the original.
    #[test]
    fn a_newer_plan_is_neither_loaded_nor_overwritten() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, PLAN_SCHEMA_VERSION + 1);
        let refused = NewerSchema {
            file: "cave.plnx".to_owned(),
            found: PLAN_SCHEMA_VERSION + 1,
            supported: PLAN_SCHEMA_VERSION,
        };
        let store = PlnxStore::open(&path).unwrap();

        let Err(load) = store.get(id) else {
            panic!("a newer plan must not load");
        };
        assert_eq!(load.downcast_ref::<NewerSchema>(), Some(&refused));
        let Err(save) = store.update(
            id,
            "Mine",
            "2026-08-01T00:00:00Z",
            PLAN_SCHEMA_VERSION,
            "{}",
        ) else {
            panic!("a newer plan must not be overwritten");
        };
        assert_eq!(save.downcast_ref::<NewerSchema>(), Some(&refused));

        let stored: (String, i32, String) = store
            .conn
            .query_row(
                "SELECT name, schema_version, snapshot_json FROM dive_plans WHERE id = ?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .unwrap();
        assert_eq!(
            stored,
            (
                "P1".to_owned(),
                PLAN_SCHEMA_VERSION + 1,
                r#"{"x":1}"#.to_owned()
            )
        );
        // It is still listed, and a plan of this build beside it is not affected.
        assert_eq!(store.list().unwrap().len(), 1);
        let own = store
            .insert("Own", "2026-08-01T00:00:00Z", PLAN_SCHEMA_VERSION, "{}")
            .unwrap();
        assert!(store.get(own.id).unwrap().is_some());
    }

    #[test]
    fn reading_plans_writes_nothing() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, 1);
        // A stamp the writing open would "correct" to this build's.
        Connection::open(&path)
            .unwrap()
            .pragma_update(None, "user_version", 0)
            .unwrap();
        let before = std::fs::read(&path).unwrap();

        let store = PlnxStore::open_readonly(&path).unwrap();
        assert!(store.conn.is_readonly(rusqlite::MAIN_DB).unwrap());
        assert_eq!(store.list().unwrap().len(), 1);
        assert_eq!(store.get(id).unwrap().unwrap().snapshot_json, r#"{"x":1}"#);
        drop(store);

        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    /// A file and folder nobody may write to, as on a mounted disc image.
    #[cfg(unix)]
    #[test]
    fn plans_on_read_only_media_can_be_read() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, 1);
        let mode = |path: &Path, mode| {
            std::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).unwrap();
        };
        let journal = path.with_extension("plnx-journal");
        std::fs::write(&journal, [0; 4096]).unwrap();
        mode(&path, 0o444);
        mode(dir.path(), 0o555);

        let identity = PlnxStore::probe_stored_project_created_at(&path);
        let read = PlnxStore::open_readonly(&path).and_then(|store| {
            assert_eq!(store.list()?.len(), 1);
            store.get(id)
        });

        mode(dir.path(), 0o755);
        assert_eq!(identity.unwrap().as_deref(), Some("2026-05-05T00:00:00Z"));
        assert!(read.unwrap().is_some());
        assert_eq!(std::fs::read(journal).unwrap(), [0; 4096]);
    }

    #[cfg(unix)]
    #[test]
    fn checkpointed_wal_plans_list_on_read_only_media() {
        use std::os::unix::fs::PermissionsExt as _;
        let dir = tempfile::TempDir::new().unwrap();
        let (path, _) = plan_file(&dir, 1);
        Connection::open(&path)
            .unwrap()
            .execute_batch("PRAGMA journal_mode=WAL")
            .unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o444)).unwrap();
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o555)).unwrap();
        let result = PlnxStore::open_readonly(&path).and_then(|store| store.list());
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(result.unwrap().len(), 1);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn standalone_wal_refusal_leaves_no_plan_sidecars() {
        for versions in [[2, 2], [1, 2], [2, 1]] {
            for sql in ["CREATE VIEW hostile AS SELECT 1", "PRAGMA user_version=2"] {
                let dir = tempfile::TempDir::new().unwrap();
                let (path, _) = plan_file(&dir, 1);
                let conn = Connection::open(&path).unwrap();
                conn.execute_batch("PRAGMA journal_mode=WAL").unwrap();
                conn.execute_batch(sql).unwrap();
                drop(conn);
                let mut before = std::fs::read(&path).unwrap();
                assert_eq!(before[18..20], [2, 2]);
                before[18..20].copy_from_slice(&versions);
                std::fs::write(&path, &before).unwrap();
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
                for (name, result) in every_open(&path) {
                    let error = result.unwrap_err();
                    assert!(
                        error.is::<RefusedSchemaObject>() || error.is::<NewerSchema>(),
                        "{name}: {error:#}"
                    );
                }
                assert_eq!(std::fs::read(&path).unwrap(), before);
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn concurrent_plan_probes_preserve_sqlite_process_locks() {
        const CHILD_PATH: &str = "STALAGMIGHT_TEST_PLAN_LOCK_PATH";
        if let Some(path) = std::env::var_os(CHILD_PATH) {
            let other = Connection::open(path).unwrap();
            other.busy_timeout(Duration::ZERO).unwrap();
            let error = other.execute_batch("BEGIN IMMEDIATE").unwrap_err();
            assert_eq!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy)
            );
            return;
        }

        let dir = tempfile::TempDir::new().unwrap();
        let (path, _) = plan_file(&dir, 1);
        let alias = dir.path().join("alias.plnx");
        std::fs::hard_link(&path, &alias).unwrap();
        let writer = PlnxStore::open(&path).unwrap();
        writer.conn.execute_batch("BEGIN IMMEDIATE").unwrap();
        std::fs::remove_file(&path).unwrap();
        let original = alias.clone();
        let (started, ready) = std::sync::mpsc::channel();
        let reader = std::thread::spawn(move || {
            started.send(()).unwrap();
            PlnxStore::probe_stored_project_created_at(&alias).unwrap()
        });
        ready.recv().unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .arg("--exact")
            .arg(std::thread::current().name().unwrap())
            .env(CHILD_PATH, &original)
            .output()
            .unwrap();
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(
            output.status.success() && stdout.contains("1 passed"),
            "{stdout}"
        );
        assert!(!reader.is_finished());
        drop(writer);
        assert!(reader.join().unwrap().is_some());
    }

    #[test]
    fn a_file_that_never_held_a_plan_reads_as_empty() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("cave.plnx");
        std::fs::write(&path, b"").unwrap();

        let store = PlnxStore::open_readonly(&path).unwrap();
        assert!(store.list().unwrap().is_empty());
        assert!(store.get(1).unwrap().is_none());
        assert_eq!(std::fs::read(&path).unwrap(), b"");
        assert!(
            PlnxStore::probe_stored_project_created_at(&dir.path().join("absent.plnx"))
                .unwrap()
                .is_none()
        );
        assert!(!dir.path().join("absent.plnx").exists());
    }

    /// A save that was killed leaves a journal, and a read-only connection cannot
    /// read past one. Without the writable retry the plans would stay unreadable:
    /// every command probes the file before it may open it for writing.
    #[test]
    fn plans_are_readable_after_an_interrupted_save() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, 1);
        interrupt_save(&path);
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path)
                .unwrap()
                .as_deref(),
            Some("2026-05-05T00:00:00Z")
        );
        let store = PlnxStore::open_readonly(&path).unwrap();
        assert_eq!(store.get(id).unwrap().unwrap().meta.name, "P1");
        assert_eq!(store.list().unwrap().len(), 1);
    }

    fn interrupt_save(path: &Path) {
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA cache_size = 1;
             BEGIN IMMEDIATE;
             UPDATE dive_plans SET name = 'half written';
             INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
                 VALUES ('new', '', '', 1, hex(zeroblob(40000)));",
        )
        .unwrap();
        let journal_path = path.with_extension("plnx-journal");
        let (interrupted, journal) = (
            std::fs::read(path).unwrap(),
            std::fs::read(&journal_path).unwrap(),
        );
        drop(conn);
        std::fs::write(path, interrupted).unwrap();
        std::fs::write(&journal_path, journal).unwrap();

        let error = connect_vetted(path, OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap_err();
        assert!(needs_a_rollback(&error), "{error:#}");
    }

    #[test]
    fn rollback_retry_vets_a_late_journal_before_recovering_the_source() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, _) = plan_file(&dir, 1);
        assert!(matches!(
            probe::inspect_files(&path).unwrap(),
            probe::DatabaseFiles::Standalone
        ));
        Connection::open(&path)
            .unwrap()
            .execute_batch("CREATE VIEW hostile AS SELECT 1;")
            .unwrap();
        interrupt_save(&path);
        let journal = path.with_extension("plnx-journal");
        let before = std::fs::read(&path).unwrap();
        let log = std::fs::read(&journal).unwrap();

        let error = connect_for_reading(&path).unwrap_err();
        assert!(error.is::<RefusedSchemaObject>(), "{error:#}");
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read(&journal).unwrap(), log);
    }

    #[test]
    fn only_a_rollback_justifies_a_writable_retry() {
        let error = rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_READONLY),
            None,
        );
        assert!(!needs_a_rollback(&error.into()));
    }

    #[test]
    fn a_newer_plan_file_keeps_its_hot_journal() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, _) = plan_file(&dir, 1);
        Connection::open(&path)
            .unwrap()
            .pragma_update(None, "user_version", 2)
            .unwrap();
        interrupt_save(&path);
        let journal = path.with_extension("plnx-journal");
        let before = std::fs::read(&path).unwrap();
        let log = std::fs::read(&journal).unwrap();
        for result in [
            PlnxStore::open(&path).map(drop),
            PlnxStore::open_readonly(&path).map(drop),
            PlnxStore::probe_stored_project_created_at(&path).map(drop),
        ] {
            assert!(result.unwrap_err().is::<NewerSchema>());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            assert_eq!(std::fs::read(&journal).unwrap(), log);
        }
    }

    #[test]
    fn refusing_a_plan_never_recovers_the_source_journal_or_wal() {
        for (wal, hostile) in [(false, true), (true, true), (true, false)] {
            let dir = tempfile::TempDir::new().unwrap();
            let (path, _) = plan_file(&dir, 1);
            let conn = Connection::open(&path).unwrap();
            if wal {
                conn.execute_batch("PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0;")
                    .unwrap();
            }
            conn.execute_batch(if hostile {
                "CREATE VIEW hostile AS SELECT 1;"
            } else {
                "PRAGMA user_version=2;"
            })
            .unwrap();
            let sidecar = if wal {
                path.with_extension("plnx-wal")
            } else {
                interrupt_save(&path);
                path.with_extension("plnx-journal")
            };
            let before = std::fs::read(&path).unwrap();
            let log = std::fs::read(&sidecar).unwrap();
            drop(conn);
            std::fs::write(&path, &before).unwrap();
            std::fs::write(&sidecar, &log).unwrap();
            #[cfg(unix)]
            {
                let alias = dir.path().join("alias.plnx");
                std::os::unix::fs::symlink(&path, &alias).unwrap();
                for result in [
                    PlnxStore::open_readonly(&alias).map(drop),
                    PlnxStore::probe_stored_project_created_at(&alias).map(drop),
                ] {
                    let err = result.unwrap_err();
                    assert!(
                        err.is::<RefusedSchemaObject>() || err.is::<NewerSchema>(),
                        "{err:#}"
                    );
                    assert_eq!(std::fs::read(&path).unwrap(), before);
                    assert_eq!(std::fs::read(&sidecar).unwrap(), log);
                }
                std::fs::remove_file(alias).unwrap();
            }
            for result in [
                PlnxStore::open(&path).map(drop),
                open_for_reading(&path).map(drop),
                PlnxStore::open_readonly(&path).map(drop),
            ] {
                let err = result.unwrap_err();
                if hostile {
                    assert!(err.is::<RefusedSchemaObject>(), "{err:#}");
                } else {
                    assert!(err.is::<NewerSchema>(), "{err:#}");
                }
                assert_eq!(std::fs::read(&path).unwrap(), before);
                assert_eq!(std::fs::read(&sidecar).unwrap(), log);
                assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 2);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn live_plan_symlink_allows_save_and_delete_on_the_target() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, 1);
        let alias = dir.path().join("alias.plnx");
        std::os::unix::fs::symlink(&path, &alias).unwrap();
        PlnxStore::open(&alias)
            .unwrap()
            .update(id, "Updated", "2026-07-07T10:00:00Z", 1, "{}")
            .unwrap()
            .unwrap();
        assert_eq!(
            PlnxStore::open_readonly(&path)
                .unwrap()
                .get(id)
                .unwrap()
                .unwrap()
                .meta
                .name,
            "Updated"
        );
        assert!(PlnxStore::open(&alias).unwrap().delete(id).unwrap());
        assert!(PlnxStore::open_readonly(&path)
            .unwrap()
            .list()
            .unwrap()
            .is_empty());
        assert!(alias.is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn plan_creation_does_not_follow_dangling_symlinks() {
        let dir = tempfile::TempDir::new().unwrap();
        let alias = dir.path().join("alias.plnx");
        let target = dir.path().join("target.plnx");
        std::os::unix::fs::symlink(&target, &alias).unwrap();
        assert!(PlnxStore::open(&alias).is_err());
        assert!(!target.exists());
        assert!(alias.is_symlink());
    }

    #[cfg(unix)]
    #[test]
    fn plan_header_refuses_pipes_without_opening_them() {
        let dir = tempfile::TempDir::new().unwrap();
        let pipe = dir.path().join("pipe.plnx");
        assert!(std::process::Command::new("mkfifo")
            .arg(&pipe)
            .status()
            .unwrap()
            .success());
        assert!(check_writable_header(&pipe).is_err());
        assert!(open_for_reading(&pipe).is_err());
    }

    #[test]
    fn mixed_case_plan_table_preserves_plans_and_version_checks() {
        let dir = tempfile::TempDir::new().unwrap();
        let (path, id) = plan_file(&dir, 1);
        Connection::open(&path).unwrap().execute_batch(
            "ALTER TABLE dive_plans RENAME TO temp_plans; ALTER TABLE temp_plans RENAME TO Dive_Plans;"
        ).unwrap();
        let store = PlnxStore::open_readonly(&path).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        assert_eq!(store.get(id).unwrap().unwrap().snapshot_json, r#"{"x":1}"#);
        Connection::open(&path)
            .unwrap()
            .execute_batch("UPDATE Dive_Plans SET schema_version=999, snapshot_json=x'FF';")
            .unwrap();
        assert!(store.get(id).err().unwrap().is::<NewerSchema>());
    }
}
