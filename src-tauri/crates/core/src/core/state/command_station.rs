//! The station topology family of the execute pipeline (plan 9.1, 5.1-5.7):
//! merge, unmerge (detach), loop closures and zero datums, on the
//! station-graph model (`survey::ops_*`).
//!
//! The survey operations settle anchors, run the orphan-closure sweep
//! (merge, detach, datum removal), remove any closures newly left across one
//! shot and validate; this layer adds the command-level refusals (a merge on
//! one line, a datum removal on a station without one, a slot that names no
//! station), the entrance answer that rides Set Zero Datum, and the warnings
//! that name removed loop closures by the stations they had before the edit.

use super::command_shot::{
    closure_warnings_for, ClosureNames, ACROSS_BY_DETACH, ACROSS_BY_MERGE, ACROSS_BY_REMOVE_DATUM,
    ONE_POINT_BY_MERGE, ONE_POINT_BY_PROMOTION,
};
use super::commands::{Applied, Record};
use crate::core::Command;
use crate::models::survey::{NameAnswers, OpError, Project};
use crate::models::{StationId, StationRef, StationRename};

/// 0.6.0's refusal of a merge between two stations of one line.
const MERGE_SAME_LINE: &str = "Cannot merge stations from the same line";

/// 0.6.0's refusal of a datum removal on a station that holds none (a slot
/// that names no station included).
const NOT_A_ZERO_DATUM: &str = "Station is not a zero datum";

/// 0.6.0's refusal of a merge or a closure at a slot that names no station.
const NO_SUCH_STATIONS: &str = "One or both stations do not exist";

/// 0.6.0's refusal of Set Zero Datum at a slot that names no station.
const NO_SUCH_STATION: &str = "Station does not exist";

fn text(error: OpError) -> String {
    error.to_string()
}

/// [`text`], with 0.6.0's words for a slot that names no station.
fn text_or(missing: &'static str) -> impl Fn(OpError) -> String {
    move |error| match error {
        OpError::UnknownSlot(_) => missing.to_string(),
        other => other.to_string(),
    }
}

/// The dialog's answers of a command as the model takes them (RS 4.1,
/// 4.2, 5.2, 5.3): `(Station ID, name)` pairs, or `None` when no dialog
/// asked (rule L letters every collision).
fn answers(renames: Option<&Vec<StationRename>>) -> Option<Vec<(StationId, String)>> {
    renames.map(|list| {
        list.iter()
            .map(|r| (r.station_id, r.name.clone()))
            .collect()
    })
}

