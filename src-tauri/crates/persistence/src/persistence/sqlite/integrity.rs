use anyhow::Result;
use rusqlite::Connection;

use super::Database;

impl Database {
    /// Run PRAGMA quick_check to detect database corruption.
    /// This is a fast subset of integrity_check that skips index verification.
    /// Called automatically on project open per SPEC 14.4.
    pub(super) fn validate_integrity(&self) -> Result<()> {
        tracing::debug!("Running PRAGMA quick_check");
        let result: String = self
            .conn
            .query_row("PRAGMA quick_check", [], |row| row.get(0))?;
        if result != "ok" {
            tracing::error!(result = %result, "Database integrity check failed");
            anyhow::bail!("Database integrity check failed: {result}");
        }
        tracing::debug!("PRAGMA quick_check passed");
        Ok(())
    }

    /// Run full PRAGMA integrity_check for on-demand deep validation.
    /// This is slower than quick_check but also verifies index consistency.
    /// Returns a list of error messages, or empty vec if database is healthy.
    pub fn full_integrity_check(&self) -> Result<Vec<String>> {
        tracing::info!("Running PRAGMA integrity_check (full)");
        let mut stmt = self.conn.prepare("PRAGMA integrity_check")?;
        let mut rows = stmt.query([])?;
        let mut errors = Vec::new();

        while let Some(row) = rows.next()? {
            let msg: String = row.get(0)?;
            if msg != "ok" {
                errors.push(msg);
            }
        }

        if errors.is_empty() {
            tracing::info!("Full integrity check passed");
        } else {
            tracing::error!(
                error_count = errors.len(),
                "Full integrity check found errors"
            );
        }

        Ok(errors)
    }

    /// Verify there are no foreign key violations.
    pub(super) fn validate_foreign_keys(&self) -> Result<()> {
        let mut stmt = self.conn.prepare("PRAGMA foreign_key_check")?;
        let mut rows = stmt.query([])?;
        let mut count = 0usize;
        let mut samples = Vec::new();

        while let Some(row) = rows.next()? {
            count += 1;
            if samples.len() < 3 {
                let table: String = row.get(0)?;
                let rowid: i64 = row.get(1)?;
                let parent: String = row.get(2)?;
                let fkid: i64 = row.get(3)?;
                samples.push(format!("{table} rowid={rowid} parent={parent} fkid={fkid}"));
            }
        }

        if count > 0 {
            anyhow::bail!(
                "Foreign key violations detected ({}). Sample: {}",
                count,
                samples.join("; ")
            );
        }

        Ok(())
    }

    /// Rebuild the tables that predate foreign keys, with the constraints
    /// `init_schema` gives a new file.
    ///
    /// Each old table steps aside under another name, `init_schema` creates the
    /// current ones, and every column both shapes have is copied across, so a
    /// column added to the schema is carried here without being listed. A table
    /// that references `sections` without being rebuilt (`station_comments`,
    /// `station_names`, one this build does not know) keeps its reference: see
    /// [`ConstraintsOff`].
    pub(super) fn rebuild_tables_with_foreign_keys(&self) -> Result<()> {
        tracing::info!("Rebuilding tables with foreign key constraints (schema v2)");

        if !self.table_exists("sections")? {
            anyhow::bail!("Missing sections table during FK migration");
        }
        let mut present = Vec::with_capacity(REBUILT_TABLES.len());
        for table in REBUILT_TABLES {
            if self.table_exists(table)? {
                present.push(table);
            }
        }

        // Declared before the transaction, so it is dropped after it: the
        // foreign-key pragma does nothing inside one.
        let _constraints_off = ConstraintsOff::on(&self.conn)?;
        let tx = self.conn.unchecked_transaction()?;
        for table in &present {
            tx.execute(&format!("ALTER TABLE {table} RENAME TO {table}_old"), [])?;
        }
        self.init_schema()?;
        for table in &present {
            copy_rebuilt_rows(&tx, table)?;
            tx.execute(&format!("DROP TABLE {table}_old"), [])?;
        }
        // Again, for the indexes: an index kept its name on the old table, so
        // the first pass skipped it, and it went with that table.
        self.init_schema()?;
        tx.commit()?;
        Ok(())
    }
}

/// The tables [`Database::rebuild_tables_with_foreign_keys`] recreates.
const REBUILT_TABLES: [&str; 8] = [
    "sections",
    "shots",
    "station_merges",
    "zero_datums",
    "section_offsets",
    "station_offsets",
    "loop_closures",
    "resolved_warnings",
];

/// Foreign keys off on a connection, and table renames that leave the
/// references other tables hold alone, for as long as this lives.
///
/// Without the second pragma, renaming `sections` out of the way rewrites every
/// `REFERENCES sections` in the file to the name that is then dropped, and the
/// tables not rebuilt can never be written again. Both settings revert on drop,
/// so a migration that fails part way leaves the connection enforcing its keys.
pub(super) struct ConstraintsOff<'c> {
    conn: &'c Connection,
}

impl<'c> ConstraintsOff<'c> {
    /// Must be called outside a transaction, where the first pragma has effect.
    pub(super) fn on(conn: &'c Connection) -> Result<Self> {
        let guard = Self { conn };
        conn.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA legacy_alter_table = ON;")?;
        Ok(guard)
    }
}

impl Drop for ConstraintsOff<'_> {
    fn drop(&mut self) {
        if let Err(error) = self
            .conn
            .execute_batch("PRAGMA legacy_alter_table = OFF; PRAGMA foreign_keys = ON;")
        {
            tracing::error!(%error, "Could not turn foreign keys back on after a migration");
        }
    }
}

/// Copy `{table}_old` into the recreated `table`: every column both have.
///
/// `shots` may hold its virtual flag under either older name, a boolean, which
/// widens to 1 (`ShotKind::Jump`) as the v13 migration seeds it.
fn copy_rebuilt_rows(conn: &Connection, table: &str) -> Result<()> {
    let old = columns_of(conn, &format!("{table}_old"))?;
    let has = |name: &str| old.iter().any(|column| column.eq_ignore_ascii_case(name));
    let mut into = columns_of(conn, table)?;
    into.retain(|column| has(column));
    let mut from = into.clone();
    if table == "shots" && !has("kind") {
        if let Some(flag) = ["is_reference", "is_virtual"].into_iter().find(|n| has(n)) {
            into.push("kind".to_string());
            from.push(format!("CASE WHEN {flag} != 0 THEN 1 ELSE 0 END"));
        }
    }
    // Every name is a column of the table `init_schema` just created, or a
    // literal above, never the file's own text.
    conn.execute(
        &format!(
            "INSERT INTO {table} ({}) SELECT {} FROM {table}_old",
            into.join(", "),
            from.join(", ")
        ),
        [],
    )?;
    Ok(())
}

fn columns_of(conn: &Connection, table: &str) -> Result<Vec<String>> {
    let mut stmt = conn.prepare("SELECT name FROM pragma_table_info(?1)")?;
    let columns = stmt
        .query_map([table], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    Ok(columns)
}
