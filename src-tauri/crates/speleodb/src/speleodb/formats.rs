//! Which `.stalx` formats a SpeleoDB server accepts on upload, as its replies
//! say in `X-Stalagmight-Accepts-Formats`: a comma-separated list of format
//! numbers (`1` the older SQLite format, `2` version 2), e.g. `1,2`.
//!
//! The last value each server sent is kept in memory for this session only,
//! so it is never stale across restarts. No header, a header without the
//! format, a value that does not parse, or no reply yet all mean "not
//! listed": an older-format project linked to that server keeps waiting.

use std::collections::{BTreeSet, HashMap};
use std::sync::{Mutex, OnceLock, PoisonError};

/// The reply header, lower-cased as `http` stores names.
pub const ACCEPTS_FORMATS_HEADER: &str = "x-stalagmight-accepts-formats";

/// The `.stalx` version 2 format number the header lists.
pub const FORMAT_V2: u16 = 2;

/// A header longer than this is not a list of a few small numbers.
const MAX_HEADER_BYTES: usize = 128;

/// A list with more entries than this is not one a server sends.
const MAX_FORMATS: usize = 16;

/// The formats a header value lists; empty when it lists none or is not a
/// well-formed list. Each entry is 1 to 4 ASCII digits, optionally padded
/// with spaces or tabs; one malformed entry voids the whole value, so a
/// garbled header can never read as listing a format by accident.
pub fn parse_accepted_formats(value: &[u8]) -> BTreeSet<u16> {
    if value.len() > MAX_HEADER_BYTES {
        return BTreeSet::new();
    }
    let mut formats = BTreeSet::new();
    let mut entries = 0;
    for entry in value.split(|b| *b == b',') {
        entries += 1;
        let entry = trim_ows(entry);
        let well_formed = (1..=4).contains(&entry.len()) && entry.iter().all(u8::is_ascii_digit);
        if !well_formed || entries > MAX_FORMATS {
            return BTreeSet::new();
        }
        let number = entry
            .iter()
            .fold(0_u16, |n, digit| n * 10 + u16::from(digit - b'0'));
        formats.insert(number);
    }
    formats
}

/// `entry` without HTTP's optional whitespace (spaces and tabs) around it.
fn trim_ows(entry: &[u8]) -> &[u8] {
    let ows = |b: &u8| *b == b' ' || *b == b'\t';
    let start = entry.iter().position(|b| !ows(b)).unwrap_or(entry.len());
    let end = entry.iter().rposition(|b| !ows(b)).map_or(start, |i| i + 1);
    &entry[start..end]
}

/// The formats every value of the header in `headers` lists together (a
/// repeated header is one comma-joined list, as HTTP defines it); empty with
/// no header or when any value is malformed.
pub fn accepted_formats_of(headers: &reqwest::header::HeaderMap) -> BTreeSet<u16> {
    let mut formats = BTreeSet::new();
    for value in headers.get_all(ACCEPTS_FORMATS_HEADER) {
        let listed = parse_accepted_formats(value.as_bytes());
        if listed.is_empty() {
            return BTreeSet::new();
        }
        formats.extend(listed);
    }
    formats
}

fn last_seen() -> &'static Mutex<HashMap<String, BTreeSet<u16>>> {
    static LAST: OnceLock<Mutex<HashMap<String, BTreeSet<u16>>>> = OnceLock::new();
    LAST.get_or_init(Mutex::default)
}

/// Record a reply from `endpoint`: what it lists replaces what that server's
/// previous reply listed, a reply without the header included.
pub fn note_reply(endpoint: &str, headers: &reqwest::header::HeaderMap) {
    note_formats(endpoint, accepted_formats_of(headers));
}

/// [`note_reply`] with the formats already read.
pub fn note_formats(endpoint: &str, formats: BTreeSet<u16>) {
    let key = super::auth::normalize_endpoint(endpoint);
    last_seen()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .insert(key, formats);
}