/// The execute pipeline's mutation for the station topology family
/// (`commands.rs` dispatches here; plan 9.1). Runs inside `run_recorded`,
/// which snapshots, validates, captures and records around it; `record` is
/// the entry being recorded (worded before the edit).
pub(super) fn apply(
    project: &mut Project,
    record: &mut Record,
    cmd: &Command,
) -> Result<Applied, String> {
    match cmd {
        Command::MergeStations {
            station_a,
            station_b,
            keep,
            renames,
        } => merge(
            project,
            (*station_a, *station_b),
            *keep,
            answers(renames.as_ref()),
        ),
        Command::UnmergeStations {
            station_ref,
            renames,
            rest_keep,
        } => unmerge(
            project,
            record,
            *station_ref,
            answers(renames.as_ref()),
            *rest_keep,
        ),
        Command::UnmergeStationPair {
            station_a,
            station_b,
            renames,
            rest_keep,
        } => unmerge_pair(
            project,
            record,
            (*station_a, *station_b),
            answers(renames.as_ref()),
            *rest_keep,
        ),
        Command::CreateLoopClosure {
            station_a,
            station_b,
            closure_strategy,
            keep,
            renames,
        } => {
            // Capture the same soft closure in undo history as on disk.
            let strategy = match *closure_strategy {
                crate::models::ClosureStrategy::LeastSquaresWeighted => {
                    crate::models::survey::ClosureStrategy::Batch
                }
                other => other.into(),
            };
            // No `renames`: no dialog asked, so rule L letters what the
            // archive shows twice. `keep` absent: "Keep both names".
            let outcome = if let Some(renames) = answers(renames.as_ref()) {
                project.create_closure_at(*station_a, *station_b, strategy, *keep, &renames)
            } else {
                let (a, b) = project
                    .resolve_slot_pair(*station_a, *station_b)
                    .map_err(text_or(NO_SUCH_STATIONS))?;
                project.create_closure_auto(
                    a.station,
                    Some(a.line),
                    b.station,
                    Some(b.line),
                    strategy,
                    *keep,
                )
            }
            .map_err(text_or(NO_SUCH_STATIONS))?;
            let closure = outcome.value.closure;
            tracing::debug!(
                closure_id = closure.id,
                ?station_a,
                ?station_b,
                archived = ?closure.archived,
                purpose = "add loop closure to improve accuracy",
                "Loop closure created"
            );
            record.refs.closures.push(closure.id);
            Ok(Applied {
                identities: project.identity_notice(&outcome.identities),
                ..Applied::default()
            })
        }
        Command::RemoveLoopClosure {
            closure_id,
            renames,
        } => {
            // No `renames`: no dialog asked, so rule L letters a name the
            // end that comes back repeats.
            let outcome = match answers(renames.as_ref()) {
                Some(renames) => project.remove_closure(*closure_id, &renames),
                None => project.remove_closure_auto(*closure_id),
            }
            .map_err(text)?;
            tracing::debug!(
                closure_id,
                station_a = outcome.value.a,
                station_b = outcome.value.b,
                purpose = "remove loop closure from project",
                "Loop closure removed"
            );
            Ok(Applied {
                identities: project.identity_notice(&outcome.identities),
                ..Applied::default()
            })
        }
        Command::SetZeroDatum {
            station_ref,
            coordinates,
            accuracy_m,
            entrance,
        } => {
            let outcome = project
                .set_datum_at(*station_ref, *coordinates, *accuracy_m)
                .map_err(text_or(NO_SUCH_STATION))?;
            // `None` keeps the stored answer (the default rule for a new
            // datum); the flag moves nothing (#741).
            if entrance.is_some() {
                project
                    .set_datum_entrance(outcome.value.index, *entrance)
                    .map_err(text)?;
            }
            tracing::info!(
                ?station_ref,
                change = ?outcome.value.change,
                role = ?outcome.value.role,
                purpose = "anchor survey to GPS coordinates",
                "Zero datum set"
            );
            Ok(Applied::default())
        }
        Command::RemoveZeroDatum { station_ref } => remove_datum(project, *station_ref),
        _ => Err(format!(
            "{} is not a station topology command",
            crate::core::command_kind(cmd)
        )),
    }
}

/// Merge Stations (plan 5.1, RS 4.1): `a`'s piece moves onto `b` unless
/// `a`'s is placed and `b`'s is not (plan 4.2). `keep` is the station kept
/// (absent: the stationary one, which a merge kept before RS); `renames` the
/// dialog's answers (absent: rule L letters every collision). Two stations
/// of one line are refused first, in 0.6.0's words.
fn merge(
    project: &mut Project,
    (station_a, station_b): (StationRef, StationRef),
    keep: Option<StationId>,
    renames: Option<Vec<(StationId, String)>>,
) -> Result<Applied, String> {
    if station_a.line_id == station_b.line_id {
        return Err(MERGE_SAME_LINE.to_string());
    }
    let (a, b) = project
        .resolve_slot_pair(station_a, station_b)
        .map_err(text_or(NO_SUCH_STATIONS))?;
    let names = ClosureNames::of(project);
    let keep = keep.unwrap_or_else(|| project.merge_direction(a.station, b.station).0);
    let outcome = match &renames {
        Some(renames) => project.merge_stations(a.station, b.station, keep, renames),
        None => project.merge_stations_auto(a.station, b.station, keep),
    }
    .map_err(|e| {
        tracing::warn!(
            ?station_a,
            ?station_b,
            error = %e,
            purpose = "connect survey lines",
            "Failed to merge stations"
        );
        e.to_string()
    })?;
    tracing::debug!(
        ?station_a,
        ?station_b,
        kept = outcome.value.kept,
        archived = outcome.value.archived,
        keep_forced_by = ?outcome.value.keep_forced_by,
        purpose = "connect survey lines",
        "Stations merged"
    );
    Ok(Applied {
        warnings: closure_warnings_for(
            &names,
            project,
            &outcome.removed_across_one_shot,
            &outcome.sweep,
            ACROSS_BY_MERGE,
            ONE_POINT_BY_MERGE,
            "merge",
        ),
        identities: project.identity_notice(&outcome.identities),
        ..Applied::default()
    })
}

