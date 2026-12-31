//! The JSON (version 2) path: the app's own decoder, with the reader's caps.

use std::collections::HashSet;
use std::path::Path;
use std::time::Instant;

use stalagmight_persistence::persistence::stalx_v2::{
    self, decode, DecodeError, DecodeOptions, Decoded,
};

use crate::survey::{FileFormat, ReadMeta};
use crate::{
    after_load, check_counts, remaining, validate_datums, CountLimits, InvalidKind, Limit,
    LoadedCounts, ReadError, ReadOptions, Survey,
};

/// Read a JSON `.stalx` copy from disk.
pub(crate) fn read(
    copy: &Path,
    options: &ReadOptions,
    expires: Instant,
) -> Result<Survey, ReadError> {
    remaining(expires)?;
    // The copy is already capped at `max_file_bytes`. Drop the raw bytes
    // immediately after decode so up to `max_file_bytes` (64 MiB) is not held
    // resident across upgrade and solver passes (M7).
    let decoded = {
        let bytes = std::fs::read(copy)?;
        decode_v2(&bytes, options, expires)?
    };
    finish_decoded(decoded, options, expires)
}

/// Read a JSON `.stalx` directly from in-memory bytes (zero disk I/O).
pub(crate) fn read_bytes(
    bytes: &[u8],
    options: &ReadOptions,
    expires: Instant,
) -> Result<Survey, ReadError> {
    remaining(expires)?;
    let decoded = decode_v2(bytes, options, expires)?;
    finish_decoded(decoded, options, expires)
}

fn decode_v2(bytes: &[u8], options: &ReadOptions, expires: Instant) -> Result<Decoded, ReadError> {
    // The deadline reaches into the decode: an earlier file's upgrade runs
    // there, between whose steps it is checked.
    decode(
        bytes,
        &DecodeOptions {
            max_file_bytes: options.max_file_bytes,
            limits: decoder_limits(options.count_limits),
            deadline: Some(expires),
        },
    )
    .map_err(decode_error)
}

fn finish_decoded(
    mut decoded: Decoded,
    options: &ReadOptions,
    expires: Instant,
) -> Result<Survey, ReadError> {
    // A file an earlier build of version 2 wrote reads as the app shows it
    // (plan 2026-11-23 RS 8.2): its junctions and closures by the kept
    // stations rules, not as written.
    decoded.upgrade();
    remaining(expires)?;
    after_load();
    survey_of(&decoded, options, expires)
}

fn survey_of(
    decoded: &Decoded,
    options: &ReadOptions,
    expires: Instant,
) -> Result<Survey, ReadError> {
    let project = &decoded.project;
    check_project(project, options, expires)?;
    remaining(expires)?;
    let none = HashSet::default();
    let survey = Survey::from_model(
        project,
        &ReadMeta {
            format: FileFormat::Json,
            format_version: stalx_v2::VERSION,
            schema_version: 0,
            derived_uuids: &none,
            unresolved_references: 0,
            newer_content: decoded.read_only().map(ToString::to_string),
        },
        options.with_stations,
        expires,
    )?;
    remaining(expires)?;
    Ok(survey)
}

/// Apply the final survey limits to both decoded and converted files.
pub(crate) fn check_project(
    project: &stalagmight_models::survey::Project,
    options: &ReadOptions,
    expires: Instant,
) -> Result<(), ReadError> {
    check_counts(
        &LoadedCounts {
            sections: project.lines().len(),
            shots: project.lines().iter().map(|l| l.shots.len()).sum(),
            station_merges: crate::survey::junction_pair_count(project),
            loop_closures: project.closures.len(),
            cave_section_lines: project
                .lines()
                .iter()
                .filter(|l| l.section_id.is_some())
                .count(),
        },
        options.count_limits,
    )?;
    crate::survey::check_station_name_bytes(project, options.max_file_bytes)?;
    validate_datums(project.datums.iter().map(|d| {
        (
            d.gps.latitude,
            d.gps.longitude,
            d.gps.depth_reference,
            format!("station {}", d.station),
        )
    }))?;
    stalx_v2::check_record_counts_with_limits(
        project,
        &DecodeOptions {
            max_file_bytes: options.max_file_bytes,
            limits: decoder_limits(options.count_limits),
            deadline: Some(expires),
        },
    )
    .map_err(|error| match error {
        stalx_v2::EncodeError::TooComplex { limit, max } => {
            decode_error(DecodeError::TooComplex { limit, max })
        }
        stalx_v2::EncodeError::Original(error) => decode_error(error),
        other => ReadError::Internal(other.to_string()),
    })
}

