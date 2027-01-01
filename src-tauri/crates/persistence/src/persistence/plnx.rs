//! `.plnx` sibling store (#244): named dive-plan snapshots in a standalone SQLite
//! file next to the `.stalx`. Deliberately independent of the `.stalx` itself
//! (different format, different lifecycle) - it reuses only the rusqlite plumbing.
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

use anyhow::{Context, Result};
use rusqlite::{config::DbConfig, Connection, OpenFlags, OptionalExtension as _};
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use super::legacy_copy::{is_absent, PrivateCopy};
use super::legacy_settle::{self, sidecars_absent, ALL_SIDECARS};
use super::recovery::RefusedSchemaObject;
use super::schema_verdict::{bound, SchemaVerdict};
use super::stalx_v2::{read_capped, sync_parent, write_atomic, Fingerprint, Guard};

/// `.plnx` file/table schema version (distinct from the payload schema version).
const PLNX_SCHEMA_VERSION: i32 = 1;

/// The main database and its recovery files each have this much space.
/// The journal and WAL share the recovery allowance.
pub const MAX_PLNX_FILE_BYTES: u64 = 128 * 1024 * 1024;
const MAX_LIST_ROWS: usize = 10_000;
/// Enough for every plan's 200-character name in UTF-8 and two timestamps.
const MAX_LIST_BYTES: usize = 16 * 1024 * 1024;

/// Writable opens add the project id once. Read-only opens accept both definitions.
const META_WITH_ID: &str = "CREATE TABLE plnx_meta (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    project_created_at TEXT,
    project_name TEXT,
    app_schema_version INTEGER, project_id TEXT
)";

/// A dive-plan row was written with a newer payload schema version than this build reads.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct NewerPlanSchema {
    pub found: i64,
    pub supported: u32,
}

impl std::fmt::Display for NewerPlanSchema {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "Dive plan schema version {} is newer than supported version {}. Update Stalagmight to open it.",
            self.found, self.supported
        )
    }
}

impl std::error::Error for NewerPlanSchema {}

fn check_plan_version(version: i64) -> Result<()> {
    let supported = crate::models::DIVE_PLAN_SCHEMA_VERSION;
    if version > i64::from(supported) {
        return Err(anyhow::Error::new(NewerPlanSchema {
            found: version,
            supported,
        }));
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct PlanOwner {
    pub project_id: Option<String>,
    pub created_at: String,
}

impl PlanOwner {
    pub fn of(project: &crate::models::survey::Project) -> Self {
        Self {
            project_id: project.id.clone(),
            created_at: project.created_at.to_rfc3339(),
        }
    }

    /// Identity for a legacy project whose in-memory `project.id` is derived
    /// from `(name, created_at)` rather than persisted on disk. Match by
    /// `created_at` so a pre-rename legacy file or backup matches its `.plnx`.
    pub fn of_legacy(project: &crate::models::survey::Project) -> Self {
        Self {
            project_id: None,
            created_at: project.created_at.to_rfc3339(),
        }
    }

    pub fn matches(&self, other: &Self) -> bool {
        if let (Some(a), Some(b)) = (&self.project_id, &other.project_id) {
            return a == b;
        }
        self.created_at == other.created_at
            || matches!(
                (chrono::DateTime::parse_from_rfc3339(&self.created_at),
                 chrono::DateTime::parse_from_rfc3339(&other.created_at)),
                (Ok(a), Ok(b)) if a == b
            )
    }
}

const PLNX_TABLES: [(&str, &str); 2] = [
    (
        "dive_plans",
        "CREATE TABLE dive_plans (
             id             INTEGER PRIMARY KEY AUTOINCREMENT,
             name           TEXT    NOT NULL,
             created_at     TEXT    NOT NULL,
             updated_at     TEXT    NOT NULL,
             schema_version INTEGER NOT NULL,
             snapshot_json  TEXT    NOT NULL
         )",
    ),
    (
        "plnx_meta",
        "CREATE TABLE plnx_meta (
             id                 INTEGER PRIMARY KEY CHECK (id = 1),
             project_created_at TEXT,
             project_name       TEXT,
             app_schema_version INTEGER
         )",
    ),
];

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

pub struct PlnxStore {
    conn: Connection,
    // A read-only connection can be backed by a settled copy of a hot database.
    _copy: Option<PrivateCopy>,
}

/// Only an identified project can have its incompatible plans set aside.
pub enum LivePlans {
    Unowned,
    Compatible,
    Incompatible(anyhow::Error),
}

enum PlanUpgradeKind {
    Replaced {
        original: Option<tempfile::TempPath>,
        installed: Fingerprint,
    },
    BackedUp {
        backup: PathBuf,
    },
}

/// A committed plan migration whose matching survey is still being saved.
/// The synced original is on the same volume so rollback needs no new space.
#[must_use = "roll back the plans if the survey save fails"]
pub struct PlanUpgrade {
    path: PathBuf,
    kind: PlanUpgradeKind,
    pub rewritten: usize,
}

impl PlanUpgrade {
    /// Wrap a backed-up sibling `.plnx` so a failed survey write restores it.
    pub fn from_backup(path: PathBuf, backup: PathBuf) -> Self {
        Self {
            path,
            kind: PlanUpgradeKind::BackedUp { backup },
            rewritten: 0,
        }
    }

    pub fn rollback(self) -> Result<()> {
        match self.kind {
            PlanUpgradeKind::Replaced {
                original,
                installed,
            } => {
                let original = original.map(tempfile::TempPath::keep).transpose()?;
                let restore = || -> Result<()> {
                    anyhow::ensure!(
                        Fingerprint::matches_path_nofollow(&self.path, &installed)?
                            && sidecars_absent(&self.path),
                        "The dive-plan file changed during save"
                    );
                    if let Some(saved) = &original {
                        std::fs::rename(saved, &self.path)?;
                    } else {
                        std::fs::remove_file(&self.path)?;
                    }
                    sync_parent(&self.path);
                    Ok(())
                };
                restore().with_context(|| match original {
                    Some(path) => format!("The original dive plans are in {}", path.display()),
                    None => "Could not remove the copied dive plans".to_owned(),
                })
            }
            PlanUpgradeKind::BackedUp { backup } => PlnxStore::rollback_backup(&self.path, &backup)
                .with_context(|| format!("The original dive plans are in {}", backup.display())),
        }
    }
}

impl PlnxStore {
    /// Open or create the `.plnx` at `path`, ensuring the schema. Identity metadata
    /// (which project this file belongs to) is stamped separately via
    /// [`ensure_identity`](Self::ensure_identity).
    ///
    /// An existing file is judged without writing to it, and only then opened
    /// for writing: opening it that way is what lets SQLite roll an unfinished
    /// save back into it.
    pub fn open(path: &Path) -> Result<Self> {
        Self::open_checked(path, None)
    }

    pub fn open_for_owner(path: &Path, owner: &PlanOwner) -> Result<Self> {
        Self::open_checked(path, Some(owner))
    }

    fn open_checked(path: &Path, owner: Option<&PlanOwner>) -> Result<Self> {
        if is_absent(path) {
            for suffix in ALL_SIDECARS {
                let sidecar = legacy_settle::sidecar_of(path, suffix);
                if !is_absent(&sidecar) {
                    let file = sidecar.file_name().unwrap_or_default().to_string_lossy();
                    anyhow::bail!(
                        "Move the recovery file \"{}\" to another folder before saving dive plans. The .plnx file is missing.",
                        super::recovery::clamp_quoted_error(&file)
                    );
                }
            }
        } else {
            Self::open_read_only(path)?;
            check_file_size(path, MAX_PLNX_FILE_BYTES)?;
            check_sidecars(path)?;
        }
        Self::open_live(path, owner)
    }

    /// Read a vetted database, retaining any private recovery copy until close.
    pub fn open_read_only(path: &Path) -> Result<Self> {
        Self::open_bounded_read_only(path, MAX_PLNX_FILE_BYTES)
    }

