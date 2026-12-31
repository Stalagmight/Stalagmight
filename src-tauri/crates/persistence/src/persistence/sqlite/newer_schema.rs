//! Refusing a `.stalx` saved by a newer schema than this build knows (#649).
//!
//! This build reads a file with the columns and tables it knows, and every save
//! rebuilds the file from scratch at [`SCHEMA_VERSION`] (`save_project` in
//! `core::state::project_io` writes a fresh temp file and renames it over the
//! original). Anything a newer schema added would be dropped without a word, and
//! the open itself already writes into the file (the migration path's history
//! cleanup, `init_schema`'s `CREATE TABLE IF NOT EXISTS`).
//!
//! So the project openers (`open` on an existing file, `open_existing`,
//! `open_existing_untrusted`, `open_readonly`) refuse such a file twice over:
//!
//! - [`check_header_not_newer`] reads the first bytes before SQLite opens the
//!   file. That is the only check that can name a JSON `.stalx` (to SQLite it is
//!   "not a database", which the app reports as corruption), and it answers for
//!   a newer SQLite file whose journal or unfamiliar schema objects would stop
//!   the checks behind it. It also runs before a read-write open can replay a
//!   journal left beside the file into it.
//! - [`check_not_newer`] asks the open connection, right after `check_schema`
//!   and before anything writes to the file, migrates it or validates it. It
//!   covers files that carry their version only in the project row.
//!
//! Read-only metadata probes still list newer SQLite files in Recents. A probe
//! that needs to roll back a journal checks the header before opening writable.
//!
//! The refusal is [`NewerSchema`], which rides inside the open error so callers
//! can `downcast_ref` it to tell it apart from corruption or an I/O failure. It
//! lives in `stalagmight-models` because the load and SpeleoDB errors carry it to
//! the frontend too.

use std::io::Read as _;
use std::path::Path;

use rusqlite::types::ValueRef;
use rusqlite::Connection;

pub use crate::models::NewerSchema;

use super::SCHEMA_VERSION;

/// The first 16 bytes of every SQLite database file.
pub(super) const SQLITE_HEADER: &[u8; 16] = b"SQLite format 3\0";

/// The version a JSON `.stalx` is refused with. The JSON format counts its own
/// versions from 2, which beside [`SCHEMA_VERSION`] would read as an OLDER file,
/// so the refusal names the first version past every SQLite schema.
const JSON_FORMAT_FOUND: i32 = SCHEMA_VERSION + 1;

/// How much of a file the header checks read: both headers, with room for the
/// whitespace a pretty-printed JSON file may start with.
const HEADER_BYTES: u64 = 4096;

/// Refuse the file at `path` if its first bytes say a newer Stalagmight saved
/// it: a JSON `.stalx`, or an SQLite one stamped above [`SCHEMA_VERSION`].
///
/// Call it before SQLite opens an existing file. A file that cannot be read, or
/// is neither, passes: the open that follows reports what is wrong with it.
pub fn check_header_not_newer(path: &Path) -> Result<(), NewerSchema> {
    let header = read_header(path);
    if is_json_stalx(&header) {
        return Err(refusal(path, JSON_FORMAT_FOUND));
    }
    match sqlite_stamp(&header) {
        Some(found) if found > SCHEMA_VERSION => Err(refusal(path, found)),
        _ => Ok(()),
    }
}

/// [`check_header_not_newer`] for the metadata probes, which still read a newer
/// SQLite file so that it stays listed: refuses only the JSON format.
pub(super) fn check_not_json(path: &Path) -> Result<(), NewerSchema> {
    if is_json_stalx(&read_header(path)) {
        return Err(refusal(path, JSON_FORMAT_FOUND));
    }
    Ok(())
}

fn refusal(path: &Path, found: i32) -> NewerSchema {
    NewerSchema {
        file: display_file_name(path),
        found,
        supported: SCHEMA_VERSION,
    }
}

/// The start of the file at `path`, or nothing when it cannot be read. Only a
/// regular file is opened, so a FIFO cannot block the check.
fn read_header(path: &Path) -> Vec<u8> {
    let mut header = Vec::new();
    if std::fs::metadata(path).is_ok_and(|meta| meta.is_file()) {
        let read = super::probe::open_regular(path, false)
            .and_then(|file| Ok(file.take(HEADER_BYTES).read_to_end(&mut header)?));
        if let Err(error) = read {
            tracing::debug!(%error, path = %path.display(), "could not read the file's header");
        }
    }
    header
}

