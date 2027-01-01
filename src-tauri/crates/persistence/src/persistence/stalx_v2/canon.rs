//! Canonical text of a JSON value the format keeps without interpreting it
//! (preserved unknown content, history entries): insignificant whitespace
//! removed, strings re-escaped the canonical way, numbers, literals and key
//! order exactly as written.
//!
//! Iterative, so a deeply nested hostile value cannot overflow the stack; the
//! depth is capped at [`MAX_DEPTH`] all the same.

use std::borrow::Cow;
use std::collections::HashSet;

use super::write::string;
use super::{DecodeError, Limit, MAX_DEPTH};

/// Bound the keys held for duplicate detection across all open objects.
pub(super) const MAX_CANONICAL_KEYS: usize = 65_536;

/// Why a value could not be canonicalised.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) enum CanonError {
    TooDeep,
    TooManyKeys,
    Invalid(String),
}

impl CanonError {
    pub(super) fn into_decode(self, at: String) -> DecodeError {
        match self {
            Self::TooDeep => DecodeError::TooDeep { at },
            Self::TooManyKeys => DecodeError::TooComplex {
                limit: Limit::Preserved,
                max: MAX_CANONICAL_KEYS,
            },
            Self::Invalid(message) => DecodeError::BadValue { at, message },
        }
    }

    pub(super) fn message(&self) -> String {
        match self {
            Self::TooDeep => format!("nested deeper than {MAX_DEPTH} levels"),
            Self::TooManyKeys => format!("more than {MAX_CANONICAL_KEYS} object keys"),
            Self::Invalid(message) => message.clone(),
        }
    }
}

/// The canonical text of `text`, one well-formed JSON value (as a
/// `serde_json::value::RawValue` holds it).
pub(super) fn canonical(text: &str) -> Result<String, String> {
    canonical_checked(text).map_err(|e| e.message())
}

