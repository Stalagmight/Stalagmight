//! Rebuilding a damaged legacy (SQLite) survey into a new database, for "Export
//! Salvageable Data": the rows of the tables 0.6.0 had are copied into tables
//! defined here, and the frozen reader opens the result like any old project.
//! The damaged file is only read, and its schema never replayed.
//!
//! Past an unreadable schema this needs `writable_schema`, which defensive mode
//! blocks and which stops SQLite comparing an entry's name with its SQL. So
//! [`check_entries`] and [`readable_columns`] vet the file before a table is
//! read, and only stored columns of ordinary tables are, past every index.

use std::path::Path;
use std::time::{Duration, Instant};

use rusqlite::config::DbConfig;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{Connection, ErrorCode, OpenFlags};

use stalagmight_legacy::models::MAX_LINE_ID;

use super::recovery::RefusedSchemaObject;
use super::schema_verdict::{bound, SchemaVerdict, MAX_SURVEY_VALUE_BYTES};
use stalagmight_legacy::persistence::legacy_gaps::cut_at_missing_shots_before;

/// What a row costs in the file beside its text and blobs, at the least: its
/// cell pointer, size and record header.
const MIN_ROW_BYTES: u64 = 4;

/// The rounds of [`drop_orphans`]: each can only orphan rows of tables further
/// from `sections`, and the references are two tables deep.
const ORPHAN_ROUNDS: usize = 4;

/// A table 0.6.0 wrote (schema v18).
struct Table {
    name: &'static str,
    /// What its rows are, for the notes a person reads.
    rows: &'static str,
    columns: &'static [(&'static str, &'static str)],
    constraints: &'static [&'static str],
    /// Whether the rows are survey data to carry over. The rest (undo history,
    /// SpeleoDB link and progress, view toggles, import history) starts empty.
    copied: bool,
}

const SECTION_FK: &str = "FOREIGN KEY (section_id) REFERENCES sections(id) ON DELETE CASCADE";
const A_FK: &str = "FOREIGN KEY (station_a_section) REFERENCES sections(id) ON DELETE CASCADE";
const B_FK: &str = "FOREIGN KEY (station_b_section) REFERENCES sections(id) ON DELETE CASCADE";
const HISTORY: &[(&str, &str)] = &[
    ("id", "INTEGER PRIMARY KEY"),
    ("sequence", "INTEGER NOT NULL"),
    ("command_json", "BLOB NOT NULL"),
    ("undo_data_json", "BLOB NOT NULL"),
    ("executed_at", "TEXT NOT NULL"),
];
const KEY_VALUE: &[(&str, &str)] = &[("key", "TEXT PRIMARY KEY"), ("value", "TEXT NOT NULL")];
const HASHES: &[(&str, &str)] = &[
    ("id", "INTEGER PRIMARY KEY"),
    ("hash", "TEXT NOT NULL UNIQUE"),
];

/// Columns later versions added, which the frozen reader's migration adds to an
/// older file itself. Any other column every version had: one that is missing is
/// damage, and is put back empty.
const ADDED_LATER: &[(&str, &str)] = &[
    ("project", "next_closure_id"),
    ("sections", "direction"),
    ("sections", "quality"),
    ("sections", "reverse_parity"),
    ("sections", "gauge_shot_uuid"),
    ("sections", "gauge_neighbour_uuid"),
    ("sections", "azimuth_north"),
    ("sections", "azimuth_correction"),
    ("sections", "azimuth_source"),
    ("sections", "azimuth_epoch_year"),
    ("shots", "kind"),
    ("shots", "uuid"),
    ("loop_closures", "closure_id"),
    ("loop_closures", "strategy"),
    ("loop_closures", "is_aligned"),
    ("resolved_warnings", "shot_uuid"),
];

/// Tables every version of the file had.
const ALWAYS: &[&str] = &[
    "project",
    "sections",
    "shots",
    "station_merges",
    "zero_datums",
];

/// Tables a file of the last version may lack: they came without a new one.
const OPTIONAL: &[&str] = &[
    "station_names",
    "station_ids",
    "credit_people",
    "credit_sections",
    "shot_credits",
    "zero_datum_extras",
    "cave_sections",
    "cave_section_lines",
];

/// The first version whose shots store a kind; older ones store a flag.
const FIRST_WITH_KIND: i32 = 13;

/// The oldest version a rebuilt file can stand for: what the steps before it
/// add (foreign keys, compressed history) it already has.
const OLDEST: i32 = 3;

const PROJECT: Table = Table {
    name: "project",
    rows: "project details",
    columns: &[
        ("id", "INTEGER PRIMARY KEY"),
        ("name", "TEXT NOT NULL"),
        ("location", "TEXT"),
        ("created_at", "TEXT NOT NULL"),
        ("modified_at", "TEXT NOT NULL"),
        ("schema_version", "INTEGER NOT NULL"),
        ("next_closure_id", "INTEGER NOT NULL DEFAULT 1"),
    ],
    constraints: &[],
    copied: true,
};

