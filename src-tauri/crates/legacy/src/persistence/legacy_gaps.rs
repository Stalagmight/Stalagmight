//! Keep station references on the right piece when a survey is missing shots.
//!
//! 0.6.0 stores a station as its number along the line: station `n` is where
//! shot `n - 1` ends. Leave a damaged shot out and every later station takes
//! its neighbour's name, datum, comment and merges, and two pieces of cave that
//! never met are joined. So a line is cut where shots are missing: each piece
//! is a line of its own, and whatever names a station follows it to its piece.

use std::collections::{BTreeMap, BTreeSet};
use std::time::Instant;

use crate::models::{LineId, MAX_LINES_IN_ID_SPACE, MAX_LINE_ID};
use rusqlite::{params, Connection, OptionalExtension as _};

const DEADLINE_STRIDE: usize = 256;

fn check_deadline(expires: Option<Instant>) -> rusqlite::Result<()> {
    if expires.is_some_and(|deadline| Instant::now() >= deadline) {
        return Err(rusqlite::Error::SqliteFailure(
            rusqlite::ffi::Error::new(rusqlite::ffi::SQLITE_INTERRUPT),
            Some("interrupted: SQLite processing deadline exceeded".to_owned()),
        ));
    }
    Ok(())
}

/// How many cut lines the notes name before they only count them.
const NAMED: usize = 5;

/// Where a table names a station: its line and number columns, and what the
/// rows are, for the notes.
const STATIONS: &[(&str, &[(&str, &str)], &str)] = &[
    (
        "station_merges",
        &[
            ("station_a_section", "station_a_index"),
            ("station_b_section", "station_b_index"),
        ],
        "station merges",
    ),
    (
        "loop_closures",
        &[
            ("station_a_section", "station_a_index"),
            ("station_b_section", "station_b_index"),
        ],
        "loop closures",
    ),
    ("zero_datums", ONE, "zero datums"),
    ("zero_datum_extras", ONE, "GPS fixes"),
    ("station_offsets", ONE, "moved stations"),
    ("station_comments", ONE, "station comments"),
    ("station_names", ONE, "station names"),
    ("station_ids", ONE, "station IDs"),
];
const ONE: &[(&str, &str)] = &[("section_id", "station_index")];

/// A stretch of consecutive shots of one line, and the line it becomes.
struct Piece {
    line: i64,
    /// The number of its first station along the line as it was.
    first: i64,
    /// (row, uuid) of each shot, in order.
    shots: Vec<(i64, Option<String>)>,
}

impl Piece {
    /// The highest station index held by this piece, or `None` on overflow.
    fn last(&self) -> Option<i64> {
        let len = i64::try_from(self.shots.len()).ok()?;
        self.first.checked_add(len)
    }

    /// The number in this piece of what was station `index` of the line.
    fn holds(&self, index: i64) -> Option<i64> {
        let within = index.checked_sub(self.first)?;
        let last = i64::try_from(self.shots.len()).ok()?;
        (0..=last).contains(&within).then_some(within)
    }
}

/// A line as its shots were read.
struct Line {
    pieces: Vec<Piece>,
    /// Whether shots are missing before or between them.
    broken: bool,
}

/// One surviving consecutive stretch of shots from a gap-repaired legacy line.
/// Original station index `i` maps to `(piece_line_id, i - first_shot)` for
/// `first_shot <= i <= last_shot + 1`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GapPieceRange {
    pub first_shot: i64,
    pub last_shot: i64,
    pub piece_line_id: LineId,
}

/// Station-indexed rows dropped during gap repair, broken down by table.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DroppedReferences {
    pub station_merges: usize,
    pub loop_closures: usize,
    pub zero_datums: usize,
    pub gps_fixes: usize,
    pub station_offsets: usize,
    pub station_comments: usize,
    pub station_names: usize,
    pub station_ids: usize,
}

impl DroppedReferences {
    /// Cross-references matching `stalx-reader`'s `unresolved_references`
    /// without double-counting `zero_datum_extras` placement mirrors.
    pub const fn unresolved_references(&self) -> usize {
        self.station_merges
            + self.loop_closures
            + self.zero_datums
            + self.gps_fixes
            + self.station_comments
            + self.station_names
    }
}