/// Whether the last reply this session from `endpoint` listed `format`.
pub fn server_accepts(endpoint: &str, format: u16) -> bool {
    let key = super::auth::normalize_endpoint(endpoint);
    last_seen()
        .lock()
        .unwrap_or_else(PoisonError::into_inner)
        .get(&key)
        .is_some_and(|formats| formats.contains(&format))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn listed(value: &[u8]) -> Vec<u16> {
        parse_accepted_formats(value).into_iter().collect()
    }

    #[test]
    fn a_well_formed_list_reads_every_format() {
        assert_eq!(listed(b"1,2"), vec![1, 2]);
        assert_eq!(listed(b" 2 "), vec![2]);
        assert_eq!(listed(b"2,\t1 , 3"), vec![1, 2, 3]);
        assert_eq!(listed(b"2,2"), vec![2]);
        assert_eq!(listed(b"0002"), vec![2]);
    }

    #[test]
    fn a_garbled_value_lists_nothing() {
        for value in [
            &b""[..],
            b" ",
            b",",
            b"1,",
            b",2",
            b"1,,2",
            b"2.0",
            b"v2",
            b"-2",
            b"+2",
            b"1;2",
            b"1 2",
            b"2,abc",
            b"0x2",
            b"\xff\xfe",
            b"2\x00",
            "\u{0662}".as_bytes(),
            b"99999",
            b"18446744073709551617",
            b"1,2\r\n",
        ] {
            assert!(
                parse_accepted_formats(value).is_empty(),
                "{:?}",
                String::from_utf8_lossy(value)
            );
        }
    }

    #[test]
    fn an_oversized_value_lists_nothing() {
        let long = format!("2,{}", "1,".repeat(200));
        assert!(parse_accepted_formats(long.as_bytes()).is_empty());
        let many = vec!["2"; MAX_FORMATS + 1].join(",");
        assert!(many.len() <= MAX_HEADER_BYTES);
        assert!(parse_accepted_formats(many.as_bytes()).is_empty());
        let most = vec!["2"; MAX_FORMATS].join(",");
        assert_eq!(listed(most.as_bytes()), vec![2]);
    }

    #[test]
    fn every_value_of_a_repeated_header_counts_and_one_bad_value_voids_them() {
        use reqwest::header::{HeaderMap, HeaderValue};
        let mut headers = HeaderMap::new();
        assert!(accepted_formats_of(&headers).is_empty());
        headers.append(ACCEPTS_FORMATS_HEADER, HeaderValue::from_static("1"));
        headers.append(ACCEPTS_FORMATS_HEADER, HeaderValue::from_static("2"));
        assert_eq!(
            accepted_formats_of(&headers)
                .into_iter()
                .collect::<Vec<_>>(),
            vec![1, 2]
        );
        headers.append(ACCEPTS_FORMATS_HEADER, HeaderValue::from_static("two"));
        assert!(accepted_formats_of(&headers).is_empty());
        let mut mixed_case = HeaderMap::new();
        mixed_case.insert(
            reqwest::header::HeaderName::from_static("x-stalagmight-accepts-formats"),
            HeaderValue::from_static("2"),
        );
        assert!(accepted_formats_of(&mixed_case).contains(&FORMAT_V2));
    }

    #[test]
    fn the_last_reply_of_each_server_decides() {
        use reqwest::header::{HeaderMap, HeaderValue};
        let a = "https://formats-a.test/";
        let b = "https://formats-b.test";
        assert!(!server_accepts(a, FORMAT_V2), "no reply yet means wait");
        let mut lists_two = HeaderMap::new();
        lists_two.insert(ACCEPTS_FORMATS_HEADER, HeaderValue::from_static("1,2"));
        note_reply(a, &lists_two);
        assert!(server_accepts(a, FORMAT_V2));
        assert!(server_accepts("https://formats-a.test", FORMAT_V2));
        assert!(!server_accepts(b, FORMAT_V2), "another server's reply");
        note_reply(a, &HeaderMap::new());
        assert!(!server_accepts(a, FORMAT_V2), "a later reply without it");
        let mut only_one = HeaderMap::new();
        only_one.insert(ACCEPTS_FORMATS_HEADER, HeaderValue::from_static("1"));
        note_reply(b, &only_one);
        assert!(!server_accepts(b, FORMAT_V2));
    }
}
