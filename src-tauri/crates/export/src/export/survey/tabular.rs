//! CSV and JSON exports share the displayed station names and IDs.
//! JSON also includes the underlying station graph and its coordinates.

use std::io::Write;
use std::path::Path;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};

use crate::models::survey::{Line, Project, Shot, ShownIndex};
use crate::models::{SurveyCredit, EMPTY_CREDIT};

use super::super::atomic_write::write_atomic;
use super::super::csv::{escape_csv, format_optional, CSV_HEADER};
use super::super::json::JsonExport;

/// A shot's credit, the empty one when it has none.
pub(crate) fn shot_credit(shot: &Shot) -> &SurveyCredit {
    shot.credit.as_deref().unwrap_or(&EMPTY_CREDIT)
}

/// The `(name, Station ID)` of each station of `line`'s chain, by index: its
/// shown identity's (module docs), read through `shown` (the project's
/// closure archives, [`Project::shown_index`]).
fn station_columns(project: &Project, shown: &ShownIndex, line: &Line) -> Vec<(String, u32)> {
    line.stations()
        .map(|node| {
            let id = shown.shown(node);
            let name = project
                .station(id)
                .map(|s| s.name.clone())
                .unwrap_or_default();
            (name, id)
        })
        .collect()
}

/// Export the project to CSV (`CSV_HEADER`, one row per shot).
pub fn export_csv(project: &Project, path: &Path) -> Result<()> {
    write_atomic(path, |file| write_csv(project, file)).context("Failed to write CSV file")?;
    tracing::info!(path = ?path, "Exported CSV");
    Ok(())
}

/// Write the CSV document to `out`.
pub fn write_csv(project: &Project, out: &mut impl Write) -> Result<()> {
    writeln!(out, "{CSV_HEADER}")?;
    let shown = project.shown_index();
    for line in project.lines() {
        let line_name = line.name.as_deref().unwrap_or("");
        let stations = station_columns(project, &shown, line);
        for (index, shot) in line.shots.iter().enumerate() {
            let (from, from_id) = &stations[index];
            let (to, to_id) = &stations[index + 1];
            writeln!(
                out,
                "{},{},{},{},{},{:.2},{:.1},{:.1},{:.2},{:.2},{},{},{},{},{},{}",
                escape_csv(line_name),
                escape_csv(from),
                escape_csv(to),
                from_id,
                to_id,
                shot.length,
                shot.azimuth_in,
                shot.azimuth_out,
                shot.depth_in,
                shot.depth_out,
                format_optional(shot.left),
                format_optional(shot.right),
                format_optional(shot.up),
                format_optional(shot.down),
                shot.kind.label(),
                escape_csv(shot.comment.as_deref().unwrap_or(""))
            )?;
        }
    }
    Ok(())
}

/// Export the project to JSON, stamped with the current time.
pub fn export_json(project: &Project, path: &Path) -> Result<()> {
    write_atomic(path, |w| write_json(project, Utc::now(), w))
        .context("Failed to write JSON file")?;
    tracing::info!(path = ?path, "Exported JSON");
    Ok(())
}

/// Write the JSON document to `out`, `exported_at` being the only input that
/// is not the project: the same project and time give the same bytes.
pub fn write_json(
    project: &Project,
    exported_at: DateTime<Utc>,
    out: &mut impl Write,
) -> Result<()> {
    serde_json::to_writer_pretty(out, &json_export(project, exported_at))
        .context("Failed to serialize JSON")
}

/// A borrowed document. Serialization walks the survey one record at a time.
pub fn json_export(project: &Project, exported_at: DateTime<Utc>) -> JsonExport<'_> {
    JsonExport {
        project,
        exported_at,
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "test module: panics on a failed assumption are the point"
)]
#[path = "tabular_tests.rs"]
mod tests;