/// Summary of missing-shot repairs applied during an ordinary open.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct GapRepair {
    pub split_lines: usize,
    pub trimmed_lines: usize,
    pub dropped_station_rows: usize,
    pub dropped_references: DroppedReferences,
    /// Maps each newly created split piece line id back to its pre-split line id.
    pub split_line_parents: BTreeMap<LineId, LineId>,
    /// Surviving shot runs for each gap-repaired original line id.
    pub rebased_lines: BTreeMap<LineId, Vec<GapPieceRange>>,
}

/// Cut every line of the rebuilt survey where shots are missing, and move or
/// drop what names a station there. `shots_lost` says some were seen to be
/// unreadable. Returns what changed, in words for a person.
pub fn cut_at_missing_shots(conn: &Connection, shots_lost: bool) -> rusqlite::Result<Vec<String>> {
    cut_at_missing_shots_before(conn, shots_lost, None)
}

/// [`cut_at_missing_shots`] enforcing `expires` across piece discovery and
/// line-splitting loops.
pub fn cut_at_missing_shots_before(
    conn: &Connection,
    _shots_lost: bool,
    expires: Option<Instant>,
) -> rusqlite::Result<Vec<String>> {
    check_deadline(expires)?;
    let mut lines = pieces_by_line(conn, expires)?;
    // Only explicit salvage may drop pieces that have no representable id.
    for line in lines.values_mut() {
        line.pieces
            .retain(|piece| piece.line <= i64::from(MAX_LINE_ID));
    }
    let (notes, _, _) = cut(conn, &lines, expires)?;
    Ok(notes)
}

/// Ordinary opens must account for every piece before changing any rows.
pub fn split_for_open(conn: &Connection) -> anyhow::Result<GapRepair> {
    split_for_open_before(conn, None)
}

/// [`split_for_open`] enforcing `expires` across split and station-update loops.
pub fn split_for_open_before(
    conn: &Connection,
    expires: Option<Instant>,
) -> anyhow::Result<GapRepair> {
    check_deadline(expires)?;
    let lines = pieces_by_line(conn, expires)?;
    let pieces: usize = lines.values().map(|line| line.pieces.len().max(1)).sum();
    anyhow::ensure!(
        pieces <= MAX_LINES_IN_ID_SPACE
            && lines
                .values()
                .flat_map(|line| &line.pieces)
                .all(|piece| piece.line <= i64::from(MAX_LINE_ID)),
        "Not enough line IDs to split the survey at missing shots"
    );
    let (_, dropped_station_rows, dropped_references) = cut(conn, &lines, expires)?;
    let split_line_parents = lines
        .iter()
        .flat_map(|(&orig, line)| {
            line.pieces
                .iter()
                .filter(move |piece| piece.line != orig)
                .filter_map(move |piece| {
                    Some((
                        LineId::try_from(piece.line).ok()?,
                        LineId::try_from(orig).ok()?,
                    ))
                })
        })
        .collect();
    let rebased_lines = lines
        .iter()
        .filter(|(_, line)| line.broken)
        .filter_map(|(&orig, line)| {
            let orig_id = LineId::try_from(orig).ok()?;
            let ranges = line
                .pieces
                .iter()
                .filter_map(|piece| {
                    let count = i64::try_from(piece.shots.len()).ok()?;
                    let last_shot = piece.first.checked_add(count.checked_sub(1)?)?;
                    Some(GapPieceRange {
                        first_shot: piece.first,
                        last_shot,
                        piece_line_id: LineId::try_from(piece.line).ok()?,
                    })
                })
                .collect::<Vec<_>>();
            Some((orig_id, ranges))
        })
        .collect();
    Ok(GapRepair {
        split_lines: lines.values().filter(|line| line.pieces.len() > 1).count(),
        trimmed_lines: lines
            .values()
            .filter(|line| line.broken && line.pieces.len() <= 1)
            .count(),
        dropped_station_rows,
        dropped_references,
        split_line_parents,
        rebased_lines,
    })
}