const TABLES: &[Table] = &[
    PROJECT,
    Table {
        name: "sections",
        rows: "lines",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("name", "TEXT"),
            ("surveyor", "TEXT"),
            ("date", "TEXT"),
            ("color", "TEXT NOT NULL"),
            ("direction", "TEXT NOT NULL DEFAULT 'in'"),
            ("quality", "REAL NOT NULL DEFAULT 1.0"),
            ("reverse_parity", "INTEGER NOT NULL DEFAULT 0"),
            ("gauge_shot_uuid", "TEXT"),
            ("gauge_neighbour_uuid", "TEXT"),
            ("azimuth_north", "TEXT"),
            ("azimuth_correction", "REAL"),
            ("azimuth_source", "TEXT"),
            ("azimuth_epoch_year", "INTEGER"),
            ("created_at", "TEXT NOT NULL"),
        ],
        constraints: &[],
        copied: true,
    },
    Table {
        name: "shots",
        rows: "shots",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("section_id", "INTEGER NOT NULL"),
            ("sequence_order", "INTEGER NOT NULL"),
            ("azimuth_in", "REAL NOT NULL"),
            ("azimuth_out", "REAL NOT NULL"),
            ("length", "REAL NOT NULL"),
            ("depth_in", "REAL NOT NULL"),
            ("depth_out", "REAL NOT NULL"),
            ("pitch_in", "REAL"),
            ("pitch_out", "REAL"),
            ("left_distance", "REAL"),
            ("right_distance", "REAL"),
            ("up_distance", "REAL"),
            ("down_distance", "REAL"),
            ("comment", "TEXT"),
            ("kind", "INTEGER NOT NULL DEFAULT 0"),
            ("marker_index", "INTEGER"),
            ("temperature", "REAL"),
            ("uuid", "TEXT"),
        ],
        constraints: &["UNIQUE(section_id, sequence_order)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "station_merges",
        rows: "station merges",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("station_a_section", "INTEGER NOT NULL"),
            ("station_a_index", "INTEGER NOT NULL"),
            ("station_b_section", "INTEGER NOT NULL"),
            ("station_b_index", "INTEGER NOT NULL"),
            ("merged_at", "TEXT NOT NULL"),
        ],
        constraints: &[A_FK, B_FK],
        copied: true,
    },
    Table {
        name: "zero_datums",
        rows: "zero datums",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("latitude", "REAL NOT NULL"),
            ("longitude", "REAL NOT NULL"),
            ("depth_reference", "REAL NOT NULL"),
        ],
        constraints: &["UNIQUE(section_id, station_index)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "section_offsets",
        rows: "line positions",
        columns: &[
            ("section_id", "INTEGER PRIMARY KEY"),
            ("offset_x", "REAL NOT NULL"),
            ("offset_y", "REAL NOT NULL"),
        ],
        constraints: &[SECTION_FK],
        copied: true,
    },
    Table {
        name: "station_offsets",
        rows: "moved stations",
        columns: &[
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("offset_x", "REAL NOT NULL"),
            ("offset_y", "REAL NOT NULL"),
            ("offset_z", "REAL NOT NULL"),
        ],
        constraints: &["PRIMARY KEY (section_id, station_index)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "station_comments",
        rows: "station comments",
        columns: &[
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("comment", "TEXT NOT NULL"),
        ],
        constraints: &["PRIMARY KEY (section_id, station_index)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "loop_closures",
        rows: "loop closures",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("station_a_section", "INTEGER NOT NULL"),
            ("station_a_index", "INTEGER NOT NULL"),
            ("station_b_section", "INTEGER NOT NULL"),
            ("station_b_index", "INTEGER NOT NULL"),
            ("path_length", "REAL NOT NULL"),
            ("misclosure_distance", "REAL NOT NULL"),
            ("error_percentage", "REAL NOT NULL"),
            ("horizontal_misclosure", "REAL NOT NULL"),
            ("vertical_misclosure", "REAL NOT NULL"),
            ("closure_id", "INTEGER NOT NULL DEFAULT 0"),
            ("strategy", "TEXT NOT NULL DEFAULT 'Batch'"),
            ("is_aligned", "INTEGER NOT NULL DEFAULT 0"),
        ],
        constraints: &[A_FK, B_FK],
        copied: true,
    },
    Table {
        name: "project_settings",
        rows: "project settings",
        columns: KEY_VALUE,
        constraints: &[],
        copied: true,
    },
    Table {
        name: "resolved_warnings",
        rows: "ignored warnings",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("section_id", "INTEGER NOT NULL"),
            ("shot_id", "INTEGER NOT NULL"),
            ("warning_code", "TEXT NOT NULL"),
            ("resolved_at", "TEXT NOT NULL"),
            ("resolved_comment", "TEXT"),
            ("shot_uuid", "TEXT"),
        ],
        constraints: &["UNIQUE(section_id, shot_id, warning_code)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "station_names",
        rows: "station names",
        columns: &[
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("name", "TEXT NOT NULL"),
        ],
        constraints: &["PRIMARY KEY (section_id, station_index)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "station_ids",
        rows: "station IDs",
        columns: &[
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("station_id", "INTEGER NOT NULL"),
        ],
        constraints: &["PRIMARY KEY (section_id, station_index)", SECTION_FK],
        copied: true,
    },
    Table {
        name: "credit_people",
        rows: "people credited",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("name", "TEXT NOT NULL"),
            ("email", "TEXT"),
        ],
        constraints: &[],
        copied: true,
    },
    Table {
        name: "credit_sections",
        rows: "line credits",
        columns: &[
            ("section_id", "INTEGER PRIMARY KEY"),
            ("surveyor", "TEXT"),
            ("date", "TEXT"),
        ],
        constraints: &[],
        copied: true,
    },
    Table {
        name: "shot_credits",
        rows: "shot credits",
        columns: &[
            ("section_id", "INTEGER NOT NULL"),
            ("shot_uuid", "TEXT NOT NULL"),
            ("date", "TEXT"),
            ("surveyors", "TEXT NOT NULL DEFAULT ''"),
            ("explorers", "TEXT NOT NULL DEFAULT ''"),
        ],
        constraints: &["PRIMARY KEY (section_id, shot_uuid)"],
        copied: true,
    },
    Table {
        name: "zero_datum_extras",
        rows: "GPS fixes",
        columns: &[
            ("position", "INTEGER PRIMARY KEY"),
            ("section_id", "INTEGER NOT NULL"),
            ("station_index", "INTEGER NOT NULL"),
            ("shot_uuid", "TEXT"),
            ("in_zero_datums", "INTEGER NOT NULL"),
            ("latitude", "REAL"),
            ("longitude", "REAL"),
            ("depth_reference", "REAL"),
            ("accuracy_m", "REAL"),
            ("start_shot_uuid", "TEXT"),
            ("entrance", "INTEGER"),
        ],
        constraints: &[],
        copied: true,
    },
    Table {
        name: "cave_sections",
        rows: "sections",
        columns: &[
            ("id", "INTEGER PRIMARY KEY"),
            ("name", "TEXT NOT NULL"),
            ("color", "TEXT NOT NULL"),
            ("position", "INTEGER NOT NULL"),
        ],
        constraints: &[],
        copied: true,
    },
    Table {
        name: "cave_section_lines",
        rows: "section members",
        columns: &[
            ("line_id", "INTEGER PRIMARY KEY"),
            ("cave_section_id", "INTEGER NOT NULL"),
        ],
        constraints: &[
            "FOREIGN KEY (line_id) REFERENCES sections(id) ON DELETE CASCADE",
            "FOREIGN KEY (cave_section_id) REFERENCES cave_sections(id) ON DELETE CASCADE",
        ],
        copied: true,
    },
    Table {
        name: "speleo_link",
        rows: "",
        columns: &[
            ("id", "INTEGER PRIMARY KEY CHECK (id = 1)"),
            ("endpoint", "TEXT NOT NULL"),
            ("project_id", "TEXT NOT NULL"),
            ("project_name", "TEXT NOT NULL"),
            ("base_commit_sha", "TEXT"),
            ("has_unpushed_edits", "INTEGER NOT NULL DEFAULT 0"),
            ("last_edit_at", "TEXT"),
            ("last_verify_at", "TEXT"),
            ("undo_mode", "TEXT"),
        ],
        constraints: &[],
        copied: false,
    },
    Table {
        name: "speleo_undo_chain",
        rows: "",
        columns: &[
            ("id", "INTEGER PRIMARY KEY CHECK (id = 1)"),
            ("unwound_from_sha", "TEXT NOT NULL"),
        ],
        constraints: &[],
        copied: false,
    },
    Table {
        name: "speleo_undo_watermark",
        rows: "",
        columns: &[
            ("id", "INTEGER PRIMARY KEY CHECK (id = 1)"),
            ("inherited_through", "TEXT NOT NULL"),
        ],
        constraints: &[],
        copied: false,
    },
    Table {
        name: "undo_stack",
        rows: "",
        columns: HISTORY,
        constraints: &[],
        copied: false,
    },
    Table {
        name: "redo_stack",
        rows: "",
        columns: HISTORY,
        constraints: &[],
        copied: false,
    },
    Table {
        name: "display_settings",
        rows: "",
        columns: KEY_VALUE,
        constraints: &[],
        copied: false,
    },
    Table {
        name: "imported_file_hashes",
        rows: "",
        columns: HASHES,
        constraints: &[],
        copied: false,
    },
    Table {
        name: "imported_section_hashes",
        rows: "",
        columns: HASHES,
        constraints: &[],
        copied: false,
    },
];

