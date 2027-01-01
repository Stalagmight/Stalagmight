//! Scalar writers with the format's canonical spellings, and the small object
//! builder the encoder uses. Every byte the encoder emits goes through here,
//! so the canonical rules live in one place:
//!
//! - strings: UTF-8, escaped minimally (`"`, `\`, and U+0000-U+001F; `\b`,
//!   `\f`, `\n`, `\r`, `\t` short, the rest `\u00xx` lowercase);
//! - floats: finite only, the shortest text that reads back to the same bits
//!   (ryu), `-0.0` kept, whole numbers with `.0`;
//! - integers: decimal, at most [`MAX_INTEGER`];
//! - times: RFC 3339 UTC with nine fractional digits and `Z`, after the #810
//!   clamp into years 0001-9999;
//! - dates: `YYYY-MM-DD`.

use chrono::{DateTime, Datelike as _, NaiveDate, Timelike as _, Utc};

pub(crate) use crate::models::normalized_date;
pub(super) use crate::models::normalized_time;

use super::error::EncodeError;
use super::MAX_INTEGER;

/// Lookup table marking bytes that require JSON string escaping (`"`, `\`, or
/// control characters `0x00..=0x1f`).
const ESCAPE_TABLE: [u8; 256] = {
    let mut t = [0u8; 256];
    let mut i = 0;
    while i < 0x20 {
        t[i] = b'u';
        i += 1;
    }
    t[b'"' as usize] = b'"';
    t[b'\\' as usize] = b'\\';
    t[0x08] = b'b';
    t[0x0c] = b'f';
    t[b'\n' as usize] = b'n';
    t[b'\r' as usize] = b'r';
    t[b'\t' as usize] = b't';
    t
};

/// Parse a stored time (any RFC 3339 offset), [`normalized_time`].
pub(super) fn parse_time(text: &str) -> Option<DateTime<Utc>> {
    DateTime::parse_from_rfc3339(text)
        .ok()
        .map(|t| normalized_time(t.with_timezone(&Utc)))
}

/// Parse a stored date (`YYYY-MM-DD`; a sign before years outside 0-9999).
pub(super) fn parse_date(text: &str) -> Option<NaiveDate> {
    text.parse::<NaiveDate>().ok().map(normalized_date)
}

/// A bounded canonical writer. Counting mode uses the same spellings to
/// budget survey repairs before copying any station names.
pub(super) struct Output<'a> {
    bytes: Option<&'a mut Vec<u8>>,
    size: usize,
    cap: usize,
}

impl<'a> Output<'a> {
    pub(super) fn new(bytes: &'a mut Vec<u8>, cap: usize) -> Self {
        Self {
            size: bytes.len(),
            bytes: Some(bytes),
            cap,
        }
    }

    pub(super) const fn counting(cap: usize) -> Self {
        Self {
            size: 0,
            bytes: None,
            cap,
        }
    }

    pub(super) const fn len(&self) -> usize {
        self.size
    }

    pub(super) fn truncate(&mut self, size: usize) {
        if let Some(bytes) = &mut self.bytes {
            bytes.truncate(size);
        }
        self.size = self.size.min(size);
    }

    #[inline]
    pub(super) fn push(&mut self, byte: u8) -> Result<(), EncodeError> {
        self.extend_from_slice(&[byte])
    }

    #[inline]
    pub(super) fn check_additional(&self, len: usize) -> Result<usize, EncodeError> {
        let size = self.size.saturating_add(len);
        if size > self.cap {
            return Err(EncodeError::TooLarge {
                size,
                cap: self.cap,
            });
        }
        Ok(size)
    }

    #[inline]
    pub(super) fn extend_from_slice(&mut self, part: &[u8]) -> Result<(), EncodeError> {
        let size = self.check_additional(part.len())?;
        if let Some(bytes) = &mut self.bytes {
            if size > bytes.capacity() && bytes.capacity() > self.cap / 2 {
                // Geometric growth would reserve more than the entire file budget.
                bytes.reserve_exact(self.cap - bytes.len());
            }
            bytes.extend_from_slice(part);
        }
        self.size = size;
        Ok(())
    }
}