fn cut(
    conn: &Connection,
    lines: &BTreeMap<i64, Line>,
    expires: Option<Instant>,
) -> rusqlite::Result<(Vec<String>, usize, DroppedReferences)> {
    let mut notes = Vec::new();
    let mut named = 0_usize;
    let mut unnamed = 0_usize;
    for (line, Line { pieces, .. }) in lines.iter().filter(|(_, line)| line.broken) {
        check_deadline(expires)?;
        let name = cut_line(conn, *line, pieces, expires)?;
        if named == NAMED {
            unnamed += 1;
            continue;
        }
        named += 1;
        let pieces = pieces.len();
        notes.push(if pieces < 2 {
            format!("The first shots of \"{name}\" are missing.")
        } else {
            let last = if pieces > 2 { " to " } else { " and " };
            format!(
                "Shots are missing from the middle of \"{name}\", so it is now {pieces} lines: \
                 \"{name}\"{last}\"{name} (part {pieces})\". Join them where you know how they \
                 connect: until then the map may not show the later part where it really is."
            )
        });
    }
    if unnamed > 0 {
        notes.push(format!("Shots are missing from {unnamed} more line(s)."));
    }
    let mut dropped_total = 0_usize;
    let mut dropped_refs = DroppedReferences::default();
    let mut moved_datum_starts = Vec::new();
    let mut dropped_zero_datums = Vec::new();
    for (table, stations, rows) in STATIONS {
        check_deadline(expires)?;
        if columns(conn, table)?.is_empty() {
            continue;
        }
        let (dropped, dropped_fixes, moved_to_start, dropped_stations) =
            follow(conn, table, stations, lines, expires)?;
        dropped_total = dropped_total.saturating_add(dropped);
        match *table {
            "station_merges" => dropped_refs.station_merges = dropped,
            "loop_closures" => dropped_refs.loop_closures = dropped,
            "zero_datums" => {
                dropped_refs.zero_datums = dropped;
                dropped_zero_datums = dropped_stations;
            }
            "zero_datum_extras" => {
                dropped_refs.gps_fixes = dropped_fixes;
                moved_datum_starts = moved_to_start;
            }
            "station_offsets" => dropped_refs.station_offsets = dropped,
            "station_comments" => dropped_refs.station_comments = dropped,
            "station_names" => dropped_refs.station_names = dropped,
            "station_ids" => dropped_refs.station_ids = dropped,
            _ => {}
        }
        if dropped > 0 {
            notes.push(format!(
                "Left out because their station could not be read: {rows} ({dropped})."
            ));
        }
    }
    if has_column(conn, "zero_datum_extras", "in_zero_datums")? {
        anchor_datums(conn, &dropped_zero_datums, &moved_datum_starts, expires)?;
    }
    Ok((notes, dropped_total, dropped_refs))
}