/// Why a file could not be rebuilt.
#[derive(Debug)]
pub(super) enum RebuildError {
    /// Its schema could run SQL the file chose; nothing was read from it.
    Hostile(RefusedSchemaObject),
    /// It could not be read, or took too long.
    Failed(String),
}

impl From<rusqlite::Error> for RebuildError {
    fn from(e: rusqlite::Error) -> Self {
        if e.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) {
            return Self::Failed("reading the file took too long".to_owned());
        }
        Self::Failed(e.to_string())
    }
}

/// Copy what can be read of the survey in the SQLite file at `damaged` (a
/// private copy, only read) into a new database at `rebuilt`. `whole_schema`
/// says the schema check finished clean; otherwise SQLite skips the entries it
/// cannot read. Returns what is missing, in words for a person.
pub(super) fn rebuild(
    damaged: &Path,
    rebuilt: &Path,
    whole_schema: bool,
    max_bytes: u64,
    deadline: Duration,
) -> Result<Vec<String>, RebuildError> {
    let started = Instant::now();
    let expires = started.checked_add(deadline);
    let remaining = || {
        deadline
            .checked_sub(started.elapsed())
            .filter(|left| !left.is_zero())
            .ok_or_else(|| RebuildError::Failed("rebuilding the survey took too long".into()))
    };
    let from = open_damaged(damaged, whole_schema, remaining()?)?;
    let stamped: i32 = from
        .query_row("PRAGMA user_version", [], |row| row.get(0))
        .unwrap_or(0);
    let version = version_of(&from, stamped)?;
    let stand_ins = StandIns {
        now: chrono::Utc::now().to_rfc3339(),
        version,
    };
    let mut budget = Budget::of(damaged);

    let mut to = Connection::open(rebuilt)?;
    bound(&mut to, i32::MAX, remaining()?)?;
    super::legacy_settle::limit_pages(&to, max_bytes)
        .map_err(|e| RebuildError::Failed(e.to_string()))?;
    to.execute_batch("PRAGMA foreign_keys = OFF; PRAGMA synchronous = OFF; BEGIN;")?;
    let mut notes = Vec::new();
    let mut shots_lost = false;
    for table in TABLES {
        remaining()?;
        let columns = if table.copied {
            readable_columns(&from, table.name)?
        } else {
            None
        };
        let Some(columns) = columns.filter(|columns| !columns.is_empty()) else {
            to.execute_batch(&create(table, None))?;
            if is_expected(table, version) {
                notes.push(format!(
                    "The file has no list of {}, so none could be read.",
                    table.rows
                ));
            }
            continue;
        };
        let plan = Plan::of(table, columns, version);
        to.execute_batch(&create(table, Some(&plan.columns())))?;
        let copied = copy_rows(&from, &to, table, &plan, &stand_ins, &mut budget)?;
        notes.extend(copied.notes);
        shots_lost |= table.name == "shots" && copied.lost;
    }
    drop_orphans(&to, &mut notes)?;
    notes.extend(cut_at_missing_shots_before(&to, shots_lost, expires)?);
    ensure_project_row(&to, &stand_ins, &mut notes)?;
    to.execute("UPDATE project SET schema_version = ?1", [version])?;
    let stamp = if stamped > 0 { version } else { 0 };
    to.pragma_update(None, "user_version", stamp)?;
    remaining()?;
    to.execute_batch("COMMIT;")?;
    Ok(notes)
}