/// First byte offset requiring JSON string escaping, or `None` when the
/// string can be copied verbatim between quotes.
#[inline]
fn first_escape_byte(bytes: &[u8]) -> Option<usize> {
    bytes
        .iter()
        .position(|&b| b < 0x20 || b == b'"' || b == b'\\')
}

/// Emit canonical JSON spans without allocating an escaped copy.
fn escaped_from<E>(
    bytes: &[u8],
    first: usize,
    mut emit: impl FnMut(&[u8]) -> Result<(), E>,
) -> Result<(), E> {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    emit(b"\"")?;
    let mut start = 0;
    for (i, &b) in bytes.iter().enumerate().skip(first) {
        let short = ESCAPE_TABLE[usize::from(b)];
        if short == 0 {
            continue;
        }
        if start < i {
            emit(&bytes[start..i])?;
        }
        if short == b'u' {
            emit(&[
                b'\\',
                b'u',
                b'0',
                b'0',
                HEX[usize::from(b >> 4)],
                HEX[usize::from(b & 0x0f)],
            ])?;
        } else {
            emit(&[b'\\', short])?;
        }
        start = i + 1;
    }
    if start < bytes.len() {
        emit(&bytes[start..])?;
    }
    emit(b"\"")
}

pub(super) fn string(out: &mut Vec<u8>, value: &str) {
    let bytes = value.as_bytes();
    if let Some(first) = first_escape_byte(bytes) {
        let Ok(()) = escaped_from(bytes, first, |part| {
            out.extend_from_slice(part);
            Ok::<(), std::convert::Infallible>(())
        });
    } else {
        out.reserve(bytes.len() + 2);
        out.push(b'"');
        out.extend_from_slice(bytes);
        out.push(b'"');
    }
}

pub(super) fn quoted(out: &mut Output<'_>, value: &str) -> Result<(), EncodeError> {
    let bytes = value.as_bytes();
    if let Some(first) = first_escape_byte(bytes) {
        escaped_from(bytes, first, |part| out.extend_from_slice(part))
    } else {
        let size = out.check_additional(bytes.len() + 2)?;
        if let Some(buf) = &mut out.bytes {
            if size > buf.capacity() && buf.capacity() > out.cap / 2 {
                buf.reserve_exact(out.cap - buf.len());
            } else {
                buf.reserve(bytes.len() + 2);
            }
            buf.push(b'"');
            buf.extend_from_slice(bytes);
            buf.push(b'"');
        }
        out.size = size;
        Ok(())
    }
}

/// A finite float in its shortest round-trip spelling, or the error that
/// names where the non-finite value is (OPT-05: non-generic fast path).
#[inline]
pub(super) fn float(
    out: &mut Output<'_>,
    value: f64,
    at: impl FnOnce() -> String,
) -> Result<(), EncodeError> {
    if value.is_finite() {
        push_finite_f64(out, value)
    } else {
        non_finite_err(value, at)
    }
}

#[inline]
fn push_finite_f64(out: &mut Output<'_>, value: f64) -> Result<(), EncodeError> {
    let mut buffer = ryu::Buffer::new();
    out.extend_from_slice(buffer.format_finite(value).as_bytes())
}

#[cold]
#[inline(never)]
fn non_finite_err(value: f64, at: impl FnOnce() -> String) -> Result<(), EncodeError> {
    Err(EncodeError::NonFinite { at: at(), value })
}

/// An integer, refused above [`MAX_INTEGER`].
#[inline]
pub(super) fn integer(
    out: &mut Output<'_>,
    value: u64,
    at: impl FnOnce() -> String,
) -> Result<(), EncodeError> {
    if value > MAX_INTEGER {
        return Err(EncodeError::IntegerTooLarge { at: at(), value });
    }
    small(out, value)
}

/// An integer known to be small (ids below 2^32, counts) - formatted via `itoa`
/// instead of `std::fmt::write!` (OPT-05).
#[inline]
pub(super) fn small(out: &mut Output<'_>, value: u64) -> Result<(), EncodeError> {
    let mut buf = itoa::Buffer::new();
    out.extend_from_slice(buf.format(value).as_bytes())
}

