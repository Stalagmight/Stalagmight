//! Tables in a `.stalx` that this build does not know.
//!
//! Builds add side tables without raising the schema version, so that readers
//! outside the app keep accepting the file (`station_names`, `shot_credits`). The
//! version check therefore cannot tell that a file holds more than this build
//! models, and every save rebuilds the file from what it does model, so a table
//! it has never heard of would be gone after one. [`Database::unknown_tables`]
//! names them, for a save to refuse.

use anyhow::Result;

use super::Database;

/// Every table a build at or below this one creates. `init_schema` creates all
/// of them but the last, which files from before schema v15 can hold.
const KNOWN_TABLES: [&str; 24] = [
    "project",
    "sections",
    "shots",
    "station_merges",
    "zero_datums",
    "zero_datum_extras",
    "section_offsets",
    "station_offsets",
    "station_comments",
    "station_names",
    "loop_closures",
    "resolved_warnings",
    "credit_people",
    "credit_sections",
    "shot_credits",
    "imported_file_hashes",
    "imported_section_hashes",
    "display_settings",
    "project_settings",
    "undo_stack",
    "redo_stack",
    "speleo_link",
    "speleo_undo_chain",
    "speleo_undo_watermark",
];

/// The sidecar table of the removed Ariane collaboration mode. Dropped by the
/// v15 migration, but an older build opening a migrated file creates it again,
/// and what it holds is worth nothing to anyone.
const RETIRED_TABLE: &str = "collab_state";

impl Database {
    /// The names of the tables in this file that this build does not know,
    /// sorted. They are the file's own text: sanitize one before showing it.
    pub fn unknown_tables(&self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")?;
        let names = stmt
            .query_map([], |row| row.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(names.into_iter().filter(|name| !is_known(name)).collect())
    }
}

/// Table names compare without case, as SQLite resolves them; `sqlite_` names
/// are SQLite's own.
fn is_known(name: &str) -> bool {
    let name = name.to_ascii_lowercase();
    name.starts_with("sqlite_") || name == RETIRED_TABLE || KNOWN_TABLES.contains(&name.as_str())
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
mod tests {
    use super::{Database, KNOWN_TABLES};

    /// The list and `init_schema` say the same thing: a table added to one and
    /// not the other would refuse every save, or go unnoticed in an older file.
    #[test]
    fn a_new_file_holds_exactly_the_known_tables() {
        let db = Database::in_memory().unwrap();
        assert!(db.unknown_tables().unwrap().is_empty());
        for table in KNOWN_TABLES {
            assert!(db.table_exists(table).unwrap(), "{table} is never created");
        }
    }

    #[test]
    fn only_tables_no_build_up_to_this_one_created_are_unknown() {
        let db = Database::in_memory().unwrap();
        db.conn
            .execute_batch(
                "CREATE TABLE collab_state (id INTEGER PRIMARY KEY);
                 CREATE TABLE counted (id INTEGER PRIMARY KEY AUTOINCREMENT);
                 CREATE TABLE \"Another one\" (value TEXT);
                 DROP TABLE station_names;
                 CREATE TABLE Station_Names (section_id INTEGER);",
            )
            .unwrap();
        // AUTOINCREMENT also made SQLite create `sqlite_sequence`.
        assert_eq!(db.unknown_tables().unwrap(), ["Another one", "counted"]);
    }
}