/// Whether a file of `version` has `table`, so that its absence is a loss.
fn is_expected(table: &Table, version: i32) -> bool {
    table.copied
        && (ALWAYS.contains(&table.name)
            || (version >= stalagmight_legacy::SUPPORTED_SCHEMA_VERSION
                && !OPTIONAL.contains(&table.name)))
}

/// The version whose migrations the rebuilt file still needs: what the file
/// says, unless it says nothing or its shots contradict it. Too old a guess only
/// repeats steps that find nothing to do; too new a one skips them for good.
fn version_of(from: &Connection, stamped: i32) -> Result<i32, RebuildError> {
    let has = |table, column: &str| -> Result<bool, RebuildError> {
        Ok(readable_columns(from, table)?
            .is_some_and(|c| c.iter().any(|c| c.eq_ignore_ascii_case(column))))
    };
    let newest = stalagmight_legacy::SUPPORTED_SCHEMA_VERSION;
    let looks = if has("shots", "is_virtual")? {
        OLDEST
    } else if has("shots", "is_reference")? {
        OLDEST + 1
    } else if has("sections", "azimuth_north")? {
        newest
    } else if has("shots", "kind")? || readable_columns(from, "shots")?.is_none() {
        FIRST_WITH_KIND
    } else {
        OLDEST
    };
    let row: i64 = if stamped <= 0 && has("project", "schema_version")? {
        from.query_row(
            "SELECT schema_version FROM main.project NOT INDEXED LIMIT 1",
            [],
            |row| row.get(0),
        )
        .unwrap_or(0)
    } else {
        0
    };
    let says = if stamped > 0 {
        stamped
    } else {
        i32::try_from(row).unwrap_or(0)
    };
    let contradicted = says >= FIRST_WITH_KIND && looks < FIRST_WITH_KIND;
    let version = if says <= 0 || contradicted {
        looks
    } else {
        says
    };
    Ok(version.clamp(OLDEST, newest))
}

/// Open the damaged file read-only, checked so that reading its tables runs
/// nothing of its own.
fn open_damaged(
    path: &Path,
    whole_schema: bool,
    deadline: Duration,
) -> Result<Connection, RebuildError> {
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )?;
    bound(&mut conn, MAX_SURVEY_VALUE_BYTES, deadline)?;
    if whole_schema {
        return match SchemaVerdict::of(&conn) {
            SchemaVerdict::Clean => Ok(conn),
            SchemaVerdict::Hostile(refused) => Err(RebuildError::Hostile(refused)),
            SchemaVerdict::Unreadable(why) | SchemaVerdict::TryAgain(why) => {
                Err(RebuildError::Failed(why))
            }
        };
    }
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_TRUSTED_SCHEMA, false)?;
    conn.set_db_config(DbConfig::SQLITE_DBCONFIG_DEFENSIVE, false)?;
    conn.execute_batch("PRAGMA writable_schema = ON;")?;
    check_entries(&conn)?;
    Ok(conn)
}