    fn open_live(path: &Path, owner: Option<&PlanOwner>) -> Result<Self> {
        let mut conn = open_connection(
            path,
            OpenFlags::SQLITE_OPEN_READ_WRITE
                | OpenFlags::SQLITE_OPEN_CREATE
                | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        // The WAL can change after the private check. A rejected connection
        // must never fold those new frames into the database on close.
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)?;
        legacy_settle::journal::check_bounds(path, MAX_PLNX_FILE_BYTES, Instant::now(), DEADLINE)?;
        check_schema(&mut conn)?;
        check_version(&conn, path)?;
        check_table_definitions(&conn)?;
        // A successful save must leave a file that can be opened again.
        legacy_settle::limit_pages(&conn, MAX_PLNX_FILE_BYTES)?;
        // The live file may differ from the one inspected before opening.
        check_owner(&conn, owner)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, false)?;
        // Crash-safe in-place writes; ignore pragma failures (defaults are already safe).
        let _ = conn.pragma_update(None, "journal_mode", "DELETE");
        let _ = conn.pragma_update(None, "synchronous", "FULL");
        let store = Self { conn, _copy: None };
        store.init_schema(owner)?;
        store.set_user_version(PLNX_SCHEMA_VERSION)?;
        Ok(store)
    }

    #[cfg(test)]
    pub fn in_memory() -> Result<Self> {
        let conn =
            Connection::open_in_memory().context("Failed to create in-memory dive-plan db")?;
        let store = Self { conn, _copy: None };
        store.init_schema(None)?;
        store.set_user_version(PLNX_SCHEMA_VERSION)?;
        Ok(store)
    }

    /// Create the tables the file does not have. [`check_table_definitions`]
    /// has vouched for the ones it does.
    fn init_schema(&self, owner: Option<&PlanOwner>) -> Result<()> {
        let tx = rusqlite::Transaction::new_unchecked(
            &self.conn,
            rusqlite::TransactionBehavior::Immediate,
        )?;
        check_owner(&tx, owner)?;
        for (_, create) in PLNX_TABLES {
            // `IF NOT EXISTS`, which SQLite does not store: another connection
            // may create the table between the check and this statement.
            let create = create.replacen("CREATE TABLE", "CREATE TABLE IF NOT EXISTS", 1);
            tx.execute_batch(&create)?;
        }
        if !has_project_id(&tx)? {
            tx.execute_batch("ALTER TABLE plnx_meta ADD COLUMN project_id TEXT")?;
        }
        tx.commit()?;
        Ok(())
    }

    fn set_user_version(&self, v: i32) -> Result<()> {
        self.conn.pragma_update(None, "user_version", v)?;
        Ok(())
    }

    /// Write everything in this store to a new file at `path`, whole and durably or
    /// not at all. A file already at `path` is refused and left as it is.
    pub fn copy_to(&self, path: &Path) -> Result<()> {
        self.copy_with(path, |_| Ok(0)).map(drop)
    }

    /// Re-stamp and migrate the private copy before its first appearance at the destination.
    pub fn copy_for_project(
        &self,
        path: &Path,
        source: &PlanOwner,
        new_id: &str,
        prepare: impl FnOnce(&mut Self) -> Result<usize>,
    ) -> Result<PlanUpgrade> {
        self.copy_with(path, |copy| {
            anyhow::ensure!(
                copy.owner()?.is_some_and(|id| id.matches(source)),
                "The dive-plan file changed during copy"
            );
            copy.conn.execute(
                "UPDATE plnx_meta SET project_id = ?1 WHERE id = 1",
                [new_id],
            )?;
            prepare(copy)
        })
    }

    fn copy_with(
        &self,
        path: &Path,
        prepare: impl FnOnce(&mut Self) -> Result<usize>,
    ) -> Result<PlanUpgrade> {
        let staging = tempfile::tempdir().context("Failed to stage the dive-plan copy")?;
        let staged = staging.path().join("copy.plnx");
        let target = staged
            .to_str()
            .context("The staging path is not valid Unicode")?;
        self.conn
            .execute("VACUUM INTO ?1", [target])
            .context("Failed to copy the dive-plan file")?;
        let rewritten = prepare(&mut Self::open_live(&staged, None)?)?;
        let bytes = read_capped(&staged, MAX_PLNX_FILE_BYTES)
            .context("Failed to read the staged dive-plan copy")?;
        anyhow::ensure!(
            sidecars_absent(path),
            "A recovery file already exists beside the dive-plan copy"
        );
        let installed = write_atomic(path, &bytes, Guard::Absent)
            .context("Failed to write the dive-plan copy")?;
        Ok(PlanUpgrade {
            path: path.to_owned(),
            kind: PlanUpgradeKind::Replaced {
                original: None,
                installed,
            },
            rewritten,
        })
    }

    /// The project identity (`created_at`) this file was stamped with, if any.
    pub fn stored_project_created_at(&self) -> Result<Option<String>> {
        Ok(self.owner()?.map(|owner| owner.created_at))
    }

    pub fn owner(&self) -> Result<Option<PlanOwner>> {
        read_owner(&self.conn)
    }

    /// Whether `dive_plans` exists and holds at least one saved plan row.
    pub fn has_plans(&self) -> Result<bool> {
        has_plans_conn(&self.conn)
    }

    /// Inspect ownership without initializing or writing to a foreign file.
    /// Missing metadata means the file has no recorded owner.
    pub fn probe_stored_project_created_at(path: &Path) -> Result<Option<String>> {
        Ok(Self::probe_owner(path)?.map(|owner| owner.created_at))
    }

    pub fn probe_owner(path: &Path) -> Result<Option<PlanOwner>> {
        if is_absent(path) {
            return Ok(None);
        }
        Self::open_read_only(path)?.owner()
    }

    /// Inspect both recorded ownership and whether any plans exist, in one open.
    pub fn probe_owner_status(path: &Path) -> Result<(Option<PlanOwner>, bool)> {
        if is_absent(path) {
            return Ok((None, false));
        }
        let store = Self::open_read_only(path)?;
        Ok((store.owner()?, store.has_plans()?))
    }

    /// A repair interrupted after moving the plans may have left only a
    /// numbered backup. Identify it without reopening it for writing.
    pub fn previous_backup(path: &Path, owner: &PlanOwner) -> Option<PathBuf> {
        let start = Instant::now();
        // Numbered slots can be reused after a backup is moved or removed.
        let mut candidates: Vec<_> = super::recovery::numbered_backup_paths(path)
            .enumerate()
            .take_while(|_| start.elapsed() < DEADLINE)
            .filter_map(|(number, saved)| {
                let meta = std::fs::symlink_metadata(&saved).ok()?;
                meta.is_file()
                    .then_some((meta.modified().ok(), number, saved))
            })
            .collect();
        candidates.sort_unstable();
        candidates
            .into_iter()
            .rev()
            .map(|(_, _, saved)| saved)
            .take_while(|_| start.elapsed() < DEADLINE)
            .filter(|saved| sidecars_absent(saved))
            .find(|saved| {
                Self::probe_owner(saved)
                    .is_ok_and(|stored| stored.is_some_and(|id| id.matches(owner)))
            })
    }

    /// An unreadable file or populated file without an owner blocks restore.
    pub fn check_live_plans(
        path: &Path,
        owner: &PlanOwner,
        check_plan: impl Fn(&str) -> Result<()>,
    ) -> Result<LivePlans> {
        if is_absent(path) {
            return Ok(LivePlans::Unowned);
        }
        let vetted = Self::open_read_only(path)?;
        if !vetted.can_move(owner)? {
            return Ok(LivePlans::Unowned);
        }
        Ok(match vetted.check_plans(check_plan) {
            Ok(()) => LivePlans::Compatible,
            Err(reason) => LivePlans::Incompatible(reason),
        })
    }

    /// Restore a standalone plan backup without consuming it. Check ownership
    /// on the exact bytes being installed and never inherit a stray sidecar.
    pub fn restore_backup(
        path: &Path,
        backup: &Path,
        owner: &PlanOwner,
        check_plan: impl Fn(&str) -> Result<()>,
    ) -> Result<()> {
        anyhow::ensure!(is_absent(path), "A dive-plan file already exists");
        let copy =
            PrivateCopy::of_plans(backup, MAX_PLNX_FILE_BYTES).map_err(anyhow::Error::msg)?;
        {
            let vetted = Self::open_read_only(&copy.path())?;
            anyhow::ensure!(
                copy.snapshot_sidecars().next().is_none()
                    && vetted.owner()?.is_some_and(|id| id.matches(owner)),
                "The dive-plan backup changed during restore"
            );
            vetted.check_plans(check_plan)?;
        }
        let bytes = read_capped(&copy.path(), MAX_PLNX_FILE_BYTES)?;
        anyhow::ensure!(
            sidecars_absent(path),
            "A dive-plan recovery file already exists"
        );
        super::stalx_v2::write_atomic_keeping_temps(path, &bytes, Guard::Absent)?;
        Ok(())
    }

    /// Keep a standalone backup before a survey repair reuses deleted ids.
    /// Recover interrupted saves only on a private copy and verify its owner.
    pub fn move_owned_to_backup(path: &Path, owner: &PlanOwner) -> Result<Option<PathBuf>> {
        if is_absent(path) || !Self::open_read_only(path)?.can_move(owner)? {
            return Ok(None);
        }
        Self::move_to_backup(path, Some(owner))
    }

    /// Save As replaces the survey identity. Preserve any previous sibling
    /// independently of its owner so the new survey cannot adopt its pins.
    pub fn backup_for_save_as(path: &Path) -> Result<Option<PathBuf>> {
        if is_absent(path) {
            return Ok(None);
        }
        Self::move_to_backup(path, None)
    }

    fn move_to_backup(path: &Path, owner: Option<&PlanOwner>) -> Result<Option<PathBuf>> {
        let cap = MAX_PLNX_FILE_BYTES;
        check_file_size(path, cap)?;
        let copy = PrivateCopy::of_plans(path, cap).map_err(anyhow::Error::msg)?;
        let has_sidecars = copy.snapshot_sidecars().next().is_some();
        let copy_sidecars_raw = if has_sidecars {
            if has_sqlite_header(&copy.path())? {
                legacy_settle::settle_with_deadline(&copy.path(), DEADLINE, cap)?;
                false
            } else {
                anyhow::ensure!(
                    owner.is_none(),
                    "The dive-plan file is not a valid SQLite database"
                );
                true
            }
        } else {
            false
        };
        if let Some(owner) = owner {
            anyhow::ensure!(
                Self::probe_owner(&copy.path())?.is_some_and(|id| id.matches(owner)),
                "The dive-plan file changed during repair"
            );
        }
        let backup = super::recovery::create_plan_backup(path, &copy.path())?;
        let mut backed_up_sidecars = Vec::new();
        if copy_sidecars_raw {
            if let Err(error) =
                backup_non_sqlite_sidecars(path, &copy, &backup, &mut backed_up_sidecars)
            {
                let _ = std::fs::remove_file(&backup);
                for saved in backed_up_sidecars {
                    let _ = std::fs::remove_file(saved);
                }
                return Err(error);
            }
        }
        let remove = || -> Result<()> {
            check_file_size(path, cap)?;
            anyhow::ensure!(
                copy.source_unchanged(),
                "The dive-plan file changed during repair"
            );
            check_sidecars(path)?;
            std::fs::remove_file(path)?;
            Ok(())
        };
        if let Err(error) = remove() {
            let _ = std::fs::remove_file(&backup);
            for saved in backed_up_sidecars {
                let _ = std::fs::remove_file(saved);
            }
            return Err(error);
        }
        remove_sidecars_or_restore(path, &backup, copy.snapshot_sidecars())?;
        Ok(Some(backup))
    }

    /// Undo a move during a failed repair, consuming the backup on success.
    pub fn rollback_backup(path: &Path, backup: &Path) -> std::io::Result<()> {
        restore_name(path, backup, std::fs::hard_link(backup, path))?;
        for suffix in ALL_SIDECARS {
            let saved = legacy_settle::sidecar_of(backup, suffix);
            if is_absent(&saved) {
                continue;
            }
            let original = legacy_settle::sidecar_of(path, suffix);
            if is_absent(&original) {
                restore_name(&original, &saved, std::fs::hard_link(&saved, &original))?;
            } else {
                let _ = std::fs::remove_file(&saved);
            }
        }
        Ok(())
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

    /// Claim a fresh file or promote a matching timestamp-only owner.
    pub fn bind_owner(&self, owner: &PlanOwner, name: &str) -> Result<()> {
        self.bind_owner_with_stamp(owner, name, true)
    }

    /// Claim a fresh file or check ownership without stamping `project_id`.
    /// Used while an unconverted legacy file still has only a name-derived id.
    pub fn bind_legacy_owner(&self, owner: &PlanOwner, name: &str) -> Result<()> {
        self.bind_owner_with_stamp(owner, name, false)
    }

    fn bind_owner_with_stamp(
        &self,
        owner: &PlanOwner,
        name: &str,
        stamp_project_id: bool,
    ) -> Result<()> {
        let tx = self.conn.unchecked_transaction()?;
        if self.owner()?.is_none() && self.has_plans()? {
            anyhow::bail!("The dive-plan file contains plans with no project identity.");
        }
        self.ensure_identity(&owner.created_at, name)?;
        let stored = self
            .owner()?
            .context("The dive-plan file has no project identity")?;
        anyhow::ensure!(
            stored.matches(owner),
            "These dive plans belong to a different project."
        );
        if stamp_project_id && stored.project_id.is_none() && owner.project_id.is_some() {
            tx.execute(
                "UPDATE plnx_meta SET project_id = ?1 WHERE id = 1",
                [&owner.project_id],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// All plans, newest activity first.
    pub fn list(&self) -> Result<Vec<PlnxMeta>> {
        self.list_with_deadline(DEADLINE)
    }

    fn list_with_deadline(&self, deadline: Duration) -> Result<Vec<PlnxMeta>> {
        let started = Instant::now();
        if stored_definition(&self.conn, "dive_plans")?.is_none() {
            return Ok(Vec::new());
        }
        // Sort only after bounding the result. ORDER BY here would have to
        // read and sort untrusted metadata even for rows beyond the limit.
        let mut stmt = self.conn.prepare(
            "SELECT id, name, created_at, updated_at, schema_version FROM dive_plans LIMIT ?1",
        )?;
        let mut rows = stmt.query([i64::try_from(MAX_LIST_ROWS + 1)?])?;
        let mut remaining = MAX_LIST_BYTES;
        let mut plans = Vec::new();
        while let Some(row) = rows.next()? {
            anyhow::ensure!(
                started.elapsed() < deadline,
                "Listing dive plans took too long"
            );
            anyhow::ensure!(
                plans.len() < MAX_LIST_ROWS,
                "Too many dive plans (limit {MAX_LIST_ROWS})"
            );
            check_plan_version(row.get(4)?)?;
            let mut text = |index: usize| -> Result<String> {
                let value = row.get_ref(index)?.as_str()?;
                remaining = remaining
                    .checked_sub(value.len())
                    .context("Dive-plan metadata is too large")?;
                Ok(value.to_owned())
            };
            plans.push(PlnxMeta {
                id: row.get(0)?,
                name: text(1)?,
                created_at: text(2)?,
                updated_at: text(3)?,
            });
        }
        plans.sort_unstable_by(|a, b| {
            b.updated_at
                .cmp(&a.updated_at)
                .then_with(|| b.id.cmp(&a.id))
        });
        anyhow::ensure!(
            started.elapsed() < deadline,
            "Listing dive plans took too long"
        );
        Ok(plans)
    }

    /// Reanchor a private copy and keep the original until the survey write succeeds.
    /// Ownership is checked again on the exact bytes being migrated.
    pub fn upgrade_for_save(
        path: &Path,
        owner: &PlanOwner,
        new_id: Option<&str>,
        schema_version: i32,
        upgrade: impl FnMut(i64, &str) -> Result<Option<String>>,
    ) -> Result<Option<PlanUpgrade>> {
        Self::upgrade_for_save_inner(path, owner, None, new_id, schema_version, upgrade)
    }

    /// Reanchor a private copy and rebind its owner to `new_owner` (including
    /// clearing `project_id` and aligning `project_created_at` when replacing a
    /// same-lineage cache with an ID-less v2 revision).
    pub fn upgrade_for_save_owner(
        path: &Path,
        owner: &PlanOwner,
        new_owner: &PlanOwner,
        schema_version: i32,
        upgrade: impl FnMut(i64, &str) -> Result<Option<String>>,
    ) -> Result<Option<PlanUpgrade>> {
        Self::upgrade_for_save_inner(
            path,
            owner,
            Some(new_owner),
            new_owner.project_id.as_deref(),
            schema_version,
            upgrade,
        )
    }

    fn upgrade_for_save_inner(
        path: &Path,
        owner: &PlanOwner,
        new_owner: Option<&PlanOwner>,
        new_id: Option<&str>,
        schema_version: i32,
        upgrade: impl FnMut(i64, &str) -> Result<Option<String>>,
    ) -> Result<Option<PlanUpgrade>> {
        // Let SQLite recover any committed work under its own locks before
        // replacing the database. Never replace a file with active sidecars.
        if !stands_alone(path)? {
            anyhow::ensure!(
                Self::open_read_only(path)?
                    .owner()?
                    .is_some_and(|id| id.matches(owner)),
                "The dive-plan file changed before the upgrade"
            );
            drop(Self::open_for_owner(path, owner)?);
        }
        let copy = PrivateCopy::of_plans(path, MAX_PLNX_FILE_BYTES).map_err(anyhow::Error::msg)?;
        let staged = copy.path();
        anyhow::ensure!(
            copy.snapshot_sidecars().next().is_none()
                && Self::open_read_only(&staged)?
                    .owner()?
                    .is_some_and(|id| id.matches(owner)),
            "The dive-plan file changed before the upgrade"
        );
        let original = super::recovery::stage_backup(path, std::fs::File::open(&staged)?, true)?;
        let mut store = Self::open_live(&staged, Some(owner))?;
        let stored_owner = store.owner()?;
        let clear_to_created_at = new_owner
            .filter(|target| target.project_id.is_none())
            .filter(|target| {
                stored_owner.as_ref().is_some_and(|stored| {
                    stored.project_id.is_some() || stored.created_at != target.created_at
                })
            });
        let promote = new_id.is_some()
            && stored_owner
                .as_ref()
                .is_some_and(|stored| stored.project_id.as_deref() != new_id);
        let rewritten = store.upgrade_each_plan(schema_version, upgrade)?;
        if let Some(target) = clear_to_created_at {
            store.conn.execute(
                "UPDATE plnx_meta SET project_id = NULL, project_created_at = ?1 WHERE id = 1",
                [&target.created_at],
            )?;
        } else if promote {
            store.conn.execute(
                "UPDATE plnx_meta SET project_id = ?1 WHERE id = 1",
                [new_id],
            )?;
        }
        drop(store);
        if rewritten == 0 && !promote && clear_to_created_at.is_none() {
            return Ok(None);
        }
        anyhow::ensure!(
            stands_alone(&staged)?,
            "The dive-plan upgrade is incomplete"
        );
        let installed = Fingerprint::hash_file(&staged, MAX_PLNX_FILE_BYTES)?;
        let replacement = super::recovery::stage_backup(path, std::fs::File::open(&staged)?, true)?;
        anyhow::ensure!(
            copy.source_unchanged(),
            "The dive-plan file changed during save"
        );
        replacement.persist(path)?;
        sync_parent(path);
        Ok(Some(PlanUpgrade {
            path: path.to_path_buf(),
            kind: PlanUpgradeKind::Replaced {
                original: Some(original),
                installed,
            },
            rewritten,
        }))
    }

    /// Migrate snapshots in one transaction, independent of the UI listing budget.
    /// A primary-key seek finishes each read before updating that row. The
    /// connection's SQLite value limit bounds each snapshot in both directions.
    pub fn upgrade_each_plan(
        &mut self,
        schema_version: i32,
        mut upgrade: impl FnMut(i64, &str) -> Result<Option<String>>,
    ) -> Result<usize> {
        let started = Instant::now();
        check_plan_version(schema_version.into())?;
        let tx = self.conn.transaction()?;
        let mut rewritten = 0;
        {
            let mut read = tx.prepare(
                "SELECT id, snapshot_json, schema_version, updated_at FROM dive_plans WHERE id >= ?1 ORDER BY id LIMIT 1",
            )?;
            let mut write = tx.prepare(
                "UPDATE dive_plans SET schema_version = ?3, snapshot_json = ?4 WHERE id = ?1 AND updated_at = ?2",
            )?;
            let mut next = i64::MIN;
            loop {
                anyhow::ensure!(
                    started.elapsed() < DEADLINE,
                    "Upgrading dive plans took too long"
                );
                let mut rows = read.query([next])?;
                let Some(row) = rows.next()? else {
                    break;
                };
                let id = row.get(0)?;
                check_plan_version(row.get(2)?)?;
                let updated_at: String = row.get(3)?;
                let replacement = match row.get_ref(1)?.as_str() {
                    Ok(json) => upgrade(id, json)?,
                    Err(error) => {
                        tracing::warn!(plan = id, %error, "Skipping unreadable dive plan snapshot");
                        None
                    }
                };
                drop(rows);
                if let Some(json) = replacement {
                    let changed =
                        write.execute(rusqlite::params![id, updated_at, schema_version, json])?;
                    anyhow::ensure!(changed == 1, "Dive plan {id} changed during upgrade");
                    rewritten += changed;
                }
                let Some(after) = id.checked_add(1) else {
                    break;
                };
                next = after;
            }
        }
        let deadline = DEADLINE;
        #[cfg(feature = "test-support")]
        let deadline = if EXPIRE_UPGRADE_AT_COMMIT.take() {
            Duration::ZERO
        } else {
            deadline
        };
        anyhow::ensure!(
            started.elapsed() < deadline,
            "Upgrading dive plans took too long"
        );
        tx.commit()?;
        Ok(rewritten)
    }

    /// One plan's full row (with snapshot), or `None` if `id` is unknown.
    pub fn get(&self, id: i64) -> Result<Option<PlnxRow>> {
        if stored_definition(&self.conn, "dive_plans")?.is_none() {
            return Ok(None);
        }
        let mut stmt = self.conn.prepare(
            "SELECT id, name, created_at, updated_at, snapshot_json, schema_version FROM dive_plans WHERE id = ?1")?;
        let mut rows = stmt.query([id])?;
        let Some(row) = rows.next()? else {
            return Ok(None);
        };
        check_plan_version(row.get(5)?)?;
        Ok(Some(PlnxRow {
            meta: PlnxMeta {
                id: row.get(0)?,
                name: row.get(1)?,
                created_at: row.get(2)?,
                updated_at: row.get(3)?,
            },
            snapshot_json: row.get(4)?,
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
        check_plan_version(schema_version.into())?;
        let inserted = self.conn.execute(
            "INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
             SELECT ?1, ?2, ?2, ?3, ?4
             WHERE NOT EXISTS (SELECT 1 FROM dive_plans LIMIT 1 OFFSET ?5)",
            rusqlite::params![
                name,
                now,
                schema_version,
                snapshot_json,
                i64::try_from(MAX_LIST_ROWS - 1)?
            ],
        )?;
        anyhow::ensure!(inserted == 1, "Too many dive plans (limit {MAX_LIST_ROWS})");
        let id = self.conn.last_insert_rowid();
        Ok(PlnxMeta {
            id,
            name: name.to_string(),
            created_at: now.to_string(),
            updated_at: now.to_string(),
        })
    }

    /// Update an existing plan's name + snapshot, bumping updated_at. Returns the
    /// refreshed metadata, or `None` if `id` is unknown.
    pub fn update(
        &self,
        id: i64,
        name: &str,
        now: &str,
        schema_version: i32,
        snapshot_json: &str,
    ) -> Result<Option<PlnxMeta>> {
        check_plan_version(schema_version.into())?;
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
                crate::models::DIVE_PLAN_SCHEMA_VERSION
            ],
        )?;
        if changed == 0 {
            self.get(id)?;
            return Ok(None);
        }
        Ok(self.get(id)?.map(|row| row.meta))
    }

    /// Delete a plan; `true` if a row was removed.
    pub fn delete(&self, id: i64) -> Result<bool> {
        let removed = self.conn.execute(
            "DELETE FROM dive_plans WHERE id = ?1 AND schema_version <= ?2",
            rusqlite::params![id, crate::models::DIVE_PLAN_SCHEMA_VERSION],
        )?;
        if removed == 0 {
            self.get(id)?;
        }
        Ok(removed > 0)
    }
}

#[cfg(feature = "test-support")]
thread_local! {
    /// Expire the next plan migration on this thread after all its row updates.
    pub static EXPIRE_UPGRADE_AT_COMMIT: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// The longest value a plan file may hold; a plan is a few kilobytes.
const MAX_VALUE_BYTES: i32 = 64 * 1024 * 1024;

/// How long the statements of one command may run in all.
const DEADLINE: Duration = Duration::from_mins(1);

impl PlnxStore {
    fn open_bounded_read_only(path: &Path, cap: u64) -> Result<Self> {
        check_file_size(path, cap)?;
        // Reading a file with a journal or a WAL in place would fail, or make
        // SQLite write beside it. A copy can be settled.
        let copy = if stands_alone(path)? {
            None
        } else {
            let copy = PrivateCopy::of_plans(path, cap).map_err(anyhow::Error::msg)?;
            legacy_settle::settle_with_deadline(&copy.path(), DEADLINE, cap)?;
            check_file_size(&copy.path(), cap)?;
            Some(copy)
        };
        let read = copy
            .as_ref()
            .map_or_else(|| path.to_path_buf(), PrivateCopy::path);
        let mut conn = open_connection(
            &read,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )?;
        check_schema(&mut conn)?;
        check_version(&conn, path)?;
        check_table_definitions(&conn)?;
        Ok(Self { conn, _copy: copy })
    }

    fn check_plans(&self, check_plan: impl Fn(&str) -> Result<()>) -> Result<()> {
        let started = Instant::now();
        let mut query = self
            .conn
            .prepare("SELECT snapshot_json, schema_version FROM dive_plans")?;
        let mut rows = query.query([])?;
        let mut count = 0;
        while let Some(row) = rows.next()? {
            anyhow::ensure!(
                count < MAX_LIST_ROWS,
                "Too many dive plans (limit {MAX_LIST_ROWS})"
            );
            count += 1;
            check_plan_version(row.get(1)?)?;
            check_plan(row.get_ref(0)?.as_str()?)?;
            anyhow::ensure!(
                started.elapsed() < DEADLINE,
                "Checking dive plans took too long"
            );
        }
        Ok(())
    }

    fn can_move(&self, owner: &PlanOwner) -> Result<bool> {
        if let Some(stored) = self.owner()? {
            return Ok(stored.matches(owner));
        }
        // A new project would adopt unstamped plans, even after its ids changed.
        anyhow::ensure!(
            !self.has_plans()?,
            "The dive-plan file contains plans with no project identity"
        );
        Ok(false)
    }
}

fn has_plans_conn(conn: &Connection) -> Result<bool> {
    if stored_definition(conn, "dive_plans")?.is_none() {
        return Ok(false);
    }
    Ok(
        conn.query_row("SELECT EXISTS(SELECT 1 FROM dive_plans)", [], |row| {
            row.get(0)
        })?,
    )
}

fn has_project_id(conn: &Connection) -> Result<bool> {
    Ok(stored_definition(conn, "plnx_meta")?.is_some_and(|sql| same_sql(&sql, META_WITH_ID)))
}

fn check_owner(conn: &Connection, expected: Option<&PlanOwner>) -> Result<()> {
    if let Some(expected) = expected {
        match read_owner(conn)? {
            Some(stored) => anyhow::ensure!(
                stored.matches(expected),
                "These dive plans belong to a different project."
            ),
            None => anyhow::ensure!(
                !has_plans_conn(conn)?,
                "The dive-plan file contains plans with no project identity."
            ),
        }
    }
    Ok(())
}

fn read_owner(conn: &Connection) -> Result<Option<PlanOwner>> {
    if stored_definition(conn, "plnx_meta")?.is_none() {
        return Ok(None);
    }
    let sql = if has_project_id(conn)? {
        "SELECT project_created_at, project_id FROM plnx_meta WHERE id = 1"
    } else {
        "SELECT project_created_at, NULL FROM plnx_meta WHERE id = 1"
    };
    Ok(conn
        .query_row(sql, [], |row| {
            let created_at: Option<String> = row.get(0)?;
            let project_id: Option<String> = row.get(1)?;
            Ok(
                (created_at.is_some() || project_id.is_some()).then(|| PlanOwner {
                    project_id,
                    created_at: created_at.unwrap_or_default(),
                }),
            )
        })
        .optional()?
        .flatten())
}

fn open_connection(path: &Path, flags: OpenFlags) -> Result<Connection> {
    // SQLite's NOFOLLOW checks every component. Resolve directory links
    // such as /tmp on macOS, leaving the plan file itself unresolved.
    #[cfg(unix)]
    let path = {
        let parent = path
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        parent
            .canonicalize()?
            .join(path.file_name().context("Missing dive-plan file name")?)
    };
    Connection::open_with_flags(path, flags | OpenFlags::SQLITE_OPEN_NOFOLLOW)
        .context("Failed to open dive-plan file")
}

fn check_sidecars(path: &Path) -> Result<()> {
    for suffix in ALL_SIDECARS {
        let sidecar = legacy_settle::sidecar_of(path, suffix);
        if !is_absent(&sidecar) {
            anyhow::ensure!(
                std::fs::symlink_metadata(&sidecar)?.is_file(),
                "The dive-plan recovery file {} must be a regular file",
                sidecar.display()
            );
        }
    }
    Ok(())
}

fn has_sqlite_header(path: &Path) -> Result<bool> {
    let mut header = Vec::with_capacity(16);
    super::open_regular_nofollow(path)
        .and_then(|(file, _)| file.take(16).read_to_end(&mut header))
        .context("Failed to read dive-plan file")?;
    Ok(header.as_slice() == super::stalx_v2::SQLITE_MAGIC)
}

fn backup_non_sqlite_sidecars(
    path: &Path,
    copy: &PrivateCopy,
    backup: &Path,
    backed_up: &mut Vec<PathBuf>,
) -> Result<()> {
    for suffix in copy.snapshot_sidecar_suffixes() {
        let original = legacy_settle::sidecar_of(path, suffix);
        let source_path = if suffix == "-shm" {
            original.clone()
        } else {
            legacy_settle::sidecar_of(&copy.path(), suffix)
        };
        let (file, _) = super::open_regular_nofollow(&source_path)?;
        let staged = super::recovery::stage_backup(&original, file, true)?;
        let target = legacy_settle::sidecar_of(backup, suffix);
        match std::fs::hard_link(&staged, &target) {
            Ok(()) => drop(staged),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                anyhow::bail!("A backup sidecar already exists at {}", target.display());
            }
            Err(_) => staged.persist_noclobber(&target).map_err(|e| e.error)?,
        }
        sync_parent(&target);
        backed_up.push(target);
    }
    Ok(())
}

fn is_unsupported_link_error(error: &std::io::Error) -> bool {
    if error.kind() == std::io::ErrorKind::Unsupported {
        return true;
    }
    #[cfg(unix)]
    {
        // FAT/exFAT and some network volumes report EPERM (distinct from EACCES)
        // when hard links are not supported.
        error.raw_os_error().is_some_and(|code| {
            code == libc::ENOTSUP || code == libc::EOPNOTSUPP || code == libc::EPERM
        })
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn restore_name(path: &Path, backup: &Path, linked: std::io::Result<()>) -> std::io::Result<()> {
    match linked {
        Ok(()) => {
            let _ = std::fs::remove_file(backup);
            Ok(())
        }
        // Some volumes do not support hard links. Recheck the destination
        // without following links before falling back to a same-directory move.
        Err(error) if is_unsupported_link_error(&error) && is_absent(path) => {
            std::fs::rename(backup, path)
        }
        Err(error) => Err(error),
    }
}

fn remove_sidecars_or_restore(
    path: &Path,
    backup: &Path,
    sidecars: impl Iterator<Item = PathBuf>,
) -> Result<()> {
    for sidecar in sidecars {
        if let Err(error) = std::fs::remove_file(&sidecar) {
            if error.kind() == std::io::ErrorKind::NotFound {
                continue;
            }
            PlnxStore::rollback_backup(path, backup).with_context(|| {
                format!(
                    "Could not remove {} ({error}) or restore the dive plans. The backup is at {}",
                    sidecar.display(),
                    backup.display()
                )
            })?;
            return Err(error).with_context(|| {
                format!(
                    "Could not remove {}. The dive-plan file was restored",
                    sidecar.display()
                )
            });
        }
    }
    Ok(())
}

fn check_file_size(path: &Path, cap: u64) -> Result<()> {
    let metadata = std::fs::symlink_metadata(path).context("Failed to inspect dive-plan file")?;
    anyhow::ensure!(
        metadata.is_file(),
        "The dive-plan file must be a regular file"
    );
    anyhow::ensure!(
        metadata.len() <= cap,
        "The dive-plan file is too large (limit {} MiB)",
        cap / (1024 * 1024)
    );
    Ok(())
}

/// Bound what reading the file may cost, then refuse a schema that could run
/// SQL the file chose. A new (empty) file passes.
fn check_schema(conn: &mut Connection) -> Result<()> {
    bound(conn, MAX_VALUE_BYTES, DEADLINE)?;
    // Two overlapping commands each open their own connection; wait briefly for
    // the lock instead of surfacing an immediate SQLITE_BUSY.
    conn.busy_timeout(Duration::from_secs(5))?;
    SchemaVerdict::of(conn).into_result()
}

/// Whether the file is all there is of the database: nothing SQLite reads or
/// makes is beside it, and it is not in WAL mode (its two format bytes).
fn stands_alone(path: &Path) -> Result<bool> {
    if !sidecars_absent(path) {
        return Ok(false);
    }
    let mut header = Vec::new();
    super::open_regular_nofollow(path)
        .and_then(|(file, _)| file.take(20).read_to_end(&mut header))
        .context("Failed to read dive-plan file")?;
    Ok(header.len() < 20 || (header[18] != 2 && header[19] != 2))
}

/// Refuse a newer Stalagmight's file, before this build's version is stamped
/// over it.
fn check_version(conn: &Connection, path: &Path) -> Result<()> {
    let stored: i32 = conn.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if stored > PLNX_SCHEMA_VERSION {
        return Err(anyhow::Error::new(crate::models::NewerSchema {
            file: path
                .file_name()
                .map(|name| name.to_string_lossy().into_owned())
                .unwrap_or_default(),
            found: stored,
            supported: PLNX_SCHEMA_VERSION,
        }));
    }
    Ok(())
}

/// Refuse a file whose own `dive_plans` or `plnx_meta` is not the app's. The
/// schema check lets through constraints that run no SQL but still decide what
/// a save keeps (`UNIQUE ON CONFLICT REPLACE` drops the other plans).
fn check_table_definitions(conn: &Connection) -> Result<()> {
    for (name, create) in PLNX_TABLES {
        let changed = stored_definition(conn, name)?.is_some_and(|sql| {
            !(same_sql(&sql, create) || name == "plnx_meta" && same_sql(&sql, META_WITH_ID))
        });
        if changed {
            return Err(anyhow::Error::new(RefusedSchemaObject {
                what: "an altered table",
                name: name.to_owned(),
            }));
        }
    }
    // Neither table needs a separate index. Even an ordinary UNIQUE index
    // can change which plans the store accepts under an unchanged table SQL.
    let index = conn
        .query_row(
            "SELECT name FROM sqlite_master WHERE type = 'index' AND sql IS NOT NULL LIMIT 1",
            [],
            |row| row.get::<_, String>(0),
        )
        .optional()?;
    if let Some(name) = index {
        return Err(anyhow::Error::new(RefusedSchemaObject {
            what: "an unexpected index",
            name,
        }));
    }
    Ok(())
}

/// The `CREATE` text the file stores for the table `name` (any case, as SQLite
/// resolves it), or `None` when it has no such table.
fn stored_definition(conn: &Connection, name: &str) -> Result<Option<String>> {
    match conn.query_row(
        "SELECT sql FROM sqlite_master WHERE name = ?1 COLLATE NOCASE",
        [name],
        |row| row.get::<_, Option<String>>(0),
    ) {
        Ok(sql) => Ok(Some(sql.unwrap_or_default())),
        Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
        Err(e) => Err(e.into()),
    }
}

/// The same SQL text, whatever its whitespace.
fn same_sql(a: &str, b: &str) -> bool {
    let words = |sql: &str| -> String {
        sql.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .replace(" ,", ",")
            .replace(" )", ")")
    };
    words(a) == words(b)
}

#[cfg(test)]
mod tests {
    #![expect(
        clippy::unwrap_used,
        clippy::panic,
        reason = "tests build from known-valid literals; a failed unwrap should fail the test"
    )]
    use super::*;

    fn owner(created_at: &str) -> PlanOwner {
        PlanOwner {
            project_id: None,
            created_at: created_at.into(),
        }
    }

    #[test]
    fn an_absent_plan_file_cannot_inherit_recovery_files() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("missing.plnx");
        for suffix in ALL_SIDECARS {
            let sidecar = legacy_settle::sidecar_of(&path, suffix);
            std::fs::write(&sidecar, b"keep").unwrap();
            let error = PlnxStore::open(&path).err().unwrap();
            let message = error.to_string();
            assert!(message.contains("Move the recovery file"), "{message}");
            assert!(
                message.contains(&format!("missing.plnx{suffix}")),
                "{message}"
            );
            assert!(!path.exists());
            assert_eq!(std::fs::read(&sidecar).unwrap(), b"keep");
            std::fs::remove_file(sidecar).unwrap();
        }
    }

    #[test]
    fn oversized_files_are_refused_before_sqlite_or_a_private_copy() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("large.plnx");
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_PLNX_FILE_BYTES + 1)
            .unwrap();
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        for with_journal in [false, true] {
            if with_journal {
                std::fs::write(&journal, b"unchanged").unwrap();
            }
            for result in [
                PlnxStore::open(&path).map(drop),
                PlnxStore::probe_stored_project_created_at(&path).map(drop),
            ] {
                let error = result.unwrap_err();
                assert!(error.to_string().contains("too large"), "{error}");
            }
            assert_eq!(
                std::fs::metadata(&path).unwrap().len(),
                MAX_PLNX_FILE_BYTES + 1
            );
        }
        assert_eq!(std::fs::read(&journal).unwrap(), b"unchanged");
    }

    #[test]
    fn a_full_plan_database_still_has_room_to_roll_back() {
        let (_dir, path) = tampered("");
        interrupt_a_write(&path);
        let cap = std::fs::metadata(&path).unwrap().len();
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        let size = std::fs::metadata(&journal).unwrap().len();
        assert!(size > 0 && size <= cap);
        let vetted = PlnxStore::open_bounded_read_only(&path, cap).unwrap();
        let name: String = vetted
            .conn
            .query_row("SELECT name FROM dive_plans", [], |row| row.get(0))
            .unwrap();
        assert_eq!(name, "Kept");
        assert_eq!(std::fs::metadata(&journal).unwrap().len(), size);
        std::fs::File::create(legacy_settle::sidecar_of(&path, "-wal"))
            .unwrap()
            .set_len(cap - size + 1)
            .unwrap();
        assert!(PlnxStore::open_bounded_read_only(&path, cap).is_err());
    }

    #[test]
    fn sidecars_share_a_separate_dive_plan_recovery_limit() {
        let (_dir, path) = tampered("");
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        std::fs::File::create(&journal)
            .unwrap()
            .set_len(MAX_PLNX_FILE_BYTES + 1)
            .unwrap();
        let error = PlnxStore::open(&path).err().unwrap();
        assert!(error.to_string().contains("larger than"), "{error}");
        assert_eq!(
            std::fs::metadata(&journal).unwrap().len(),
            MAX_PLNX_FILE_BYTES + 1
        );
    }

    #[test]
    fn listing_and_saving_respect_the_row_limit() {
        let store = PlnxStore::in_memory().unwrap();
        store
            .conn
            .execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?1)
             INSERT INTO dive_plans SELECT i, 'Plan', 'a', 'b', 1, '{}' FROM n",
                [i64::try_from(MAX_LIST_ROWS).unwrap()],
            )
            .unwrap();
        let plans = store.list().unwrap();
        assert_eq!(plans.len(), MAX_LIST_ROWS);
        assert_eq!(plans[0].id, i64::try_from(MAX_LIST_ROWS).unwrap());
        assert!(store.insert("Extra", "today", 1, "{}").is_err());
        assert_eq!(store.list().unwrap().len(), MAX_LIST_ROWS);
        store
            .conn
            .execute(
                "INSERT INTO dive_plans VALUES (NULL, 'Extra', 'a', 'b', 1, '{}')",
                [],
            )
            .unwrap();
        let error = store.list().err().unwrap();
        assert!(error.to_string().contains("Too many dive plans"), "{error}");
    }

    #[test]
    fn restoring_a_backup_refuses_the_first_row_beyond_the_listing_limit() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cave.plnx");
        let backup = dir.path().join("cave.plnx.backup");
        let store = PlnxStore::open(&backup).unwrap();
        store.ensure_identity("owner", "Cave").unwrap();
        store
            .conn
            .execute(
                "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < ?1)
             INSERT INTO dive_plans SELECT i, 'Plan', 'a', 'b', 1, '{}' FROM n",
                [i64::try_from(MAX_LIST_ROWS + 1).unwrap()],
            )
            .unwrap();
        drop(store);
        let before = std::fs::read(&backup).unwrap();
        let checked = std::cell::Cell::new(0);
        let error = PlnxStore::restore_backup(&path, &backup, &owner("owner"), |_| {
            checked.set(checked.get() + 1);
            Ok(())
        })
        .unwrap_err();
        assert!(error.to_string().contains("Too many dive plans"), "{error}");
        assert_eq!(checked.get(), MAX_LIST_ROWS);
        assert!(!path.exists());
        assert_eq!(std::fs::read(&backup).unwrap(), before);
    }

    #[test]
    fn snapshot_upgrades_cover_sparse_ids_and_roll_back_together() {
        let mut store = PlnxStore::in_memory().unwrap();
        let ids = [i64::MIN, 42, i64::MAX];
        for id in ids {
            store
                .conn
                .execute(
                    "INSERT INTO dive_plans VALUES (?1, 'Plan', 'a', 'b', 1, 'old')",
                    [id],
                )
                .unwrap();
        }
        let result = store.upgrade_each_plan(2, |id, _| {
            anyhow::ensure!(id != i64::MAX, "last plan failed");
            Ok(Some("new".to_owned()))
        });
        assert!(result.is_err());
        let mut seen = Vec::new();
        let count = store
            .upgrade_each_plan(2, |id, snapshot| {
                assert_eq!(snapshot, "old");
                seen.push(id);
                Ok((id != 42).then(|| "new".to_owned()))
            })
            .unwrap();
        assert_eq!(seen, ids);
        assert_eq!(count, 2);
        assert_eq!(store.get(42).unwrap().unwrap().snapshot_json, "old");
        assert_eq!(store.get(i64::MAX).unwrap().unwrap().snapshot_json, "new");
    }

    #[test]
    fn list_budget_counts_all_text_across_rows_and_stops_at_the_deadline() {
        let store = PlnxStore::in_memory().unwrap();
        let name = "n".repeat(MAX_LIST_BYTES / 2 - 2);
        store.insert(&name, "a", 1, "{}").unwrap();
        store.insert(&name, "b", 1, "{}").unwrap();
        assert_eq!(store.list().unwrap().len(), 2);
        assert!(store.list_with_deadline(Duration::ZERO).is_err());
        store
            .conn
            .execute("UPDATE dive_plans SET created_at = 'ab' WHERE id = 1", [])
            .unwrap();
        let error = store.list().err().unwrap();
        assert!(
            error.to_string().contains("metadata is too large"),
            "{error}"
        );
    }

    #[test]
    fn a_newer_snapshot_cannot_be_read_replaced_or_upgraded() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plans.plnx");
        let mut store = PlnxStore::open(&path).unwrap();
        let id = store.insert("Future", "now", 2, "{}").unwrap().id;
        store
            .conn
            .execute("UPDATE dive_plans SET schema_version = 3", [])
            .unwrap();
        for result in [
            store.list().map(drop),
            store.get(id).map(drop),
            store.update(id, "changed", "later", 2, "changed").map(drop),
            store.delete(id).map(drop),
            store
                .upgrade_each_plan(2, |_, _| Ok(Some("changed".into())))
                .map(drop),
            PlnxStore::open_read_only(&path)
                .unwrap()
                .check_plans(|_| Ok(())),
        ] {
            let error = result.unwrap_err().to_string();
            assert!(error.contains("newer") && error.contains('3'), "{error}");
        }
        let row: (i64, String) = store
            .conn
            .query_row(
                "SELECT schema_version, snapshot_json FROM dive_plans",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        assert_eq!(row, (3, "{}".to_owned()));
    }

    #[test]
    fn concurrent_plan_edits_survive_an_upgrade_attempt() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("plans.plnx");
        let mut store = PlnxStore::open(&path).unwrap();
        store
            .conn
            .pragma_update(None, "journal_mode", "WAL")
            .unwrap();
        let id = store.insert("Dive", "first", 1, "{}").unwrap().id;
        let editor = Connection::open(&path).unwrap();
        let result = store.upgrade_each_plan(2, |_, _| {
            editor.execute(
                "UPDATE dive_plans SET updated_at='edited', snapshot_json='edited' WHERE id=?1",
                [id],
            )?;
            Ok(Some("upgraded".into()))
        });
        assert!(result.is_err());
        assert_eq!(store.get(id).unwrap().unwrap().snapshot_json, "edited");
    }

    #[test]
    fn a_refused_write_does_not_migrate_a_foreign_v1_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("foreign.plnx");
        let conn = Connection::open(&path).unwrap();
        for (_, sql) in PLNX_TABLES {
            conn.execute_batch(sql).unwrap();
        }
        conn.execute_batch(
            "PRAGMA user_version=1;
             INSERT INTO plnx_meta (id, project_created_at) VALUES (1, '2026-01-01T00:00:00Z')",
        )
        .unwrap();
        drop(conn);
        let before = std::fs::read(&path).unwrap();
        let expected = owner("2026-02-01T00:00:00Z");
        let err = PlnxStore::open_for_owner(&path, &expected).err().unwrap();
        assert!(err.to_string().contains("different project"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(!has_project_id(&Connection::open(&path).unwrap()).unwrap());
    }

    #[test]
    fn read_only_open_does_not_migrate_or_stamp_an_older_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("old.plnx");
        {
            let conn = Connection::open(&path).unwrap();
            for (_, sql) in PLNX_TABLES {
                conn.execute_batch(sql).unwrap();
            }
            conn.execute_batch("INSERT INTO dive_plans VALUES (1,'Dive','a','b',1,'{}');
                INSERT INTO plnx_meta (id, project_created_at) VALUES (1, '2026-01-01T00:00:00.100Z')").unwrap();
        }
        let before = std::fs::read(&path).unwrap();
        let permissions = std::fs::metadata(&path).unwrap().permissions();
        let mut read_only = permissions.clone();
        read_only.set_readonly(true);
        std::fs::set_permissions(&path, read_only).unwrap();
        let expected = PlanOwner {
            project_id: Some("new-id".into()),
            created_at: "2026-01-01T00:00:00.1+00:00".into(),
        };
        {
            let store = PlnxStore::open_read_only(&path).unwrap();
            assert!(store.owner().unwrap().unwrap().matches(&expected));
            assert_eq!(store.list().unwrap().len(), 1);
            assert_eq!(store.get(1).unwrap().unwrap().meta.name, "Dive");
            assert!(store.insert("Other", "now", 2, "{}").is_err());
        }
        assert_eq!(std::fs::read(&path).unwrap(), before);
        std::fs::set_permissions(&path, permissions).unwrap();
        for _ in 0..2 {
            let store = PlnxStore::open(&path).unwrap();
            store.bind_owner(&expected, "Survey").unwrap();
            let stamped = store.owner().unwrap().unwrap();
            assert_eq!(stamped.project_id, expected.project_id);
            assert!(!stamped.matches(&PlanOwner {
                project_id: Some("different".into()),
                ..expected.clone()
            }));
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

        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path).unwrap(),
            None
        );
        assert!(!path.exists(), "the probe creates nothing");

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
        let empty = PlnxStore::open_read_only(&path).unwrap();
        assert!(empty.list().unwrap().is_empty());
        assert!(empty.get(1).unwrap().is_none());
        drop(empty);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 0);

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

    #[test]
    fn a_copy_holds_every_plan_and_never_replaces_a_file() {
        let dir = tempfile::tempdir().unwrap();
        let store = PlnxStore::open(&dir.path().join("from.plnx")).unwrap();
        store
            .ensure_identity("2026-01-01T00:00:00Z", "Synthetic")
            .unwrap();
        store
            .insert("Dive A", "2026-01-01T00:00:00Z", 1, "{}")
            .unwrap();
        let to = dir.path().join("to.plnx");
        store.copy_to(&to).unwrap();
        let copy = PlnxStore::open(&to).unwrap();
        assert_eq!(copy.list().unwrap().len(), 1);
        assert_eq!(
            copy.stored_project_created_at().unwrap().as_deref(),
            Some("2026-01-01T00:00:00Z")
        );
        drop(copy);

        // Plans that appeared there meanwhile are someone's work.
        let theirs = b"somebody else's plans".to_vec();
        std::fs::write(&to, &theirs).unwrap();
        assert!(store.copy_to(&to).is_err());
        assert_eq!(std::fs::read(&to).unwrap(), theirs);
        assert_eq!(
            std::fs::read_dir(dir.path()).unwrap().count(),
            2,
            "nothing staged is left beside them"
        );
    }

    #[test]
    fn a_copy_refuses_a_destination_with_a_journal_directory() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("copy.plnx");
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        std::fs::create_dir(&journal).unwrap();
        let store = PlnxStore::in_memory().unwrap();
        assert!(store.copy_to(&path).is_err());
        assert!(!path.exists());
        assert!(journal.is_dir());
    }

    #[test]
    fn previous_backup_prefers_modification_time_then_higher_number() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cave.plnx");
        let save = || {
            PlnxStore::open(&path)
                .unwrap()
                .ensure_identity("owner", "Cave")
                .unwrap();
            PlnxStore::move_owned_to_backup(&path, &owner("owner"))
                .unwrap()
                .unwrap()
        };
        let first = save();
        let second = save();
        let time = std::time::UNIX_EPOCH + Duration::from_secs(1_700_000_000);
        let stamp = |path: &Path, time| {
            std::fs::File::options()
                .write(true)
                .open(path)
                .unwrap()
                .set_modified(time)
                .unwrap();
        };
        stamp(&first, time);
        stamp(&second, time);
        assert_eq!(
            PlnxStore::previous_backup(&path, &owner("owner")),
            Some(second)
        );
        stamp(&first, time + Duration::from_mins(1));
        assert_eq!(
            PlnxStore::previous_backup(&path, &owner("owner")),
            Some(first)
        );
    }

    #[test]
    fn backup_skips_names_with_existing_recovery_files() {
        let (dir, path) = tampered("");
        for (candidate, suffix) in
            super::super::recovery::numbered_backup_paths(&path).zip(ALL_SIDECARS)
        {
            std::fs::write(legacy_settle::sidecar_of(&candidate, suffix), b"keep").unwrap();
        }
        let backup = PlnxStore::move_owned_to_backup(&path, &owner("2026-01-01T00:00:00Z"))
            .unwrap()
            .unwrap();
        assert_eq!(backup, dir.path().join("cave.plnx.backup.3"));
        for (candidate, suffix) in
            super::super::recovery::numbered_backup_paths(&path).zip(ALL_SIDECARS)
        {
            assert!(!candidate.exists());
            assert_eq!(
                std::fs::read(legacy_settle::sidecar_of(&candidate, suffix)).unwrap(),
                b"keep"
            );
        }
    }

    #[test]
    fn a_plan_snapshot_detects_a_new_or_changed_shared_memory_index() {
        let (_dir, path) = tampered("");
        let shm = legacy_settle::sidecar_of(&path, "-shm");
        let copy = PrivateCopy::of_plans(&path, MAX_PLNX_FILE_BYTES).unwrap();
        std::fs::write(&shm, b"one").unwrap();
        assert!(!copy.source_unchanged());
        assert!(!copy.snapshot_sidecars().any(|p| p == shm));
        let copy = PrivateCopy::of_plans(&path, MAX_PLNX_FILE_BYTES).unwrap();
        assert!(copy.source_unchanged());
        assert!(copy.snapshot_sidecars().any(|p| p == shm));
        std::fs::write(&shm, b"two").unwrap();
        assert!(!copy.source_unchanged());
    }

    #[test]
    fn live_open_checks_the_hot_journal_before_reading_the_schema() {
        let (_dir, path) = tampered("");
        interrupt_a_write(&path);
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        let mut hot = std::fs::read(&journal).unwrap();
        let size = u32::from_be_bytes(hot[24..28].try_into().unwrap());
        let pages = u32::try_from(MAX_PLNX_FILE_BYTES / u64::from(size)).unwrap() + 1;
        hot[16..20].copy_from_slice(&pages.to_be_bytes());
        std::fs::write(&journal, &hot).unwrap();
        let main = std::fs::read(&path).unwrap();
        let error = PlnxStore::open_live(&path, None).err().unwrap();
        assert!(
            error.to_string().contains("rollback database is too large"),
            "{error}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), main);
        assert_eq!(std::fs::read(&journal).unwrap(), hot);
    }

    #[test]
    fn upgrade_refuses_a_foreign_wal_owner_without_checkpointing() {
        let (_dir, path) = tampered("");
        let wal = legacy_settle::sidecar_of(&path, "-wal");
        let conn = Connection::open(&path).unwrap();
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             UPDATE plnx_meta SET project_created_at = 'wal-owner';",
        )
        .unwrap();
        drop(conn);
        let main = std::fs::read(&path).unwrap();
        let frames = std::fs::read(&wal).unwrap();
        assert!(!frames.is_empty());
        let result =
            PlnxStore::upgrade_for_save(&path, &owner("2026-01-01T00:00:00Z"), None, 2, |_, _| {
                Ok(None)
            });
        assert!(result.is_err());
        assert_eq!(std::fs::read(&path).unwrap(), main);
        assert_eq!(std::fs::read(&wal).unwrap(), frames);
    }

    #[test]
    fn rejecting_a_newer_wal_does_not_checkpoint_it_on_close() {
        let (_dir, path) = tampered("");
        let wal = legacy_settle::sidecar_of(&path, "-wal");
        let conn = Connection::open(&path).unwrap();
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, true)
            .unwrap();
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA user_version = 2;")
            .unwrap();
        drop(conn);
        let main = std::fs::read(&path).unwrap();
        let frames = std::fs::read(&wal).unwrap();
        assert!(!frames.is_empty());
        // Also simulate the WAL changing between vetting and the live open.
        for opened in [PlnxStore::open(&path), PlnxStore::open_live(&path, None)] {
            let err = opened.err().unwrap();
            assert!(err.is::<crate::models::NewerSchema>(), "{err:#}");
            assert_eq!(std::fs::read(&path).unwrap(), main);
            assert_eq!(std::fs::read(&wal).unwrap(), frames);
        }
    }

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
            err.downcast_ref::<crate::models::NewerSchema>(),
            Some(&crate::models::NewerSchema {
                file: "cave.plnx".to_owned(),
                found: PLNX_SCHEMA_VERSION + 1,
                supported: PLNX_SCHEMA_VERSION,
            }),
            "{err:#}"
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
        let probe = PlnxStore::probe_stored_project_created_at(&path).unwrap_err();
        assert_eq!(
            probe.downcast_ref::<crate::models::NewerSchema>(),
            err.downcast_ref()
        );
        assert_eq!(std::fs::read(&path).unwrap(), before);
    }

    #[test]
    fn stands_alone_treats_half_wal_headers_as_wal_mode() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("header.plnx");
        for (bytes, expected) in [
            ([1u8, 1], true),
            ([2, 2], false),
            ([1, 2], false),
            ([2, 1], false),
        ] {
            let mut header = [0u8; 20];
            header[..16].copy_from_slice(super::super::stalx_v2::SQLITE_MAGIC);
            header[18] = bytes[0];
            header[19] = bytes[1];
            std::fs::write(&path, header).unwrap();
            assert_eq!(
                stands_alone(&path).unwrap(),
                expected,
                "format bytes {bytes:?}"
            );
        }
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_symlink_without_initializing_its_target() {
        let dir = tempfile::TempDir::new().unwrap();
        let target = dir.path().join("target");
        let link = dir.path().join("cave.plnx");
        std::fs::write(&target, []).unwrap();
        std::os::unix::fs::symlink(&target, &link).unwrap();
        assert!(open_connection(&link, OpenFlags::default()).is_err());
        assert!(stands_alone(&link).is_err());
        assert!(PlnxStore::probe_stored_project_created_at(&link).is_err());
        assert!(PlnxStore::open(&link).is_err());
        assert!(std::fs::read(&target).unwrap().is_empty());
        std::fs::remove_file(&target).unwrap();
        assert!(PlnxStore::open(&link).is_err());
        assert!(!target.exists());
    }

    #[cfg(unix)]
    #[test]
    fn a_plan_file_can_be_in_a_linked_directory() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().join("real");
        let link = dir.path().join("link");
        std::fs::create_dir(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let path = link.join("cave.plnx");
        PlnxStore::open(&path)
            .unwrap()
            .ensure_identity("owner", "Cave")
            .unwrap();
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path)
                .unwrap()
                .as_deref(),
            Some("owner")
        );
    }

    /// A plan file as the app writes it, with one plan, then changed by `sql`
    /// the way another program could. Returns its folder and path.
    fn tampered(sql: &str) -> (tempfile::TempDir, PathBuf) {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("cave.plnx");
        let store = PlnxStore::open(&path).unwrap();
        store
            .ensure_identity("2026-01-01T00:00:00Z", "Cave")
            .unwrap();
        store
            .insert("Kept", "2026-01-01T00:00:00Z", 1, r#"{"a":1}"#)
            .unwrap();
        drop(store);
        Connection::open(&path).unwrap().execute_batch(sql).unwrap();
        (dir, path)
    }

    fn refused(result: Result<()>) -> Option<&'static str> {
        result.err().and_then(|e| {
            e.chain()
                .find_map(|cause| cause.downcast_ref::<RefusedSchemaObject>())
                .map(|refused| refused.what)
        })
    }

    /// A view that never finishes, under the name of one of the app's tables.
    fn endless_view(table: &str, columns: &str) -> String {
        format!(
            "DROP TABLE {table};
             CREATE VIEW {table} AS WITH RECURSIVE c(x) AS
               (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT {columns} FROM c;"
        )
    }

    /// Both openers refuse every schema that could run SQL the file chose, at
    /// once (the endless views prove nothing was evaluated), and leave the file
    /// and its folder as they were. Injection: open with a bare
    /// `Connection::open` and the trigger case saves over the other plan.
    #[test]
    fn a_plan_file_that_could_run_its_own_sql_is_refused_untouched() {
        for (sql, what) in [
            (
                "CREATE TRIGGER t AFTER INSERT ON dive_plans
                 BEGIN UPDATE dive_plans SET snapshot_json = '{}'; END;"
                    .to_owned(),
                "a trigger",
            ),
            (
                endless_view(
                    "dive_plans",
                    "max(x) AS id, 'n' AS name, 'a' AS created_at, 'b' AS updated_at,
                     1 AS schema_version, '{}' AS snapshot_json",
                ),
                "a view",
            ),
            (
                endless_view(
                    "plnx_meta",
                    "1 AS id, max(x) AS project_created_at, '' AS project_name,
                     1 AS app_schema_version",
                ),
                "a view",
            ),
            (
                "CREATE TABLE c (x CHECK (length(zeroblob(10)) > 0));".to_owned(),
                "a table with a CHECK constraint the app never writes",
            ),
            (
                "ALTER TABLE dive_plans ADD COLUMN g AS (length(snapshot_json));".to_owned(),
                "a table with a generated column",
            ),
            (
                "CREATE INDEX i ON dive_plans(length(snapshot_json));".to_owned(),
                "an expression or partial index",
            ),
            (
                "CREATE INDEX i ON dive_plans(name) WHERE schema_version = 1;".to_owned(),
                "an expression or partial index",
            ),
            (
                "CREATE UNIQUE INDEX only_one ON dive_plans(schema_version);".to_owned(),
                "an unexpected index",
            ),
            (
                "CREATE UNIQUE INDEX names ON plnx_meta(project_name);".to_owned(),
                "an unexpected index",
            ),
        ] {
            let (dir, path) = tampered(&sql);
            let before = std::fs::read(&path).unwrap();

            let probed = PlnxStore::probe_stored_project_created_at(&path).map(drop);
            let opened = PlnxStore::open(&path).map(drop);

            assert_eq!(refused(probed), Some(what), "probe: {sql}");
            assert_eq!(refused(opened), Some(what), "open: {sql}");
            assert_eq!(std::fs::read(&path).unwrap(), before, "written: {sql}");
            assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "{sql}");
        }
    }

    /// Constraints that run no SQL still decide which plans survive: with
    /// `UNIQUE ON CONFLICT REPLACE` each save drops the one before it. The
    /// store opens only on the app's own two definitions.
    #[test]
    fn a_plan_file_with_an_altered_table_is_refused_untouched() {
        for (table, from, to) in [
            (
                "dive_plans",
                "schema_version INTEGER NOT NULL",
                "schema_version INTEGER NOT NULL UNIQUE ON CONFLICT REPLACE",
            ),
            (
                "dive_plans",
                "schema_version INTEGER NOT NULL",
                "schema_version INTEGER NOT NULL
                 REFERENCES dive_plans(id) ON DELETE CASCADE",
            ),
            (
                "plnx_meta",
                "project_name       TEXT",
                "project_name TEXT COLLATE NOCASE",
            ),
        ] {
            let create = PLNX_TABLES
                .iter()
                .find(|(name, _)| *name == table)
                .unwrap()
                .1
                .replace(from, to);
            let (_dir, path) = tampered(&format!("DROP TABLE {table}; {create};"));
            let before = std::fs::read(&path).unwrap();

            assert_eq!(
                refused(PlnxStore::open(&path).map(drop)),
                Some("an altered table"),
                "{to}"
            );
            assert_eq!(std::fs::read(&path).unwrap(), before, "{to}");
        }
    }

    /// The files a kill leaves when it interrupts a write to the database at
    /// `path`: half the new pages in the file, the old ones in a hot journal.
    fn interrupt_a_write(path: &Path) {
        let journal = legacy_settle::sidecar_of(path, "-journal");
        let conn = Connection::open(path).unwrap();
        conn.execute_batch(
            "PRAGMA cache_size = 1; BEGIN IMMEDIATE;
             UPDATE dive_plans SET name = 'half-written';
             INSERT INTO dive_plans (name, created_at, updated_at, schema_version, snapshot_json)
             VALUES ('filler', 'a', 'b', 1, hex(zeroblob(200000)));",
        )
        .unwrap();
        let (file, before) = (
            std::fs::read(path).unwrap(),
            std::fs::read(&journal).unwrap(),
        );
        conn.execute_batch("ROLLBACK;").unwrap();
        drop(conn);
        std::fs::write(path, file).unwrap();
        std::fs::write(journal, before).unwrap();
    }

    #[test]
    fn backup_preflights_every_sidecar_before_removing_the_database() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("pins.plnx");
        PlnxStore::open(&path)
            .unwrap()
            .ensure_identity("owner", "Pins")
            .unwrap();
        let before = std::fs::read(&path).unwrap();
        for suffix in ALL_SIDECARS {
            let sidecar = legacy_settle::sidecar_of(&path, suffix);
            std::fs::create_dir(&sidecar).unwrap();
            assert!(PlnxStore::move_owned_to_backup(&path, &owner("owner")).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), before);
            assert!(!dir.path().join("pins.plnx.backup").exists());
            std::fs::remove_dir(sidecar).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_shared_memory_symlink_refuses_both_writes_and_backup() {
        let (dir, path) = tampered("");
        let before = std::fs::read(&path).unwrap();
        let shm = legacy_settle::sidecar_of(&path, "-shm");
        let target = dir.path().join("target");
        std::fs::write(&target, b"keep").unwrap();
        std::os::unix::fs::symlink(&target, &shm).unwrap();
        assert!(PlnxStore::open(&path).is_err());
        assert!(PlnxStore::move_owned_to_backup(&path, &owner("2026-01-01T00:00:00Z")).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert!(shm.is_symlink());
        assert_eq!(std::fs::read(target).unwrap(), b"keep");
    }

    #[test]
    fn rollback_without_hard_links_renames_only_to_an_absent_path() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("cave.plnx");
        let backup = dir.path().join("cave.plnx.backup");
        std::fs::write(&backup, b"saved").unwrap();
        std::fs::write(&path, b"new").unwrap();
        let restore = || restore_name(&path, &backup, Err(std::io::ErrorKind::Unsupported.into()));
        assert!(restore().is_err());
        assert_eq!(std::fs::read(&path).unwrap(), b"new");
        std::fs::remove_file(&path).unwrap();
        let denied = std::io::ErrorKind::PermissionDenied;
        assert_eq!(
            restore_name(&path, &backup, Err(denied.into()))
                .unwrap_err()
                .kind(),
            denied
        );
        assert!(backup.exists() && !path.exists());
        restore().unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"saved");
        assert!(!backup.exists());

        #[cfg(unix)]
        {
            std::fs::write(&backup, b"fat-saved").unwrap();
            let eperm = || std::io::Error::from_raw_os_error(libc::EPERM);
            let eacces = || std::io::Error::from_raw_os_error(libc::EACCES);
            // Destination still exists: even EPERM must not overwrite it.
            assert!(restore_name(&path, &backup, Err(eperm())).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), b"saved");
            std::fs::remove_file(&path).unwrap();
            // EACCES is a real permission denial, not an unsupported hard-link FS.
            assert_eq!(
                restore_name(&path, &backup, Err(eacces()))
                    .unwrap_err()
                    .raw_os_error(),
                Some(libc::EACCES)
            );
            assert!(backup.exists() && !path.exists());
            // Raw EPERM on an absent target falls back to rename (FAT/exFAT).
            restore_name(&path, &backup, Err(eperm())).unwrap();
            assert_eq!(std::fs::read(&path).unwrap(), b"fat-saved");
            assert!(!backup.exists());
        }
    }

    #[test]
    fn a_late_sidecar_removal_failure_restores_the_original_name() {
        let (dir, path) = tampered("");
        let backup = dir.path().join("cave.plnx.backup");
        let shm = legacy_settle::sidecar_of(&path, "-shm");
        std::fs::rename(&path, &backup).unwrap();
        std::fs::create_dir(&shm).unwrap();
        assert!(remove_sidecars_or_restore(&path, &backup, std::iter::once(shm.clone())).is_err());
        assert!(!backup.exists());
        std::fs::remove_dir(shm).unwrap();
        assert_eq!(
            PlnxStore::open(&path).unwrap().list().unwrap()[0].name,
            "Kept"
        );
    }

    #[test]
    fn backup_preserves_committed_plans_after_an_interrupted_save() {
        let (_dir, path) = tampered("");
        interrupt_a_write(&path);
        let backup = PlnxStore::move_owned_to_backup(&path, &owner("2026-01-01T00:00:00Z"))
            .unwrap()
            .unwrap();
        assert!(!path.exists());
        assert!(!legacy_settle::sidecar_of(&path, "-journal").exists());
        let plans = PlnxStore::open(&backup).unwrap().list().unwrap();
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].name, "Kept");
    }

    #[test]
    fn backup_checks_the_committed_wal_owner_and_leaves_the_source_alone_until_success() {
        let (dir, path) = tampered("");
        let wal = legacy_settle::sidecar_of(&path, "-wal");
        let conn = Connection::open(&path).unwrap();
        conn.execute_batch(
            "PRAGMA journal_mode = WAL;
             PRAGMA wal_autocheckpoint = 0;
             UPDATE plnx_meta SET project_created_at = 'wal-owner';
             UPDATE dive_plans SET name = 'Committed in WAL';",
        )
        .unwrap();
        let main = std::fs::read(&path).unwrap();
        let frames = std::fs::read(&wal).unwrap();
        drop(conn);
        std::fs::write(&path, &main).unwrap();
        std::fs::write(&wal, &frames).unwrap();
        assert!(
            PlnxStore::move_owned_to_backup(&path, &owner("2026-01-01T00:00:00Z"))
                .unwrap()
                .is_none()
        );

        // With no free backup name, even an owned database must stay untouched.
        let first = dir.path().join("cave.plnx.backup");
        std::fs::write(&first, []).unwrap();
        for n in 1..100 {
            std::fs::write(dir.path().join(format!("cave.plnx.backup.{n}")), []).unwrap();
        }
        assert!(PlnxStore::move_owned_to_backup(&path, &owner("wal-owner")).is_err());
        assert_eq!(std::fs::read(&path).unwrap(), main);
        assert_eq!(std::fs::read(&wal).unwrap(), frames);
        assert!(!legacy_settle::sidecar_of(&path, "-shm").exists());

        std::fs::remove_file(&first).unwrap();
        let backup = PlnxStore::move_owned_to_backup(&path, &owner("wal-owner"))
            .unwrap()
            .unwrap();
        assert_eq!(backup, first);
        assert!(!path.exists() && !wal.exists());
        let plans = PlnxStore::open(&backup).unwrap().list().unwrap();
        assert_eq!(plans[0].name, "Committed in WAL");
    }

    /// Opening a database for writing is enough for SQLite to roll a journal
    /// back into it, so a file that will be refused must never be opened so.
    /// One that is fine is rolled back, and its plans are as last saved.
    /// Injection: open for writing first and the refused file changes and its
    /// journal goes.
    #[test]
    fn a_refused_plan_file_keeps_its_journal_and_a_sound_one_uses_it() {
        let (dir, path) = tampered(
            "CREATE TRIGGER t AFTER DELETE ON dive_plans BEGIN DELETE FROM plnx_meta; END;",
        );
        interrupt_a_write(&path);
        let folder = || -> std::collections::BTreeMap<_, _> {
            std::fs::read_dir(dir.path())
                .unwrap()
                .map(|e| e.unwrap())
                .map(|e| (e.file_name(), std::fs::read(e.path()).unwrap()))
                .collect()
        };
        let before = folder();
        assert_eq!(before.len(), 2, "the file and its journal");

        let probed = PlnxStore::probe_stored_project_created_at(&path).map(drop);
        assert_eq!(refused(probed), Some("a trigger"));
        assert_eq!(refused(PlnxStore::open(&path).map(drop)), Some("a trigger"));
        assert!(
            folder() == before,
            "the refused file or its journal changed"
        );

        let (_dir, path) = tampered("");
        interrupt_a_write(&path);
        let crashed = std::fs::read(&path).unwrap();
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&path).unwrap(),
            Some("2026-01-01T00:00:00Z".to_owned())
        );
        assert_eq!(std::fs::read(&path).unwrap(), crashed, "a probe only reads");
        let plans = PlnxStore::open(&path).unwrap().list().unwrap();
        assert_eq!(plans.len(), 1);
        assert_eq!(plans[0].name, "Kept");
    }

    /// Reading a file in WAL mode in place would leave SQLite's own files
    /// beside it.
    #[test]
    fn a_refused_plan_file_in_wal_mode_gets_no_company() {
        let (dir, path) = tampered("CREATE VIEW v AS SELECT 1; PRAGMA journal_mode = WAL;");
        let before = std::fs::read(&path).unwrap();
        assert_eq!(refused(PlnxStore::open(&path).map(drop)), Some("a view"));
        assert_eq!(std::fs::read(&path).unwrap(), before);
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    /// What people do to a plan file with ordinary tools is not tampering: it
    /// still opens with its plan, and so do a copy and an empty file.
    #[test]
    fn an_analyzed_vacuumed_or_empty_plan_file_still_opens() {
        let (dir, path) = tampered("ANALYZE; VACUUM; PRAGMA journal_mode = WAL;");
        let store = PlnxStore::open(&path).unwrap();
        assert_eq!(store.list().unwrap().len(), 1);
        let copy = dir.path().join("copy.plnx");
        store.copy_to(&copy).unwrap();
        assert_eq!(PlnxStore::open(&copy).unwrap().list().unwrap().len(), 1);

        let empty = dir.path().join("empty.plnx");
        std::fs::write(&empty, b"").unwrap();
        assert_eq!(
            PlnxStore::probe_stored_project_created_at(&empty).unwrap(),
            None
        );
        assert!(PlnxStore::open(&empty).unwrap().list().unwrap().is_empty());
    }

    /// The definitions every released build wrote, as SQLite stores them.
    /// Changing `PLNX_TABLES` refuses every plan file people already have.
    #[test]
    fn a_plan_file_an_earlier_build_created_still_opens() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("cave.plnx");
        Connection::open(&path)
            .unwrap()
            .execute_batch(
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
             );
             INSERT INTO dive_plans VALUES (1, 'Old', 'a', 'b', 1, '{}');
             PRAGMA user_version = 1;",
            )
            .unwrap();
        assert_eq!(PlnxStore::open(&path).unwrap().list().unwrap().len(), 1);
    }

    #[test]
    fn open_live_refuses_zero_count_and_zero_sector_journals_with_high_pgno() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("cave.plnx");
        drop(PlnxStore::open(&path).unwrap());
        let before_len = std::fs::metadata(&path).unwrap().len();
        let journal = legacy_settle::sidecar_of(&path, "-journal");
        let build = |count: u32, db_pages: u32, sector: u32, page_size: u32, pgno: u32| {
            let layout_sector = if sector == 0 { 512 } else { sector as usize };
            let mut bytes = vec![0u8; layout_sector + 4 + page_size as usize + 4];
            bytes[0..8].copy_from_slice(b"\xd9\xd5\x05\xf9\x20\xa1\x63\xd7");
            bytes[8..12].copy_from_slice(&count.to_be_bytes());
            bytes[16..20].copy_from_slice(&db_pages.to_be_bytes());
            bytes[20..24].copy_from_slice(&sector.to_be_bytes());
            bytes[24..28].copy_from_slice(&page_size.to_be_bytes());
            bytes[layout_sector..layout_sector + 4].copy_from_slice(&pgno.to_be_bytes());
            bytes
        };
        for (label, bytes) in [
            ("zero count", build(0, 0, 512, 4096, 1_000_000)),
            ("zero sector", build(0, 0, 0, 4096, 1_000_000)),
        ] {
            std::fs::write(&journal, &bytes).unwrap();
            assert!(
                PlnxStore::open_live(&path, None).is_err(),
                "{label}: open_live must refuse hostile journal"
            );
            assert_eq!(std::fs::metadata(&path).unwrap().len(), before_len);
        }
    }

    #[test]
    fn backup_for_save_as_preserves_non_sqlite_file_and_sidecars_without_settling() {
        let dir = tempfile::TempDir::new().unwrap();
        let path = dir.path().join("foreign.plnx");
        let wal = legacy_settle::sidecar_of(&path, "-wal");
        let shm = legacy_settle::sidecar_of(&path, "-shm");
        std::fs::write(&path, b"not a sqlite database").unwrap();
        std::fs::write(&wal, b"opaque wal bytes").unwrap();
        std::fs::write(&shm, b"opaque shm bytes").unwrap();

        let backup = PlnxStore::backup_for_save_as(&path).unwrap().unwrap();
        assert!(!path.exists() && !wal.exists() && !shm.exists());
        assert_eq!(std::fs::read(&backup).unwrap(), b"not a sqlite database");
        assert_eq!(
            std::fs::read(legacy_settle::sidecar_of(&backup, "-wal")).unwrap(),
            b"opaque wal bytes"
        );
        assert_eq!(
            std::fs::read(legacy_settle::sidecar_of(&backup, "-shm")).unwrap(),
            b"opaque shm bytes"
        );

        PlnxStore::rollback_backup(&path, &backup).unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"not a sqlite database");
        assert_eq!(std::fs::read(&wal).unwrap(), b"opaque wal bytes");
        assert_eq!(std::fs::read(&shm).unwrap(), b"opaque shm bytes");
        assert!(!backup.exists());
    }
}