/// The shots of every line, as stretches of consecutive numbers.
fn pieces_by_line(
    conn: &Connection,
    expires: Option<Instant>,
) -> rusqlite::Result<BTreeMap<i64, Line>> {
    check_deadline(expires)?;
    let mut lines: BTreeMap<i64, Vec<Piece>> = conn
        .prepare("SELECT id FROM sections")?
        .query_map([], |row| Ok((row.get(0)?, Vec::new())))?
        .collect::<rusqlite::Result<_>>()?;
    // Credits may still name a line that was lost: a piece must not take them.
    let mut used: BTreeSet<i64> = lines.keys().copied().collect();
    for table in ["shot_credits", "credit_sections"] {
        if has_column(conn, table, "section_id")? {
            let mut stmt = conn.prepare(&format!("SELECT DISTINCT section_id FROM {table}"))?;
            for id in stmt.query_map([], |row| row.get::<_, i64>(0))? {
                used.insert(id?);
            }
        }
    }
    let uuid = if has_column(conn, "shots", "uuid")? {
        "uuid"
    } else {
        "NULL"
    };
    let mut stmt = conn.prepare(&format!(
        "SELECT section_id, sequence_order, rowid, {uuid} FROM shots
         ORDER BY section_id, sequence_order, rowid"
    ))?;
    let mut rows = stmt.query([])?;
    let mut last: Option<(i64, i64)> = None;
    let mut seen = 0_usize;
    while let Some(row) = rows.next()? {
        if seen.is_multiple_of(DEADLINE_STRIDE) {
            check_deadline(expires)?;
        }
        seen = seen.saturating_add(1);
        let (line, number): (i64, i64) = (row.get(0)?, row.get(1)?);
        let Some(pieces) = lines.get_mut(&line) else {
            continue;
        };
        let shot = (row.get(2)?, row.get(3)?);
        let follows = last.is_some_and(|(l, n)| l == line && n.checked_add(1) == Some(number));
        match pieces.last_mut().filter(|_| follows) {
            Some(piece) => piece.shots.push(shot),
            None => pieces.push(Piece {
                line,
                first: number,
                shots: vec![shot],
            }),
        }
        last = Some((line, number));
    }
    // Legacy Stalagmight sequence_order is strictly zero-based: never rebase a
    // leading gap, so surviving stations keep their exact endpoints. Allocate
    // split pieces above the highest used line id first so deleted-line holes
    // are not reused while upper ids remain available.
    let max_line = i64::from(MAX_LINE_ID);
    let mut next = used
        .iter()
        .copied()
        .filter(|&id| (0..=max_line).contains(&id))
        .max()
        .map_or(1, |max| max.saturating_add(1).max(1));
    let mut hole_cursor: i64 = 1;
    let mut out = BTreeMap::new();
    for (line, mut pieces) in lines {
        for (i, piece) in pieces.iter_mut().enumerate() {
            if i.is_multiple_of(DEADLINE_STRIDE) {
                check_deadline(expires)?;
            }
            if i > 0 {
                while next <= max_line && used.contains(&next) {
                    next += 1;
                }
                piece.line = if next <= max_line {
                    let allocated = next;
                    next += 1;
                    used.insert(allocated);
                    allocated
                } else {
                    while hole_cursor <= max_line && used.contains(&hole_cursor) {
                        hole_cursor += 1;
                    }
                    if hole_cursor <= max_line {
                        let allocated = hole_cursor;
                        hole_cursor += 1;
                        used.insert(allocated);
                        allocated
                    } else if used.insert(0) {
                        0
                    } else {
                        next += 1;
                        next
                    }
                };
            }
        }
        let broken = pieces.len() > 1 || pieces.first().is_some_and(|p| p.first != 0);
        out.insert(line, Line { pieces, broken });
    }
    Ok(out)
}

