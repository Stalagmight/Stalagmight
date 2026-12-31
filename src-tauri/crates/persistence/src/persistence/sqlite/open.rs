use anyhow::{Context, Result};
use rusqlite::{Connection, OpenFlags};
use std::path::Path;

use super::{probe, Database, SCHEMA_VERSION};

pub(super) fn vet_readonly(path: &Path) -> Result<()> {
    // Even a read-only connection can create a WAL index before its first
    // query. Refuse an incompatible WAL on a private copy first.
    match probe::inspect_files(path)? {
        probe::DatabaseFiles::Missing => anyhow::bail!("missing SQLite file"),
        probe::DatabaseFiles::Wal => {
            super::newer_schema::check_header_not_newer(path)?;
            probe::vet_copy(path, probe::Limits::default(), check_untrusted_project)?;
        }
        probe::DatabaseFiles::WithJournal | probe::DatabaseFiles::Standalone => {}
    }
    Ok(())
}

pub(super) fn check_untrusted_project(conn: &Connection) -> Result<()> {
    check_project_version(conn, super::check_untrusted_schema(conn))
}

pub(super) fn vet_writable_project(path: &Path, limits: probe::Limits) -> Result<()> {
    super::newer_schema::check_header_not_newer(path)?;
    probe::vet_before_open(path, limits, check_untrusted_project)
}

fn check_project_schema(conn: &Connection) -> Result<()> {
    check_project_version(conn, super::check_schema(conn))
}

fn check_project_version(conn: &Connection, schema: Result<()>) -> Result<()> {
    match schema {
        Ok(()) => super::newer_schema::check_not_newer(conn),
        Err(error) if error.is::<super::RefusedSchemaObject>() => {
            // The WAL may carry a newer stamp. Never query the project
            // table or table-valued pragmas through a refused schema.
            if let Ok(found) = conn.query_row("PRAGMA user_version", [], |row| row.get::<_, i32>(0))
            {
                if found > SCHEMA_VERSION {
                    return Err(super::NewerSchema {
                        file: super::file_name_of(conn),
                        found,
                        supported: SCHEMA_VERSION,
                    }
                    .into());
                }
            }
            Err(error)
        }
        Err(error) => Err(error),
    }
}

impl Database {
    pub(super) fn from_connection(conn: Connection, path: Option<&Path>) -> Result<Self> {
        #[cfg(not(unix))]
        let _ = path;
        // SQLite's string path can be absent for non-UTF-8 Unix filenames.
        #[cfg(unix)]
        let file_identity = if let Some(path) = path {
            use std::os::unix::fs::MetadataExt as _;
            let meta = std::fs::metadata(path)?;
            // Confirm the name still identifies the file SQLite opened.
            let mut moved = 0;
            conn.file_control(
                rusqlite::DEFAULT_NAME,
                rusqlite::FileControl::HasMoved(&mut moved),
            )?;
            anyhow::ensure!(moved == 0, "database was replaced while opening");
            Some((meta.dev(), meta.ino()))
        } else {
            None
        };
        Ok(Self {
            conn,
            #[cfg(unix)]
            file_identity,
            _metadata_copy: None,
        })
    }

