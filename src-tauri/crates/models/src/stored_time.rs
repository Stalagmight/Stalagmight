//! Stored timestamp and date normalization shared by the survey model,
//! changeset history entries, and the `.stalx` v2 codec.

use chrono::{DateTime, NaiveDate, Timelike as _, Utc};

/// `0001-01-01T00:00:00Z`, the earliest instant every RFC 3339 reader parses.
const FIRST_SECOND: i64 = -62_135_596_800;
/// `9999-12-31T23:59:59Z`, the latest second every RFC 3339 reader parses.
const LAST_SECOND: i64 = 253_402_300_799;

/// Clamp `at` into years `0001..=9999` UTC and strip leap-second nanoseconds
/// so every RFC 3339 parser accepts it consistently.
#[must_use]
pub fn normalized_time(at: DateTime<Utc>) -> DateTime<Utc> {
    let (Some(first), Some(last)) = (
        DateTime::from_timestamp(FIRST_SECOND, 0),
        DateTime::from_timestamp(LAST_SECOND, 999_999_999),
    ) else {
        return at;
    };
    let at = at.clamp(first, last);
    if at.nanosecond() >= 1_000_000_000 {
        return at.with_nanosecond(999_999_999).unwrap_or(at);
    }
    at
}

/// Clamp `day` into `0001-01-01..=9999-12-31` so every ISO date parser accepts
/// it as `YYYY-MM-DD`.
#[must_use]
pub fn normalized_date(day: NaiveDate) -> NaiveDate {
    match (
        NaiveDate::from_ymd_opt(1, 1, 1),
        NaiveDate::from_ymd_opt(9999, 12, 31),
    ) {
        (Some(first), Some(last)) => day.clamp(first, last),
        _ => day,
    }
}