/// Make every piece after the first a line of its own, with the properties of
/// the line it was part of. Returns that line's name.
fn cut_line(
    conn: &Connection,
    line: i64,
    pieces: &[Piece],
    expires: Option<Instant>,
) -> rusqlite::Result<String> {
    check_deadline(expires)?;
    let name = conn
        .query_row("SELECT name FROM sections WHERE id = ?1", [line], |row| {
            row.get::<_, Option<String>>(0)
        })?
        .filter(|name| !name.trim().is_empty())
        .unwrap_or_else(|| format!("Line {line}"));
    // Not the station the line is held by: it is on one piece only.
    let copied = columns(conn, "sections")?
        .into_iter()
        .filter(|c| !matches!(c.as_str(), "id" | "name") && !c.starts_with("gauge_"))
        .map(|c| format!(", \"{}\"", c.replace('"', "\"\"")))
        .collect::<Vec<_>>()
        .concat();
    let kept: BTreeSet<i64> = pieces
        .iter()
        .flat_map(|piece| piece.shots.iter().map(|(row, _)| *row))
        .collect();
    let shots: Vec<i64> = conn
        .prepare("SELECT rowid FROM shots WHERE section_id = ?1")?
        .query_map([line], |row| row.get(0))?
        .collect::<rusqlite::Result<_>>()?;
    let mut delete_shot = conn.prepare("DELETE FROM shots WHERE rowid = ?1")?;
    for (idx, row) in shots.iter().filter(|row| !kept.contains(row)).enumerate() {
        if idx.is_multiple_of(DEADLINE_STRIDE) {
            check_deadline(expires)?;
        }
        delete_shot.execute([row])?;
    }
    let mut insert_section = conn.prepare(&format!(
        "INSERT INTO sections (id, name{copied}) SELECT ?1, ?2{copied}
         FROM sections WHERE id = ?3"
    ))?;
    let mut clone_stmts = Vec::new();
    for (table, key, rest) in [
        ("credit_sections", "section_id", "surveyor, date"),
        ("cave_section_lines", "line_id", "cave_section_id"),
    ] {
        if has_column(conn, table, key)? {
            clone_stmts.push(conn.prepare(&format!(
                "INSERT OR IGNORE INTO {table} ({key}, {rest})
                 SELECT ?1, {rest} FROM {table} WHERE {key} = ?2"
            ))?);
        }
    }
    let mut update_shot =
        conn.prepare("UPDATE shots SET section_id = ?1, sequence_order = ?2 WHERE rowid = ?3")?;
    // Move later pieces out of the way before renumbering a negative prefix.
    for (i, piece) in pieces.iter().enumerate().rev() {
        check_deadline(expires)?;
        if i > 0 {
            insert_section.execute(params![
                piece.line,
                format!("{name} (part {})", i + 1),
                line
            ])?;
            for stmt in &mut clone_stmts {
                stmt.execute([piece.line, line])?;
            }
        }
        let upwards = i == 0
            && conn.query_row(
                "SELECT min(sequence_order) < 0 FROM shots WHERE section_id = ?1",
                [line],
                |row| row.get::<_, bool>(0),
            )?;
        for step in 0..piece.shots.len() {
            if step.is_multiple_of(DEADLINE_STRIDE) {
                check_deadline(expires)?;
            }
            let number = if upwards {
                piece.shots.len() - 1 - step
            } else {
                step
            };
            let (row, _) = &piece.shots[number];
            update_shot.execute(params![
                piece.line,
                i64::try_from(number).unwrap_or(i64::MAX),
                row
            ])?;
        }
    }
    // A repeated UUID claims its credit and ignores only once, in shot
    // order. The physical moves run backwards to avoid key collisions.
    let mut update_credits = has_column(conn, "shot_credits", "shot_uuid")?
        .then(|| {
            conn.prepare(
                "UPDATE shot_credits SET section_id = ?1
                 WHERE section_id = ?2 AND shot_uuid = ?3",
            )
        })
        .transpose()?;
    let mut update_ignores = has_column(conn, "resolved_warnings", "shot_uuid")?
        .then(|| {
            conn.prepare(
                "UPDATE resolved_warnings SET section_id = ?1
                 WHERE section_id = ?2 AND shot_uuid = ?3",
            )
        })
        .transpose()?;
    let mut claimed = BTreeSet::new();
    for piece in pieces {
        check_deadline(expires)?;
        for (idx, uuid) in piece
            .shots
            .iter()
            .filter_map(|(_, uuid)| uuid.as_deref())
            .enumerate()
        {
            if idx.is_multiple_of(DEADLINE_STRIDE) {
                check_deadline(expires)?;
            }
            if !claimed.insert(uuid) || piece.line == line {
                continue;
            }
            if let Some(stmt) = &mut update_credits {
                stmt.execute(params![piece.line, line, uuid])?;
            }
            if !uuid.is_empty() {
                if let Some(stmt) = &mut update_ignores {
                    stmt.execute(params![piece.line, line, uuid])?;
                }
            }
        }
    }
    // A UUID follows its shot across a split. Positional ignores can now
    // point at an unrelated shot, so let the validator report those again.
    if has_column(conn, "resolved_warnings", "section_id")? {
        let positional = if has_column(conn, "resolved_warnings", "shot_uuid")? {
            " AND (shot_uuid IS NULL OR shot_uuid = '')"
        } else {
            ""
        };
        conn.execute(
            &format!("DELETE FROM resolved_warnings WHERE section_id = ?1{positional}"),
            [line],
        )?;
    }
    if has_column(conn, "sections", "gauge_shot_uuid")? {
        // The station the line's position is held at, unless it went with
        // another piece.
        let held: Vec<Option<String>> = conn.query_row(
            "SELECT gauge_shot_uuid, gauge_neighbour_uuid FROM sections WHERE id = ?1",
            [line],
            |row| Ok(vec![row.get(0)?, row.get(1)?]),
        )?;
        let here = |uuid: &String| {
            pieces
                .first()
                .is_some_and(|piece| piece.shots.iter().any(|(_, u)| u.as_ref() == Some(uuid)))
        };
        if !held.iter().flatten().all(here) {
            conn.execute(
                "UPDATE sections SET gauge_shot_uuid = NULL, gauge_neighbour_uuid = NULL
                 WHERE id = ?1",
                [line],
            )?;
        }
    }
    Ok(name)
}