/// Duplicate-key tracker for one open object: avoids heap `HashSet` overhead
/// for typical small objects (<= 8 keys) and upgrades to a `HashSet` above that.
enum ObjectKeys<'a> {
    Small(Vec<Cow<'a, str>>),
    Large(HashSet<Cow<'a, str>>),
}

impl<'a> ObjectKeys<'a> {
    fn new() -> Self {
        Self::Small(Vec::new())
    }

    fn len(&self) -> usize {
        match self {
            Self::Small(v) => v.len(),
            Self::Large(s) => s.len(),
        }
    }

    fn insert(&mut self, key: Cow<'a, str>) -> bool {
        match self {
            Self::Small(v) => {
                if v.iter().any(|existing| existing.as_ref() == key.as_ref()) {
                    return false;
                }
                if v.len() >= 8 {
                    let mut set = HashSet::with_capacity(v.len() + 4);
                    for existing in v.drain(..) {
                        set.insert(existing);
                    }
                    set.insert(key);
                    *self = Self::Large(set);
                } else {
                    v.push(key);
                }
                true
            }
            Self::Large(set) => set.insert(key),
        }
    }
}

pub(super) fn canonical_checked(text: &str) -> Result<String, CanonError> {
    enum Frame<'a> {
        Array,
        Object(ObjectKeys<'a>),
    }

    let bytes = text.as_bytes();
    let mut stack = Vec::new();
    let mut live_keys = 0;
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while let Some(&b) = bytes.get(i) {
        match b {
            b' ' | b'\t' | b'\n' | b'\r' => i += 1,
            b'{' | b'[' => {
                if stack.len() >= MAX_DEPTH {
                    return Err(CanonError::TooDeep);
                }
                stack.push(if b == b'{' {
                    Frame::Object(ObjectKeys::new())
                } else {
                    Frame::Array
                });
                out.push(b);
                i += 1;
            }
            b'}' | b']' => {
                if let Some(Frame::Object(seen)) = stack.pop() {
                    live_keys -= seen.len();
                }
                out.push(b);
                i += 1;
            }
            b',' | b':' => {
                out.push(b);
                i += 1;
            }
            b'"' => {
                let (end, has_escape) = string_end(bytes, i)
                    .ok_or_else(|| CanonError::Invalid("an unterminated string".to_string()))?;
                let token = text
                    .get(i..end)
                    .ok_or_else(|| CanonError::Invalid("a string is not UTF-8".to_string()))?;
                // RawValue has checked syntax. Within an object only a key
                // can follow its opening brace or a member separator.
                let is_key = matches!(out.last(), Some(b'{' | b','));
                let in_object = is_key && matches!(stack.last(), Some(Frame::Object(_)));
                let decoded = if !has_escape {
                    out.extend_from_slice(token.as_bytes());
                    in_object.then(|| Cow::Borrowed(&token[1..token.len() - 1]))
                } else if !in_object
                    && is_canonical_escaped_inner(&token.as_bytes()[1..token.len() - 1])
                {
                    out.extend_from_slice(token.as_bytes());
                    None
                } else {
                    let decoded: String = serde_json::from_str(token)
                        .map_err(|e| CanonError::Invalid(e.to_string()))?;
                    string(&mut out, &decoded);
                    in_object.then_some(Cow::Owned(decoded))
                };
                if let (Some(key), Some(Frame::Object(keys))) = (decoded, stack.last_mut()) {
                    if live_keys == MAX_CANONICAL_KEYS {
                        return Err(CanonError::TooManyKeys);
                    }
                    if !keys.insert(key) {
                        return Err(CanonError::Invalid("duplicate object key".to_string()));
                    }
                    live_keys += 1;
                }
                i = end;
            }
            _ => {
                let start = i;
                while let Some(&c) = bytes.get(i) {
                    if matches!(
                        c,
                        b' ' | b'\t'
                            | b'\n'
                            | b'\r'
                            | b','
                            | b':'
                            | b'{'
                            | b'}'
                            | b'['
                            | b']'
                            | b'"'
                    ) {
                        break;
                    }
                    i += 1;
                }
                let token = &text[start..i];
                if matches!(b, b'-' | b'0'..=b'9')
                    && (token.len() > 18 || token.contains(['.', 'e', 'E']))
                    && !token.parse::<f64>().is_ok_and(f64::is_finite)
                {
                    return Err(CanonError::Invalid("non-finite number".to_string()));
                }
                out.extend_from_slice(token.as_bytes());
            }
        }
    }
    String::from_utf8(out).map_err(|e| CanonError::Invalid(e.to_string()))
}

/// True when the raw bytes inside a JSON string only use canonical short
/// escapes (`\"`, `\\`, `\b`, `\f`, `\n`, `\r`, `\t`) and contain no raw
/// control characters (`< 0x20`), so the token is already in canonical form.
fn is_canonical_escaped_inner(inner: &[u8]) -> bool {
    let mut i = 0;
    while i < inner.len() {
        let b = inner[i];
        if b < 0x20 {
            return false;
        }
        if b == b'\\' {
            let Some(&next) = inner.get(i + 1) else {
                return false;
            };
            if !matches!(next, b'"' | b'\\' | b'b' | b'f' | b'n' | b'r' | b't') {
                return false;
            }
            i += 2;
        } else {
            i += 1;
        }
    }
    true
}

/// The index just past the closing quote of the string that opens at `start`,
/// paired with whether any backslash escape was seen inside it.
fn string_end(bytes: &[u8], start: usize) -> Option<(usize, bool)> {
    let mut i = start + 1;
    let mut has_escape = false;
    while i < bytes.len() {
        let off = memchr::memchr2(b'"', b'\\', &bytes[i..])?;
        i += off;
        if bytes[i] == b'\\' {
            has_escape = true;
            i += 2;
        } else {
            return Some((i + 1, has_escape));
        }
    }
    None
}