/// What a file whose schema SQLite cannot read in full holds that Stalagmight
/// never creates, if anything: tampering that the usual check, which fails on
/// such a file, can only report as damage. `None` when nothing else is known.
pub(super) fn tampering_behind_damage(path: &Path) -> Option<RefusedSchemaObject> {
    match open_damaged(path, false, Duration::from_mins(5)) {
        Err(RebuildError::Hostile(refused)) => Some(refused),
        Ok(_) | Err(RebuildError::Failed(_)) => None,
    }
}

/// Refuse the file unless every schema entry SQLite could load is a plain table
/// or index stored under its own name. Reads as far as the damage, which is as
/// far as SQLite itself loaded.
fn check_entries(conn: &Connection) -> Result<(), RebuildError> {
    let text = |value: ValueRef<'_>| match value {
        ValueRef::Text(t) => std::str::from_utf8(t).ok().map(str::to_owned),
        _ => None,
    };
    let mut stmt = conn.prepare("SELECT type, name, rootpage, sql FROM sqlite_master")?;
    let mut rows = stmt.query([])?;
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => return Ok(()),
            Err(e) if e.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) => {
                return Err(e.into());
            }
            Err(_) => return Ok(()),
        };
        let (kind, name) = (text(row.get_ref(0)?), text(row.get_ref(1)?));
        let sql = match row.get_ref(3)? {
            ValueRef::Null => None,
            value => Some(text(value).unwrap_or_default()),
        };
        let on_a_page = matches!(row.get_ref(2)?, ValueRef::Integer(page) if page > 0);
        if let Some(what) =
            refused_entry(kind.as_deref(), name.as_deref(), sql.as_deref(), on_a_page)
        {
            return Err(RebuildError::Hostile(RefusedSchemaObject {
                what,
                name: name.unwrap_or_default(),
            }));
        }
    }
}

/// What is wrong with one schema entry, or `None` when SQLite makes of it only
/// a plain table or index called `name`, or nothing at all.
fn refused_entry(
    kind: Option<&str>,
    name: Option<&str>,
    sql: Option<&str>,
    on_a_page: bool,
) -> Option<&'static str> {
    const UNEXPECTED: &str = "a schema object of an unexpected type";
    let (Some(kind), Some(name)) = (kind, name) else {
        return Some(UNEXPECTED);
    };
    match kind {
        "table" | "index" => {}
        "view" => return Some("a view"),
        "trigger" => return Some("a trigger"),
        _ => return Some(UNEXPECTED),
    }
    // No SQL: the automatic index of a UNIQUE or PRIMARY KEY.
    let Some(sql) = sql else {
        return (kind != "index" || !name.starts_with("sqlite_autoindex_")).then_some(UNEXPECTED);
    };
    let (declared_kind, rest) = if let Some(rest) = sql.strip_prefix("CREATE TABLE ") {
        ("table", rest)
    } else if let Some(rest) = sql.strip_prefix("CREATE INDEX ") {
        ("index", rest)
    } else if let Some(rest) = sql.strip_prefix("CREATE UNIQUE INDEX ") {
        ("index", rest)
    } else {
        return definition_in(sql);
    };
    if kind != declared_kind {
        return Some(UNEXPECTED);
    }
    if declared_name(rest).as_deref() != Some(name) {
        return Some("a table or index stored under another name");
    }
    if name.to_ascii_lowercase().starts_with("pragma_") {
        return Some("an object named like a SQLite pragma");
    }
    (!on_a_page).then_some("a virtual table")
}

/// What SQLite could make of `sql`, which is not a table or index in the form
/// SQLite itself stores. `None` for damaged text: SQLite skips the entry.
/// Comments are read past, and a text that never ends one is not trusted.
fn definition_in(sql: &str) -> Option<&'static str> {
    const UNEXPECTED: &str = "an unexpected definition";
    let Some(sql) = without_comments(sql) else {
        return Some(UNEXPECTED);
    };
    let mut words = sql
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .filter(|word| !word.is_empty())
        .map(str::to_ascii_uppercase);
    if words.next().as_deref() != Some("CREATE") {
        return None;
    }
    words.find_map(|word| match word.as_str() {
        "TRIGGER" => Some("a trigger"),
        "VIEW" => Some("a view"),
        "VIRTUAL" => Some("a virtual table"),
        "TABLE" | "INDEX" => Some(UNEXPECTED),
        _ => None,
    })
}

/// `sql` with every comment replaced by a space, or `None` when one never ends.
/// Quotes are not looked at: a comment mark inside one can only hide words from
/// a definition that is not in its stored form anyway, so those words are kept.
fn without_comments(sql: &str) -> Option<String> {
    let mut out = String::with_capacity(sql.len());
    let mut rest = sql;
    while let Some(at) = rest.find("/*").into_iter().chain(rest.find("--")).min() {
        let (before, comment) = rest.split_at(at);
        out.push_str(before);
        out.push(' ');
        rest = if let Some(block) = comment.strip_prefix("/*") {
            block.split_once("*/")?.1
        } else {
            comment.split_once('\n').map_or("", |(_, after)| after)
        };
    }
    out.push_str(rest);
    Some(out)
}