/// The model's answers for a detach: the dialog's renames, or rule L.
fn name_answers(renames: Option<&[(StationId, String)]>) -> NameAnswers<'_> {
    match renames {
        Some(renames) => NameAnswers::Renames(renames),
        None => NameAnswers::RuleL,
    }
}

/// Unmerge Stations (plan 5.2, RS 4.2): detach the slot's line from its
/// junction, with the dialog's renames and remaining-junction pick. A
/// no-op off a junction, and (as 0.6.0) at a slot that names no station.
fn unmerge(
    project: &mut Project,
    record: &mut Record,
    station_ref: StationRef,
    renames: Option<Vec<(StationId, String)>>,
    rest_keep: Option<StationId>,
) -> Result<Applied, String> {
    if project.resolve_slot(station_ref).is_err() {
        return Ok(Applied::default());
    }
    let names = ClosureNames::of(project);
    let outcome = project
        .unmerge_station(station_ref, name_answers(renames.as_deref()), rest_keep)
        .map_err(text)?;
    if let Some(detached) = &outcome.value {
        tracing::info!(
            station = detached.station,
            line = detached.line,
            new_station = detached.new_station,
            restored = detached.restored,
            purpose = "disconnect merged stations",
            "Line detached from its junction"
        );
        record.refs.stations.push(detached.new_station);
    }
    Ok(Applied {
        warnings: closure_warnings_for(
            &names,
            project,
            &outcome.removed_across_one_shot,
            &outcome.sweep,
            ACROSS_BY_DETACH,
            ONE_POINT_BY_PROMOTION,
            "unmerge",
        ),
        identities: project.identity_notice(&outcome.identities),
        ..Applied::default()
    })
}

/// Unmerge Station Pair (plan 5.2, E6, RS 4.2): the two slots must be one
/// station on two lines; `b`'s line is detached from it. 0.6.0 answered one
/// refusal for any pair it found no direct merge for, a slot that names
/// nothing included.
fn unmerge_pair(
    project: &mut Project,
    record: &mut Record,
    (station_a, station_b): (StationRef, StationRef),
    renames: Option<Vec<(StationId, String)>>,
    rest_keep: Option<StationId>,
) -> Result<Applied, String> {
    if project.resolve_slot_pair(station_a, station_b).is_err() {
        return Err(OpError::NotDirectlyMerged.to_string());
    }
    let names = ClosureNames::of(project);
    let outcome = project
        .unmerge_station_pair(
            station_a,
            station_b,
            name_answers(renames.as_deref()),
            rest_keep,
        )
        .map_err(text)?;
    tracing::info!(
        station = outcome.value.station,
        line = outcome.value.line,
        new_station = outcome.value.new_station,
        restored = outcome.value.restored,
        purpose = "disconnect selected merged station pair",
        "Line detached from its junction"
    );
    record.refs.stations.push(outcome.value.new_station);
    Ok(Applied {
        warnings: closure_warnings_for(
            &names,
            project,
            &outcome.removed_across_one_shot,
            &outcome.sweep,
            ACROSS_BY_DETACH,
            ONE_POINT_BY_PROMOTION,
            "unmerge pair",
        ),
        identities: project.identity_notice(&outcome.identities),
        ..Applied::default()
    })
}

/// Remove Zero Datum (plan 5.7, E1): the datum the slot has; refused, in
/// 0.6.0's words, when it has none or names no station.
fn remove_datum(project: &mut Project, station_ref: StationRef) -> Result<Applied, String> {
    if project.resolve_slot(station_ref).is_err() {
        return Err(NOT_A_ZERO_DATUM.to_string());
    }
    let names = ClosureNames::of(project);
    let Some(outcome) = project.remove_datum_at(station_ref).map_err(text)? else {
        return Err(NOT_A_ZERO_DATUM.to_string());
    };
    tracing::debug!(
        ?station_ref,
        remaining_zero_datums = project.datums.len(),
        purpose = "remove GPS anchor",
        "Zero datum removed"
    );
    Ok(Applied {
        warnings: closure_warnings_for(
            &names,
            project,
            &outcome.removed_across_one_shot,
            &outcome.sweep,
            ACROSS_BY_REMOVE_DATUM,
            ONE_POINT_BY_PROMOTION,
            "remove zero datum",
        ),
        identities: project.identity_notice(&outcome.identities),
        ..Applied::default()
    })
}
