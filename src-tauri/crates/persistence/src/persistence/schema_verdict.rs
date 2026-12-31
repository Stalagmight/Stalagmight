//! What a schema check of an untrusted SQLite file found, and what may be done
//! with the file next.
//!
//! A SQLite `.stalx` or a `.plnx` can come from anyone, and its schema is code:
//! views, triggers, CHECKs and expression indexes run when a statement touches
//! them. The frozen reader's guard finds those, but it can also fail, on a
//! damaged file or on one crafted to make it fail. [`SchemaVerdict`] keeps the
//! outcomes apart, so that only a check that finished and found nothing lets a
//! caller run anything that evaluates the file's schema.

use std::time::{Duration, Instant};

use rusqlite::config::DbConfig;
use rusqlite::limits::Limit;
use rusqlite::{Connection, ErrorCode};

use stalagmight_legacy::persistence::{refused_schema_object, RefusedSchemaObject};

/// Reads of legacy schema and survey values exclude the larger undo blobs.
pub(super) const MAX_SURVEY_VALUE_BYTES: i32 = 16 * 1024 * 1024;

/// What the schema check of an untrusted file found.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SchemaVerdict {
    /// The check finished and found only what the app creates.
    Clean,
    /// The schema holds something the app never creates, or something the
    /// check cannot read although SQLite calls the file sound.
    Hostile(RefusedSchemaObject),
    /// SQLite cannot read the schema: the file is damaged, and whether its
    /// schema is also hostile is unknown.
    Unreadable(String),
    /// The file could not be looked at right now (busy, an I/O error, out of
    /// time). Nothing is known about it.
    TryAgain(String),
}

impl SchemaVerdict {
    /// Harden `conn`, then check its schema. Run it before any other
    /// statement: it is what makes the next one safe.
    pub fn of(conn: &Connection) -> Self {
        if let Err(e) = harden(conn) {
            return Self::TryAgain(e.to_string());
        }
        match refused_schema_object(conn) {
            Ok(None) => Self::Clean,
            Ok(Some(refused)) => Self::Hostile(refused),
            Err(e) => Self::of_error(&e),
        }
    }

    /// The verdict a failed schema read stands for. An error SQLite did not
    /// raise as damage or as a passing condition is about what the file says
    /// (a name that is not text), so it counts as hostile: never as damage,
    /// which would invite a repair.
    pub fn of_error(error: &rusqlite::Error) -> Self {
        match error.sqlite_error_code() {
            Some(ErrorCode::DatabaseCorrupt | ErrorCode::NotADatabase) => {
                Self::Unreadable(error.to_string())
            }
            Some(
                ErrorCode::DatabaseBusy
                | ErrorCode::DatabaseLocked
                | ErrorCode::SystemIoFailure
                | ErrorCode::CannotOpen
                | ErrorCode::OperationInterrupted
                | ErrorCode::OutOfMemory
                | ErrorCode::PermissionDenied
                | ErrorCode::ReadOnly
                | ErrorCode::DiskFull
                | ErrorCode::FileLockingProtocolFailed,
            ) => Self::TryAgain(error.to_string()),
            _ => Self::Hostile(RefusedSchemaObject {
                what: "a table list Stalagmight cannot read",
                name: String::new(),
            }),
        }
    }

    /// `Ok` for a clean schema; otherwise the refusal as an error whose chain
    /// holds the [`RefusedSchemaObject`] when there is one.
    pub fn into_result(self) -> anyhow::Result<()> {
        match self {
            Self::Clean => Ok(()),
            Self::Hostile(refused) => Err(anyhow::Error::new(refused)),
            Self::Unreadable(why) => Err(anyhow::anyhow!("the file is damaged ({why})")),
            Self::TryAgain(why) => Err(anyhow::anyhow!("{why}")),
        }
    }
}

/// The refused object in words, naming it when the file gives it a name:
/// `a trigger named "t"`. The name is the file's own text, made safe to show.
pub fn describe_refused(refused: &RefusedSchemaObject) -> String {
    let name = refused.display_name();
    if name.is_empty() {
        refused.what.to_owned()
    } else {
        format!("{} named \"{name}\"", refused.what)
    }
}

/// Defensive mode on, and only innocuous functions callable from the schema.
fn harden(conn: &Connection) -> rusqlite::Result<()> {
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, true)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
    Ok(())
}

/// SQLite's settings for reading an untrusted file: no memory mapping, cell
/// sizes checked as pages are read, sorts on disk, no value longer than
/// `max_value_bytes`, and every statement interrupted once `deadline` has
/// passed.
pub(super) fn bound(
    conn: &mut Connection,
    max_value_bytes: i32,
    deadline: Duration,
) -> rusqlite::Result<()> {
    harden(conn)?;
    conn.set_limit(Limit::SQLITE_LIMIT_LENGTH, max_value_bytes)?;
    if let Some(expires) = Instant::now().checked_add(deadline) {
        conn.progress_handler(1_000, Some(move || Instant::now() >= expires))?;
    }
    conn.execute_batch(
        "PRAGMA mmap_size = 0; PRAGMA cell_size_check = ON; PRAGMA temp_store = FILE;",
    )
}