/// The decoder's caps from the reader's (`CountLimits`' field docs say which
/// is which). History entries and display settings over the decoder's own
/// caps are dropped by the decoder, never refused, and the reader reads
/// neither.
fn decoder_limits(limits: CountLimits) -> stalx_v2::CountLimits {
    stalx_v2::CountLimits {
        stations: limits.station_ids,
        archived: limits.archived,
        lines: limits.sections,
        shots: limits.shots,
        hand_moves: limits.hand_moves,
        datums: limits.zero_datum_extras,
        placements: limits.placements,
        closures: limits.loop_closures,
        sections: limits.cave_sections,
        ignored_warnings: limits.ignored_warnings,
        import_hashes: limits.import_hashes,
        credit_people: limits.credit_people,
        preserved: limits.preserved_content,
        ..stalx_v2::CountLimits::default()
    }
}

/// The reader's name for a decoder cap.
fn reader_limit(limit: stalx_v2::Limit) -> Limit {
    use stalx_v2::Limit as L;
    match limit {
        L::Stations => Limit::StationIds,
        L::Archived => Limit::Archived,
        L::Lines => Limit::Sections,
        L::Shots => Limit::Shots,
        L::HandMoves => Limit::HandMoves,
        L::Datums => Limit::ZeroDatumExtras,
        L::Placements => Limit::Placements,
        L::Closures => Limit::LoopClosures,
        L::Sections => Limit::CaveSections,
        L::IgnoredWarnings => Limit::IgnoredWarnings,
        L::ImportHashes => Limit::ImportHashes,
        L::CreditPeople => Limit::CreditPeople,
        L::CreditBytes => Limit::CreditBytes,
        L::Preserved => Limit::PreservedContent,
    }
}

/// Classify a refusal of the decoder.
pub(crate) fn decode_error(e: DecodeError) -> ReadError {
    let detail = e.to_string();
    match e {
        DecodeError::NotStalx | DecodeError::Legacy => {
            ReadError::invalid(InvalidKind::NotSqlite, detail)
        }
        DecodeError::TooLarge { max, .. } | DecodeError::RepairedTooLarge { max } => {
            ReadError::TooLarge { max }
        }
        DecodeError::NewerVersion { found, supported } => {
            ReadError::NewerFormat { found, supported }
        }
        DecodeError::TooComplex { limit, max } => ReadError::TooComplex {
            what: reader_limit(limit),
            count: max.saturating_add(1),
            max,
        },
        DecodeError::Invalid { ref violations }
            if violations.iter().any(|v| {
                matches!(
                    v,
                    stalagmight_models::survey::Violation::OutOfBounds {
                        field: stalagmight_models::survey::NumberField::DatumGps { .. },
                        ..
                    } | stalagmight_models::survey::Violation::NonFinite {
                        field: stalagmight_models::survey::NumberField::DatumGps { .. },
                        ..
                    }
                )
            }) =>
        {
            ReadError::invalid(InvalidKind::InvalidValue, detail)
        }
        DecodeError::ByteOrderMark
        | DecodeError::UnsupportedVersion { .. }
        | DecodeError::Conventions { .. }
        | DecodeError::Truncated { .. }
        | DecodeError::Syntax { .. }
        | DecodeError::BadValue { .. }
        | DecodeError::Missing { .. }
        | DecodeError::DuplicateKey { .. }
        | DecodeError::TooDeep { .. }
        | DecodeError::MissingEnd
        | DecodeError::DuplicateStation { .. }
        | DecodeError::Invalid { .. } => ReadError::invalid(InvalidKind::Corrupt, detail),
        DecodeError::NewerFeatures { .. } => ReadError::invalid(InvalidKind::NewerFeatures, detail),
        DecodeError::DeadlinePassed => ReadError::invalid(InvalidKind::Deadline, "deadline passed"),
    }
}