/// Point the rows of `table` at the pieces their stations are on now, and drop
/// those whose station is gone. Returns `(dropped_rows, dropped_gps_fixes, moved_to_start, dropped_stations)`.
fn follow(
    conn: &Connection,
    table: &str,
    stations: &[(&str, &str)],
    lines: &BTreeMap<i64, Line>,
    expires: Option<Instant>,
) -> rusqlite::Result<(usize, usize, Vec<(i64, i64)>, Vec<(i64, i64)>)> {
    check_deadline(expires)?;
    let names = stations
        .iter()
        .map(|(line, index)| format!(", {line}, {index}"))
        .collect::<Vec<_>>()
        .concat();
    let track_fixes =
        table == "zero_datum_extras" && has_column(conn, "zero_datum_extras", "in_zero_datums")?;
    let extra_col = if track_fixes { ", in_zero_datums" } else { "" };
    type Station = (i64, i64);
    let rows: Vec<(i64, Vec<Station>, bool)> = conn
        .prepare(&format!("SELECT rowid{names}{extra_col} FROM {table}"))?
        .query_map([], |row| {
            let at = (0..stations.len())
                .map(|i| Ok((row.get(1 + 2 * i)?, row.get(2 + 2 * i)?)))
                .collect::<rusqlite::Result<Vec<Station>>>();
            let at = match at {
                Ok(at) => at,
                // Tolerate malformed zero_datum_extras rows just like datum_extras::decode.
                Err(_) if table == "zero_datum_extras" => return Ok(None),
                Err(e) => return Err(e),
            };
            let is_fix = if track_fixes {
                row.get::<_, i64>(1 + 2 * stations.len()).ok() == Some(0)
            } else {
                false
            };
            Ok(Some((row.get(0)?, at, is_fix)))
        })?
        .filter_map(Result::transpose)
        .collect::<rusqlite::Result<_>>()?;
    let now = |(line, index): Station| -> Option<Station> {
        let pieces = &lines.get(&line)?.pieces;
        if pieces.is_empty() {
            // A line without shots has its start, and nothing else.
            return (index == 0).then_some((line, 0));
        }
        // Pieces are ordered by ascending `first` and non-decreasing `last`, so
        // the first piece with `last >= index` is the earliest piece that can hold it.
        let idx = pieces.partition_point(|piece| piece.last().is_some_and(|last| last < index));
        let piece = pieces.get(idx)?;
        Some((piece.line, piece.holds(index)?))
    };
    let mut moves = Vec::new();
    let mut moved_to_start = Vec::new();
    let mut dropped_stations = Vec::new();
    let mut dropped = 0;
    let mut dropped_fixes = 0;
    let mut delete_stmt = conn.prepare(&format!("DELETE FROM {table} WHERE rowid = ?1"))?;
    for (idx, (row, was, is_fix)) in rows.into_iter().enumerate() {
        if idx.is_multiple_of(DEADLINE_STRIDE) {
            check_deadline(expires)?;
        }
        match was.iter().copied().map(now).collect::<Option<Vec<_>>>() {
            Some(is) if is == was => {}
            Some(is) => {
                if table == "zero_datum_extras" {
                    if let Some(&(to_line, 0)) = is.first() {
                        moved_to_start.push((row, to_line));
                    }
                }
                // Vacate stations moving onto new pieces first. Within a line,
                // shift up from the high end and down from the low end.
                let order: Vec<_> = was
                    .iter()
                    .zip(&is)
                    .map(|(&(from, old), &(to, new))| {
                        (from == to, to, if new > old { !new } else { new })
                    })
                    .collect();
                moves.push((order, is, row));
            }
            None => {
                delete_stmt.execute([row])?;
                dropped += 1;
                if table == "zero_datums" {
                    if let Some(&station) = was.first() {
                        dropped_stations.push(station);
                    }
                }
                if is_fix {
                    dropped_fixes += 1;
                }
            }
        }
    }
    check_deadline(expires)?;
    moves.sort_unstable();
    let set = stations
        .iter()
        .enumerate()
        .map(|(i, (line, index))| format!("{line} = ?{}, {index} = ?{}", i * 2 + 1, i * 2 + 2))
        .collect::<Vec<_>>()
        .join(", ");
    let row_param = stations.len() * 2 + 1;
    let mut update_stmt = conn.prepare(&format!(
        "UPDATE {table} SET {set} WHERE rowid = ?{row_param}"
    ))?;
    let mut bound = Vec::with_capacity(row_param);
    for (idx, (_, is, row)) in moves.into_iter().enumerate() {
        if idx.is_multiple_of(DEADLINE_STRIDE) {
            check_deadline(expires)?;
        }
        bound.clear();
        for (l, i) in is {
            bound.push(l);
            bound.push(i);
        }
        bound.push(row);
        update_stmt.execute(rusqlite::params_from_iter(bound.iter().copied()))?;
    }
    Ok((dropped, dropped_fixes, moved_to_start, dropped_stations))
}