    /// Closing even an unrelated descriptor for the live inode releases
    /// SQLite's process-wide POSIX locks. Compare using stat alone.
    pub fn is_open_file(&self, path: &Path) -> std::io::Result<bool> {
        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt as _;
            let meta = path.metadata()?;
            Ok(self.file_identity == Some((meta.dev(), meta.ino())))
        }
        #[cfg(not(unix))]
        Ok(self
            .conn
            .path()
            .is_some_and(|open| super::same_file_on_disk(Path::new(open), path)))
    }

    pub fn check_live_for_save(&mut self) -> Result<()> {
        probe::Limits::default().run(&mut self.conn, check_project_schema)
    }

    /// Open or create a database at the given path
    pub fn open(path: &Path) -> Result<Self> {
        // Per-open chatter is debug-only - `open` is called for every
        // project create / save-as / import / recent-list refresh.
        tracing::debug!("Opening database at: {:?}", path);

        // Whether the file already existed decides fresh-vs-migrate below, so
        // capture it BEFORE Connection::open creates it for a new path. This is a
        // more robust discriminator than user_version/row-count: an existing file
        // that predates the user_version pragma (stamped 0) or that has no project
        // row yet must still be MIGRATED, not treated as fresh.
        let (path, flags) = probe::writable_path(path)?;
        let file_existed = !flags.contains(OpenFlags::SQLITE_OPEN_CREATE);
        if file_existed {
            vet_writable_project(&path, probe::Limits::default())?;
        }
        let mut conn =
            Connection::open_with_flags(&path, flags).context("Failed to open database")?;
        probe::Limits::default().run(&mut conn, check_project_schema)?;
        let db = Self::from_connection(conn, Some(&path))?;
        db.enable_foreign_keys()?;

        let prior_version = db.get_user_version().unwrap_or(0);
        db.init_schema()?;

        // A brand-new file (did not exist until Connection::open created it) was
        // just built at the CURRENT schema by init_schema (CREATE-IF-NOT-EXISTS),
        // so stamp it directly. An EXISTING file may predate a column-adding migration:
        // init_schema cannot ALTER an existing table, so it must run the real
        // migration chain so e.g. the v9->v10 speleo_link.last_edit_at ALTER
        // actually happens BEFORE the version is stamped -- otherwise
        // ensure_schema_version()'s fast path (user_version == SCHEMA_VERSION)
        // skips the migration forever and a later `SELECT last_edit_at` fails.
        // ensure_schema_version() also drops the unsafe pre-v7 undo/redo payloads
        // it used to be open()'s job to strip. (#241)
        if !file_existed {
            db.set_user_version(SCHEMA_VERSION)?;
        } else if prior_version < SCHEMA_VERSION {
            db.ensure_schema_version()?;
        }
        // An existing file already at SCHEMA_VERSION is left untouched; a newer
        // one was refused above.

        tracing::debug!("Schema initialized");

        Ok(db)
    }

    /// Open an existing database (does not create if missing)
    pub fn open_existing(path: &Path) -> Result<Self> {
        // Verbose open-time logging is debug-only - it fires on every
        // project load and every recent-projects metadata read, which
        // adds up.  The error paths still log at error/warn.
        tracing::debug!("Opening existing database at: {:?}", path);

        if !path.exists() {
            tracing::error!("File does not exist: {:?}", path);
            anyhow::bail!("File does not exist");
        }
        let path = probe::existing_path(path)?;
        vet_writable_project(&path, probe::Limits::repair())?;

        let conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open database - file may not be a valid SQLite database")?;
        Self::finish_open_existing(conn, &path, false)
    }

    /// Open an untrusted private copy. Forward migrations can write to it.
    /// Defensive mode and the value limit stay active throughout the scan.
    /// The progress handler interrupts long statements. Explicit deadline
    /// checks also bound sequences of short statements and empty tables.
    pub fn open_existing_untrusted(
        path: &Path,
        max_value_bytes: i32,
        deadline: std::time::Duration,
    ) -> Result<Self> {
        use rusqlite::config::DbConfig;
        use rusqlite::limits::Limit;

        if !path.exists() {
            anyhow::bail!("File does not exist");
        }
        let expires = std::time::Instant::now() + deadline;
        let path = probe::existing_path(path)?;
        vet_writable_project(&path, probe::Limits::untrusted(max_value_bytes, expires))?;
        let mut conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open database - file may not be a valid SQLite database")?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
        conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
        conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, max_value_bytes)?;
        conn.progress_handler(1_000, Some(move || std::time::Instant::now() > expires))?;
        // SQLite's guidance for untrusted files: no memory-mapping (a crafted
        // page is read through the checked path), validate cell sizes as pages
        // are read, and keep temporary sort data on disk, not in RAM.
        conn.pragma_update(None, "mmap_size", 0i64)?;
        conn.pragma_update(None, "cell_size_check", true)?;
        conn.pragma_update(None, "temp_store", "FILE")?;
        let db = Self::finish_open_existing(conn, &path, true)?;
        // Quick-check validates page structure without materializing stored values.
        // Walk every permitted table while the connection limits are active so a
        // large dormant blob cannot enter the cache and be read later without them.
        let tables: Vec<String> = db
            .conn
            .prepare("SELECT name FROM sqlite_schema WHERE type = 'table'")?
            .query_map([], |row| row.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Self::scan_tables(&db.conn, tables, expires)?;
        Ok(db)
    }

    pub(super) fn scan_tables(
        conn: &Connection,
        tables: Vec<String>,
        expires: std::time::Instant,
    ) -> Result<()> {
        let check_deadline = || {
            anyhow::ensure!(
                std::time::Instant::now() <= expires,
                "Downloaded SQLite processing deadline exceeded"
            );
            Ok(())
        };
        for table in tables {
            check_deadline()?;
            let quoted = table.replace('"', "\"\"");
            let mut statement = conn.prepare(&format!("SELECT * FROM \"{quoted}\""))?;
            let mut rows = statement.query([])?;
            while rows.next()?.is_some() {
                check_deadline()?;
            }
        }
        check_deadline()
    }

    /// The checks and migrations every existing-file open runs on `conn`.
    /// `untrusted` keeps the caller's hardened pragmas instead of the app's
    /// performance ones.
    fn finish_open_existing(mut conn: Connection, path: &Path, untrusted: bool) -> Result<Self> {
        // Keep the download's stricter progress handler and value limit intact.
        if untrusted {
            check_project_schema(&conn)?;
        } else {
            probe::Limits::default().run(&mut conn, check_project_schema)?;
        }
        let db = Self::from_connection(conn, Some(path))?;
        db.enable_foreign_keys()?;
        if !untrusted {
            db.apply_load_performance_pragmas();
        }
        db.run_existing_open_checks(untrusted)
    }

    fn apply_load_performance_pragmas(&self) {
        // Let SQLite mmap the whole file (up to 256 MB).  Sequential
        // scans during integrity check / shot load go through the OS
        // page cache without a per-row copy into SQLite's buffer.
        // Cheap to enable; bounded by SQLite's own mmap_size cap.
        let _ = self
            .conn
            .pragma_update(None, "mmap_size", 256i64 * 1024 * 1024);
        // Default cache_size is 2 000 pages (~2 MB). Large projects
        // benefit from holding more pages resident so the per-section
        // shot SELECT and the integrity check don't re-fault from
        // mmap. 32 MiB covers the 11 MB 92.stalx with headroom for
        // the indexes; SQLite caps this against its own limits.
        let _ = self.conn.pragma_update(None, "cache_size", -32_000i64); // negative = KiB
                                                                         // Skip syncing on read-only-equivalent operations.
                                                                         // (load path doesn't write - this is harmless on writes too;
                                                                         // we already use a single transaction in save_project.)
        let _ = self.conn.pragma_update(None, "temp_store", "MEMORY");
    }

    fn run_existing_open_checks(self, untrusted: bool) -> Result<Self> {
        let db = &self;
        // Run quick integrity check before reading any data (SPEC 14.4)
        let t = std::time::Instant::now();
        db.validate_integrity()
            .context("Database file may be corrupted")?;
        tracing::debug!(
            ms = t.elapsed().as_millis() as u64,
            "open_existing: validate_integrity"
        );

        // Check if the project table exists and has data
        let t = std::time::Instant::now();
        let has_data = db.has_project_data()?;
        tracing::debug!(
            ms = t.elapsed().as_millis() as u64,
            "open_existing: has_project_data"
        );

        if !has_data {
            tracing::error!("File does not contain valid Stalagmight project data");
            anyhow::bail!("File does not contain a valid Stalagmight project");
        }

        // Run lightweight migrations to ensure newer tables exist in legacy projects
        let t = std::time::Instant::now();
        db.ensure_schema_version()?;
        tracing::debug!(
            ms = t.elapsed().as_millis() as u64,
            "open_existing: ensure_schema_version"
        );

        let t = std::time::Instant::now();
        db.validate_foreign_keys()?;
        tracing::debug!(
            ms = t.elapsed().as_millis() as u64,
            "open_existing: validate_foreign_keys"
        );

        // The file opens, but no save may rebuild it (`unknown_tables`).
        let unknown = db.unknown_tables()?;
        if !untrusted && !unknown.is_empty() {
            tracing::warn!(
                count = unknown.len(),
                tables = ?sample_table_names(&unknown),
                purpose = "keep data another build added to the file",
                "The file holds tables this version does not know; saving over it is refused"
            );
        }

        Ok(self)
    }

    /// Refuse the file at `path` if its schema could run SQL the file chose
    /// ([`super::check_schema`]), without opening it as a project. For files
    /// that arrive from elsewhere before anything else touches them, e.g. a
    /// SpeleoDB download about to replace the local cache.
    pub fn check_schema_at(path: &Path) -> Result<()> {
        Self::open_schema_probe(path).map(drop)
    }

    pub(super) fn open_schema_probe(path: &Path) -> Result<Self> {
        let path = probe::existing_path(path)?;
        vet_readonly(&path)?;
        Self::open_probe(&path, check_untrusted_project)
    }

    fn open_probe(path: &Path, check: fn(&Connection) -> Result<()>) -> Result<Self> {
        let mut conn = Connection::open_with_flags(
            path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open database read-only for metadata")?;
        probe::Limits::default().run(&mut conn, check)?;
        Self::from_connection(conn, Some(path))
    }

    /// Refuse the file at `path` with [`super::NewerSchema`] if a newer schema
    /// wrote it (#649), without opening it as a project. For a file about to be
    /// installed or rewritten wholesale (a SpeleoDB download about to replace
    /// the local cache, a project about to be repaired or restored over), where
    /// the openers' own refusal would come after the damage.
    ///
    /// Only that refusal is an `Err`, which is why the error type is
    /// [`super::NewerSchema`] itself. The file's header answers first, whatever
    /// else is wrong with the file. Past it, a file that cannot be opened or
    /// read, or whose schema [`super::check_schema`] refuses, returns `Ok`: it
    /// may be exactly the corrupt file being repaired, and the caller's own path
    /// reports what is wrong with it.
    pub fn check_not_newer_at(path: &Path) -> std::result::Result<(), super::NewerSchema> {
        super::newer_schema::check_header_not_newer(path)?;
        match Self::open_schema_probe(path) {
            Ok(_) => Ok(()),
            Err(error) => match error.downcast::<super::NewerSchema>() {
                Ok(newer) => Err(newer),
                Err(_) => Ok(()),
            },
        }
    }

    /// Check the current file at the save destination, independently of any
    /// existing handle. A metadata read alone permits newer SQLite versions
    /// for the recent projects list, including versions stored in the row.
    pub fn open_for_save_check(path: &Path) -> Result<Self> {
        super::newer_schema::check_header_not_newer(path)?;
        Self::open_schema_probe(path).map_err(|error| {
            // SQLite can report a read denial as a generic open failure.
            if let Err(access) = probe::open_regular(path, false) {
                if access
                    .downcast_ref::<std::io::Error>()
                    .is_some_and(|e| e.kind() == std::io::ErrorKind::PermissionDenied)
                {
                    return access;
                }
            }
            error
        })
    }

    /// The caller holds the database slot lock through the entire read.
    pub fn read_metadata_at<T>(
        live: Option<&Self>,
        path: &Path,
        read: impl FnOnce(&Self) -> Result<T>,
    ) -> Result<T> {
        match live {
            Some(db) if db.is_open_file(path)? => read(db),
            _ => read(&Self::open_for_metadata(path)?),
        }
    }

    /// Open a database for read-only metadata extraction only.
    ///
    /// Skips the per-file integrity check, foreign-key validation, schema
    /// migration, and project-data presence check that `open_existing` /
    /// `open_readonly` run. Those are appropriate when actually loading
    /// project data; for the recent-projects listing they add hundreds of
    /// milliseconds per file (PRAGMA quick_check walks every page). The
    /// metadata reads below are pure SELECTs and will fail with a clear
    /// error if the schema is missing - that's enough validation for the
    /// purpose. If the user later opens this project, the full open path
    /// runs its checks then.
    pub fn open_for_metadata(path: &Path) -> Result<Self> {
        if !path.exists() {
            anyhow::bail!("File does not exist: {}", path.display());
        }
        super::newer_schema::check_not_json(path)?;
        let path = probe::existing_path(path)?;
        if matches!(probe::inspect_files(&path)?, probe::DatabaseFiles::Wal) {
            // Recents can list a newer version. Keep even the WAL index private.
            let copy = probe::vet_copy(
                &path,
                probe::Limits::default(),
                super::check_untrusted_schema,
            )?;
            let db = Self::open_probe(&copy.path, super::check_untrusted_schema)?;
            return Ok(Self {
                _metadata_copy: Some(copy.dir),
                ..db
            });
        }
        Self::open_probe(&path, super::check_untrusted_schema)
    }

    /// [`Self::open_for_metadata`] with WRITE access, for the one question a
    /// read-only connection cannot answer: what is in a file whose last write
    /// was interrupted.
    ///
    /// A read-only connection cannot roll back an interrupted write.
    /// Check the committed schema on a private copy first, then let SQLite
    /// recover the original. Never migrate it during this identity check.
    pub fn open_for_metadata_recovering(path: &Path) -> Result<Self> {
        if !path.exists() {
            anyhow::bail!("File does not exist: {}", path.display());
        }
        let path = probe::existing_path(path)?;
        vet_writable_project(&path, probe::Limits::default())?;
        let mut conn = Connection::open_with_flags(
            &path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NOFOLLOW,
        )
        .context("Failed to open database read-write for metadata")?;
        probe::Limits::default().run(&mut conn, check_untrusted_project)?;
        Self::from_connection(conn, Some(&path))
    }

    /// Open an existing database in read-only mode.
    /// Does not create if missing, does not run migrations.
    /// Used for lazy loading survey geometry without modifying files.
    pub fn open_readonly(path: &Path) -> Result<Self> {
        tracing::debug!("Opening database read-only at: {:?}", path);

        if !path.exists() {
            anyhow::bail!("File does not exist: {}", path.display());
        }

        // Validate it's a Stalagmight project file by extension
        let extension = path.extension().and_then(|s| s.to_str()).unwrap_or("");
        if extension != "stalx" {
            anyhow::bail!("Not a Stalagmight project file: {}", path.display());
        }
        super::newer_schema::check_header_not_newer(path)?;

        let db = Self::open_schema_probe(path)?;
        db.enable_foreign_keys()?;

        // Run quick integrity check before reading any data (SPEC 14.4)
        db.validate_integrity()
            .context("Database file may be corrupted")?;

        // Verify project data exists
        if !db.has_project_data()? {
            anyhow::bail!("File does not contain a valid Stalagmight project");
        }

        db.validate_foreign_keys()?;
        Ok(db)
    }

    /// Check if the database has valid project data
    pub fn has_project_data(&self) -> Result<bool> {
        // First check if project table exists
        let table_exists: i32 = self.conn.query_row(
            "SELECT COUNT(*) FROM sqlite_master WHERE type='table' AND name='project' COLLATE NOCASE",
            [],
            |row| row.get(0),
        )?;

        if table_exists == 0 {
            tracing::warn!("project table does not exist in database");
            return Ok(false);
        }

        // Check if project table has any rows
        let count: i64 = self
            .conn
            .query_row("SELECT COUNT(*) FROM project", [], |row| row.get(0))?;

        Ok(count > 0)
    }

    /// Create an in-memory database (for testing)
    pub fn in_memory() -> Result<Self> {
        let conn = Connection::open_in_memory().context("Failed to create in-memory database")?;
        let db = Self::from_connection(conn, None)?;
        db.enable_foreign_keys()?;
        db.init_schema()?;
        db.set_user_version(SCHEMA_VERSION)?;
        Ok(db)
    }
}

fn sample_table_names(tables: &[String]) -> Vec<String> {
    tables
        .iter()
        .take(3)
        .map(|name| super::schema_guard::display_name(name))
        .collect()
}

#[cfg(test)]
#[test]
fn log_sample_limits_the_count_length_and_alphabet() {
    let names = vec![
        "x\n\"".to_owned(),
        "x".repeat(1000),
        "ok".to_owned(),
        "hidden".to_owned(),
    ];
    assert_eq!(
        sample_table_names(&names),
        [
            "x??".to_owned(),
            format!("{}...", "x".repeat(60)),
            "ok".to_owned()
        ]
    );
}