/// The name a definition gives its object: `rest` is the SQL after `CREATE
/// TABLE ` or `CREATE INDEX `. SQLite quotes it with `"` after a rename.
fn declared_name(rest: &str) -> Option<String> {
    if let Some(quoted) = rest.strip_prefix('"') {
        return quoted.split_once('"').map(|(name, _)| name.to_owned());
    }
    let end = rest.find(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))?;
    (end > 0).then(|| rest[..end].to_owned())
}

/// The columns of `table` as SQLite loaded it, or `None` when it loaded no such
/// table. Refuses anything but an ordinary table whose columns are all stored:
/// reading any other could evaluate what the file says.
fn readable_columns(
    conn: &Connection,
    table: &'static str,
) -> Result<Option<Vec<String>>, RebuildError> {
    let refused = |what| {
        RebuildError::Hostile(RefusedSchemaObject {
            what,
            name: table.to_owned(),
        })
    };
    let mut stmt = conn.prepare(&format!("PRAGMA main.table_list(\"{table}\")"))?;
    let mut rows = stmt.query([])?;
    let Some(row) = rows.next()? else {
        return Ok(None);
    };
    if row.get_ref("type")? != ValueRef::Text(b"table") {
        return Err(refused("a table that is not an ordinary one"));
    }
    drop(rows);
    let mut stmt = conn.prepare(&format!("PRAGMA main.table_xinfo(\"{table}\")"))?;
    let mut rows = stmt.query([])?;
    let mut columns = Vec::new();
    while let Some(row) = rows.next()? {
        if row.get_ref("hidden")? != ValueRef::Integer(0) {
            return Err(refused("a table with a generated column"));
        }
        // A name that is not a plain word is none 0.6.0 ever used.
        if let ValueRef::Text(name) = row.get_ref("name")? {
            let plain = !name.is_empty()
                && name.len() <= 64
                && name.iter().all(|b| b.is_ascii_alphanumeric() || *b == b'_');
            if plain {
                columns.push(String::from_utf8_lossy(name).into_owned());
            }
        }
    }
    Ok(Some(columns))
}

/// The `CREATE TABLE` of `table` with the columns `present`, or all of them.
///
/// A file older than 0.6.0 lacks columns, or has ones a later build renamed;
/// its table is made with exactly those, so that the frozen reader's migration
/// finds the shape it expects.
fn create(table: &Table, present: Option<&[String]>) -> String {
    let known: Vec<String> = table
        .columns
        .iter()
        .filter(|(name, _)| present.is_none_or(|p| p.iter().any(|c| c.eq_ignore_ascii_case(name))))
        .map(|(name, decl)| format!("\"{name}\" {decl}"))
        .collect();
    let other = present.into_iter().flatten().filter_map(|column| {
        let is_known = table
            .columns
            .iter()
            .any(|(name, _)| column.eq_ignore_ascii_case(name));
        (!is_known).then(|| format!("\"{column}\""))
    });
    let absent = |word: &str| {
        table.columns.iter().any(|(name, _)| *name == word)
            && present.is_some_and(|p| !p.iter().any(|c| c.eq_ignore_ascii_case(word)))
    };
    let constraints = table
        .constraints
        .iter()
        .filter(|constraint| {
            !constraint
                .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                .any(absent)
        })
        .map(|constraint| (*constraint).to_owned());
    let body: Vec<String> = known.into_iter().chain(other).chain(constraints).collect();
    format!("CREATE TABLE \"{}\" ({});", table.name, body.join(", "))
}

/// The most a file can hold, against a damaged or crafted tree that lists the
/// same page many times over.
struct Budget(u64);

impl Budget {
    /// Twice the file's size: text stored as UTF-16 grows when read as UTF-8.
    fn of(path: &Path) -> Self {
        let bytes = std::fs::metadata(path).map_or(0, |m| m.len());
        Self(bytes.saturating_mul(2))
    }

    const fn spend(&mut self, bytes: u64) -> bool {
        match self.0.checked_sub(bytes) {
            Some(left) => {
                self.0 = left;
                true
            }
            None => false,
        }
    }
}

/// How the columns of a rebuilt table are filled.
struct Plan {
    /// Each column, its declaration here (empty for one only the file knows),
    /// and whether the file has it.
    filled: Vec<(String, &'static str, bool)>,
}

impl Plan {
    /// Every column the file has, and the ones it should have and does not.
    fn of(table: &Table, present: Vec<String>, version: i32) -> Self {
        let current = version >= stalagmight_legacy::SUPPORTED_SCHEMA_VERSION;
        let missing: Vec<_> = table
            .columns
            .iter()
            .filter(|(name, _)| !present.iter().any(|c| c.eq_ignore_ascii_case(name)))
            .filter(|(name, _)| current || !ADDED_LATER.contains(&(table.name, *name)))
            .map(|(name, decl)| ((*name).to_owned(), *decl, false))
            .collect();
        let declared = |column: &str| {
            table
                .columns
                .iter()
                .find(|(name, _)| column.eq_ignore_ascii_case(name))
                .map_or("", |(_, decl)| *decl)
        };
        let filled = present
            .into_iter()
            .map(|column| {
                let decl = declared(&column);
                (column, decl, true)
            })
            .chain(missing)
            .collect();
        Self { filled }
    }