/// Bring the GPS table in line with the stations. Only placement mirrors for
/// zero_datums rows dropped during gap repair are removed so stale mirrors on
/// unrelated intact lines still fail the loader's consistency check.
fn anchor_datums(
    conn: &Connection,
    dropped_zero_datums: &[(i64, i64)],
    moved_to_start: &[(i64, i64)],
    expires: Option<Instant>,
) -> rusqlite::Result<()> {
    check_deadline(expires)?;
    if !dropped_zero_datums.is_empty() {
        let mut delete_mirror = conn.prepare(
            "DELETE FROM zero_datum_extras
             WHERE in_zero_datums = 1 AND section_id = ?1 AND station_index = ?2
             AND NOT EXISTS (
                 SELECT 1 FROM zero_datums AS d WHERE d.section_id = zero_datum_extras.section_id
                 AND d.station_index = zero_datum_extras.station_index)",
        )?;
        for (idx, &(section_id, station_index)) in dropped_zero_datums.iter().enumerate() {
            if idx.is_multiple_of(DEADLINE_STRIDE) {
                check_deadline(expires)?;
            }
            delete_mirror.execute(params![section_id, station_index])?;
        }
    }
    if moved_to_start.is_empty() || !has_column(conn, "zero_datum_extras", "shot_uuid")? {
        return Ok(());
    }
    let has_shot_uuid = has_column(conn, "shots", "uuid")?;
    let has_start_shot_uuid = has_column(conn, "zero_datum_extras", "start_shot_uuid")?;
    for (idx, &(rowid, line)) in moved_to_start.iter().enumerate() {
        if idx.is_multiple_of(DEADLINE_STRIDE) {
            check_deadline(expires)?;
        }
        if has_start_shot_uuid {
            let first: Option<String> = if has_shot_uuid {
                conn.query_row(
                    "SELECT uuid FROM shots WHERE section_id = ?1 AND sequence_order = 0",
                    [line],
                    |row| row.get::<_, Option<String>>(0),
                )
                .optional()?
                .flatten()
            } else {
                None
            };
            conn.execute(
                "UPDATE zero_datum_extras SET shot_uuid = NULL, start_shot_uuid = ?1
                 WHERE rowid = ?2 AND station_index = 0 AND shot_uuid IS NOT NULL",
                params![first, rowid],
            )?;
        } else {
            conn.execute(
                "UPDATE zero_datum_extras SET shot_uuid = NULL
                 WHERE rowid = ?1 AND station_index = 0 AND shot_uuid IS NOT NULL",
                [rowid],
            )?;
        }
    }
    Ok(())
}

/// The columns of a table of the rebuilt database (`table` is a fixed name).
pub(super) fn columns(conn: &Connection, table: &str) -> rusqlite::Result<Vec<String>> {
    conn.prepare("SELECT name FROM pragma_table_info(?1)")?
        .query_map([table], |row| row.get(0))?
        .collect()
}

fn has_column(conn: &Connection, table: &str, column: &str) -> rusqlite::Result<bool> {
    Ok(columns(conn, table)?.iter().any(|c| c == column))
}