/// The `PRAGMA user_version` an SQLite file's header stores, which SQLite keeps
/// as a big-endian integer in bytes 60 to 63.
pub(crate) fn sqlite_stamp(header: &[u8]) -> Option<i32> {
    if !header.starts_with(SQLITE_HEADER) {
        return None;
    }
    let stamp = header.get(60..64)?.try_into().ok()?;
    Some(i32::from_be_bytes(stamp))
}

/// Whether the file starts like a JSON `.stalx`: `{"format":"stalx","version":`,
/// with JSON whitespace allowed around every token and a byte order mark allowed
/// before the first. Only integer versions from 2 onward use this format.
fn is_json_stalx(header: &[u8]) -> bool {
    let mut rest = header.strip_prefix(b"\xEF\xBB\xBF").unwrap_or(header);
    let tokens: [&[u8]; 7] = [
        b"{",
        b"\"format\"",
        b":",
        b"\"stalx\"",
        b",",
        b"\"version\"",
        b":",
    ];
    for token in tokens {
        while let [b' ' | b'\t' | b'\n' | b'\r', after @ ..] = rest {
            rest = after;
        }
        match rest.strip_prefix(token) {
            Some(after) => rest = after,
            None => return false,
        }
    }
    let whitespace = |byte: &u8| matches!(byte, b' ' | b'\t' | b'\n' | b'\r');
    let version = &rest[rest.iter().take_while(|b| whitespace(b)).count()..];
    let digits = version.iter().take_while(|b| b.is_ascii_digit()).count();
    // Compare the decimal spelling directly, including future versions too
    // large for a machine integer. JSON integers cannot have leading zeroes.
    digits > 0
        && version[0] != b'0'
        && (digits > 1 || version[0] >= b'2')
        && version
            .get(digits)
            .is_none_or(|b| whitespace(b) || matches!(b, b',' | b'}'))
}

/// The name (no directory) of the file `conn` has open, or an empty string for
/// a connection with no file behind it.
pub(crate) fn file_name_of(conn: &Connection) -> String {
    conn.path()
        .map_or_else(String::new, |path| display_file_name(Path::new(path)))
}

/// Bound file-controlled text before quoting a name in an error.
pub fn display_file_name(path: &Path) -> String {
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    crate::models::sanitize_display_text(&name, 120).replace(['\'', '"'], "")
}

/// The schema version `conn`'s file was written at, by the rule
/// `ensure_schema_version` and the `stalx-reader` crate both use:
/// `PRAGMA user_version`, or, when that is 0 (files from before the pragma), the
/// `project.schema_version` column. A value that cannot be read counts as 0, so
/// a damaged file reaches the integrity check that names its real problem.
///
/// Run only after [`super::check_schema`]: it reads `pragma_table_info`, which a
/// hostile file could otherwise shadow.
pub(super) fn file_schema_version(conn: &Connection) -> rusqlite::Result<i32> {
    let stamped: i32 = conn
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    if stamped != 0 {
        return Ok(stamped);
    }
    let has_column = conn
        .query_row(
            "SELECT COUNT(*) FROM pragma_table_info('project') WHERE name = 'schema_version' COLLATE NOCASE",
            [],
            |row| row.get::<_, i64>(0),
        )
        .is_ok_and(|count| count > 0);
    if !has_column {
        return Ok(0);
    }
    // Read loosely: the column may hold any storage type in a damaged file.
    conn.query_row("SELECT schema_version FROM project LIMIT 1", [], |row| {
        Ok(match row.get_ref(0)? {
            // Out of `i32` range is no version any build wrote; the migration
            // path reads it as 0 as well (`get_project_schema_version` fails).
            ValueRef::Integer(v) => i32::try_from(v).unwrap_or(0),
            _ => 0,
        })
    })
    .or_else(|error| match error.sqlite_error_code() {
        // Resource limits must stop the open before an unrestricted migration.
        Some(rusqlite::ErrorCode::TooBig | rusqlite::ErrorCode::OperationInterrupted) => Err(error),
        _ => Ok(0),
    })
}

/// Refuse `conn`'s file if a newer schema than [`SCHEMA_VERSION`] wrote it.
/// Call it right after [`super::check_schema`] on every project open of an
/// existing file, before anything writes to or validates it.
pub(super) fn check_not_newer(conn: &Connection) -> anyhow::Result<()> {
    let found = file_schema_version(conn)?;
    if found > SCHEMA_VERSION {
        return Err(NewerSchema {
            file: file_name_of(conn),
            found,
            supported: SCHEMA_VERSION,
        }
        .into());
    }
    Ok(())
}