    fn columns(&self) -> Vec<String> {
        self.filled.iter().map(|(name, ..)| name.clone()).collect()
    }
}

/// What stands in for a value a row cannot do without and does not have.
struct StandIns {
    now: String,
    version: i32,
}

impl StandIns {
    /// `None` when nothing honest can: a shot without a length is no shot.
    fn value(&self, table: &str, column: &str, decl: &str) -> Option<Value> {
        let text = |t: &str| Some(Value::Text(t.to_owned()));
        match (table, column) {
            ("project", "name") => text("Recovered project"),
            ("project", "schema_version") => Some(Value::Integer(i64::from(self.version))),
            ("sections", "color") => text("#808080"),
            ("project", "created_at" | "modified_at")
            | ("sections", "created_at")
            | ("station_merges", "merged_at") => text(&self.now),
            _ => {
                let (_, default) = decl.split_once("DEFAULT ")?;
                Some(default.parse().map_or_else(
                    |_| {
                        default.parse().map_or_else(
                            |_| Value::Text(default.trim_matches('\'').to_owned()),
                            Value::Real,
                        )
                    },
                    Value::Integer,
                ))
            }
        }
    }
}

/// `value` as the frozen reader can take it in this column, or `None` when it
/// cannot: it refuses a whole project over one value of the wrong type.
fn usable(table: &str, column: &str, decl: &str, value: ValueRef<'_>) -> Option<Value> {
    // It reads any kind of shot, and says which it did not know.
    if decl.is_empty() || (table, column) == ("shots", "kind") {
        return Value::try_from(value).ok().or_else(|| match value {
            ValueRef::Text(t) => Some(Value::Text(String::from_utf8_lossy(t).into_owned())),
            _ => None,
        });
    }
    let text = |t: &[u8]| String::from_utf8_lossy(t).into_owned();
    let largest = match (table, column) {
        ("sections", "id") => Some(i64::from(MAX_LINE_ID)),
        (
            _,
            "section_id" | "line_id" | "station_index" | "marker_index" | "station_a_section"
            | "station_a_index" | "station_b_section" | "station_b_index",
        ) => Some(i64::from(u32::MAX)),
        _ => None,
    };
    if decl.starts_with("INTEGER") {
        let number = match value {
            ValueRef::Integer(n) => n,
            ValueRef::Text(t) => text(t).trim().parse().ok()?,
            _ => return None,
        };
        if column == "azimuth_epoch_year" && i32::try_from(number).is_err() {
            return None;
        }
        return largest
            .is_none_or(|largest| (0..=largest).contains(&number))
            .then_some(Value::Integer(number));
    }
    if decl.starts_with("REAL") {
        return match value {
            ValueRef::Real(x) => Some(Value::Real(x)),
            ValueRef::Integer(n) => Some(Value::Integer(n)),
            ValueRef::Text(t) => text(t).trim().parse().ok().map(Value::Real),
            _ => None,
        };
    }
    if decl.starts_with("TEXT") {
        let t = match value {
            ValueRef::Text(t) => text(t),
            ValueRef::Integer(n) => n.to_string(),
            ValueRef::Real(x) => x.to_string(),
            _ => return None,
        };
        let is_read_as_time = matches!(
            (table, column),
            ("project", "created_at" | "modified_at") | ("station_merges", "merged_at")
        );
        return (!is_read_as_time || chrono::DateTime::parse_from_rfc3339(&t).is_ok())
            .then_some(Value::Text(t));
    }
    Value::try_from(value).ok()
}

/// What [`copy_rows`] did.
struct Copied {
    /// What is missing, in words for a person.
    notes: Vec<String>,
    /// Whether any row was lost.
    lost: bool,
}

/// Copy the rows of `table`, up to the first one that cannot be read. A value
/// the reader could not take is left blank or replaced where that is honest,
/// and costs its row where it is not.
fn copy_rows(
    from: &Connection,
    to: &Connection,
    table: &Table,
    plan: &Plan,
    stand_ins: &StandIns,
    budget: &mut Budget,
) -> Result<Copied, RebuildError> {
    let list = |columns: &mut dyn Iterator<Item = &String>| {
        columns
            .map(|c| format!("\"{c}\""))
            .collect::<Vec<_>>()
            .join(", ")
    };
    let into = list(&mut plan.filled.iter().map(|(name, ..)| name));
    let present = list(
        &mut plan
            .filled
            .iter()
            .filter(|(.., present)| *present)
            .map(|(name, ..)| name),
    );
    let marks = vec!["?"; plan.filled.len()].join(", ");
    let mut insert = to.prepare(&format!(
        "INSERT OR IGNORE INTO \"{}\" ({into}) VALUES ({marks})",
        table.name
    ))?;
    let mut read = from.prepare(&format!(
        "SELECT {present} FROM main.\"{}\" NOT INDEXED",
        table.name
    ))?;
    let mut rows = read.query([])?;
    let (mut copied, mut left_out, mut replaced, mut cut_short) = (0_u64, 0_u64, 0_u64, false);
    loop {
        let row = match rows.next() {
            Ok(Some(row)) => row,
            Ok(None) => break,
            Err(e) if e.sqlite_error_code() == Some(ErrorCode::OperationInterrupted) => {
                return Err(e.into());
            }
            Err(e) => {
                tracing::warn!(table = table.name, error = %e, "Salvage: the rest of a table cannot be read");
                cut_short = true;
                break;
            }
        };
        let mut size = MIN_ROW_BYTES;
        let mut replacing = 0;
        let mut values = Vec::with_capacity(plan.filled.len());
        let mut unusable = false;
        // The columns the file has come first, in the order they are selected.
        for (i, (column, decl, present)) in plan.filled.iter().enumerate() {
            let stored = if *present {
                row.get_ref(i)?
            } else {
                ValueRef::Null
            };
            if let ValueRef::Text(bytes) | ValueRef::Blob(bytes) = stored {
                size = size.saturating_add(bytes.len() as u64);
            }
            let column = column.to_ascii_lowercase();
            if let Some(value) =
                usable(table.name, &column, decl, stored).filter(|value| *value != Value::Null)
            {
                values.push(value);
                continue;
            }
            replacing += u64::from(stored != ValueRef::Null);
            let required = decl.contains("NOT NULL");
            let stand_in = if *present && (table.name, column.as_str()) == ("shots", "kind") {
                // Not a kind of shot: the reader takes it for a reference, never
                // for a passage that can be swum, and reports it.
                Some(Value::Integer(-1))
            } else {
                stand_ins.value(table.name, &column, decl)
            };
            match stand_in {
                Some(value) if required => values.push(value),
                None if required => {
                    unusable = true;
                    values.push(Value::Null);
                }
                _ => values.push(Value::Null),
            }
        }
        if !budget.spend(size) {
            cut_short = true;
            break;
        }
        if unusable {
            left_out += 1;
            continue;
        }
        if insert.execute(rusqlite::params_from_iter(values))? == 0 {
            left_out += 1;
        } else {
            copied += 1;
            replaced += replacing;
        }
    }
    let rows = table.rows;
    let mut notes = Vec::new();
    let absent: Vec<String> = plan
        .filled
        .iter()
        .filter(|(.., present)| !present)
        .map(|(name, ..)| name.replace('_', " "))
        .collect();
    if !absent.is_empty() {
        notes.push(format!(
            "The file no longer says this about its {rows}: {}.",
            absent.join(", ")
        ));
    }
    if replaced > 0 {
        notes.push(format!(
            "Values that could not be read in the {rows} were left blank or set to a default: \
             {replaced}."
        ));
    }
    if cut_short && copied == 0 {
        notes.push(format!(
            "The file is damaged where it stores {rows}: none could be read."
        ));
    } else if cut_short {
        notes.push(format!(
            "The file is damaged where it stores {rows}: {copied} could be read, and any after \
             that are missing."
        ));
    }
    if left_out > 0 {
        notes.push(format!("Damaged {rows} left out: {left_out}."));
    }
    Ok(Copied {
        notes,
        lost: cut_short || left_out > 0,
    })
}

/// Remove rows that belong to a line or section that could not be read: the
/// reader refuses a project that has any.
fn drop_orphans(conn: &Connection, notes: &mut Vec<String>) -> Result<(), RebuildError> {
    let mut dropped: Vec<(&'static str, usize)> = Vec::new();
    for _ in 0..ORPHAN_ROUNDS {
        let mut orphans: Vec<(String, i64)> = conn
            .prepare("PRAGMA foreign_key_check")?
            .query_map([], |row| Ok((row.get(0)?, row.get(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        orphans.sort_unstable();
        orphans.dedup();
        if orphans.is_empty() {
            break;
        }
        for (name, rowid) in orphans {
            let Some(table) = TABLES.iter().find(|t| t.name == name) else {
                continue;
            };
            conn.execute(
                &format!("DELETE FROM \"{}\" WHERE rowid = ?1", table.name),
                [rowid],
            )?;
            match dropped.iter_mut().find(|(rows, _)| *rows == table.rows) {
                Some((_, count)) => *count += 1,
                None => dropped.push((table.rows, 1)),
            }
        }
    }
    notes.extend(dropped.into_iter().map(|(rows, count)| {
        format!("Left out because the line they belong to could not be read: {rows} ({count}).")
    }));
    Ok(())
}

/// The reader refuses a file without its project row: stand in for a lost one.
fn ensure_project_row(
    conn: &Connection,
    stand_ins: &StandIns,
    notes: &mut Vec<String>,
) -> Result<(), RebuildError> {
    let rows: i64 = conn.query_row("SELECT COUNT(*) FROM project", [], |row| row.get(0))?;
    if rows > 0 {
        return Ok(());
    }
    conn.execute_batch(&format!("DROP TABLE project; {}", create(&PROJECT, None)))?;
    conn.execute(
        "INSERT INTO project (name, created_at, modified_at, schema_version)
         VALUES ('Recovered project', ?1, ?1, ?2)",
        rusqlite::params![stand_ins.now, stand_ins.version],
    )?;
    notes.push("The project's name, location and dates could not be read.".to_owned());
    Ok(())
}