/// A signed integer known to be small (an epoch year).
#[inline]
pub(super) fn signed(out: &mut Output<'_>, value: i64) -> Result<(), EncodeError> {
    let mut buf = itoa::Buffer::new();
    out.extend_from_slice(buf.format(value).as_bytes())
}

#[inline]
pub(super) fn boolean(out: &mut Output<'_>, value: bool) -> Result<(), EncodeError> {
    out.extend_from_slice(if value { b"true" } else { b"false" })
}

/// Write a 2-digit ASCII decimal value into `dst[0..2]`.
#[inline]
fn put2(dst: &mut [u8], v: u32) {
    dst[0] = b'0' + (v / 10) as u8;
    dst[1] = b'0' + (v % 10) as u8;
}

/// Write a 4-digit ASCII decimal value into `dst[0..4]`.
#[inline]
fn put4(dst: &mut [u8], v: u32) {
    dst[0] = b'0' + ((v / 1000) % 10) as u8;
    dst[1] = b'0' + ((v / 100) % 10) as u8;
    dst[2] = b'0' + ((v / 10) % 10) as u8;
    dst[3] = b'0' + (v % 10) as u8;
}

/// Stack-formatted RFC 3339 UTC timestamp with 9 fractional digits and quotes
/// (`"YYYY-MM-DDTHH:MM:SS.nnnnnnnnnZ"` = 32 bytes, zero heap allocation, OPT-05).
pub(super) fn time(out: &mut Output<'_>, at: DateTime<Utc>) -> Result<(), EncodeError> {
    let t = normalized_time(at);
    let mut buf = *b"\"0000-00-00T00:00:00.000000000Z\"";
    put4(&mut buf[1..5], t.year().max(1) as u32);
    put2(&mut buf[6..8], t.month());
    put2(&mut buf[9..11], t.day());
    put2(&mut buf[12..14], t.hour());
    put2(&mut buf[15..17], t.minute());
    put2(&mut buf[18..20], t.second());
    let mut ns = t.nanosecond();
    for slot in buf[21..30].iter_mut().rev() {
        *slot = b'0' + (ns % 10) as u8;
        ns /= 10;
    }
    out.extend_from_slice(&buf)
}

#[cfg(test)]
pub(super) fn time_text(at: DateTime<Utc>) -> String {
    let mut out = Vec::with_capacity(32);
    assert!(time(&mut Output::new(&mut out, 32), at).is_ok());
    String::from_utf8(out[1..out.len() - 1].to_vec()).unwrap_or_default()
}

/// Stack-formatted `"YYYY-MM-DD"` date (12 bytes, zero heap allocation, OPT-05).
pub(super) fn date(out: &mut Output<'_>, day: NaiveDate) -> Result<(), EncodeError> {
    let d = normalized_date(day);
    let mut buf = *b"\"0000-00-00\"";
    put4(&mut buf[1..5], d.year().max(1) as u32);
    put2(&mut buf[6..8], d.month());
    put2(&mut buf[9..11], d.day());
    out.extend_from_slice(&buf)
}

/// An object being written: `{`, then `"key":value` pairs, then `}`.
pub(super) struct Obj<'a, 'b> {
    out: &'a mut Output<'b>,
    first: bool,
}

impl<'a, 'b> Obj<'a, 'b> {
    pub(super) fn open(out: &'a mut Output<'b>) -> Result<Self, EncodeError> {
        out.push(b'{')?;
        Ok(Self { out, first: true })
    }

    /// Start a pair and hand back the buffer for its value.
    pub(super) fn key(&mut self, key: &str) -> Result<&mut Output<'b>, EncodeError> {
        if !self.first {
            self.out.push(b',')?;
        }
        self.first = false;
        quoted(self.out, key)?;
        self.out.push(b':')?;
        Ok(self.out)
    }

    pub(super) fn preserved(
        &mut self,
        pairs: &[(String, super::RawJson)],
    ) -> Result<(), EncodeError> {
        for (key, value) in pairs {
            self.key(key)?
                .extend_from_slice(value.as_str().as_bytes())?;
        }
        Ok(())
    }

    pub(super) fn close(self) -> Result<(), EncodeError> {
        self.out.push(b'}')
    }
}
