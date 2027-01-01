//! The durable save (plan 6.5): write `<file>.tmp` beside the destination,
//! `sync_all` it, check the external-modification guard, rename it over the
//! destination, fsync the parent directory. One data fsync and one directory
//! fsync. No handle on the destination is open across the rename (Windows
//! refuses to rename over an open file).
//!
//! A first save ([`Guard::Absent`]) must not replace a file that appears
//! between its check and that last step, so on Unix the last step itself
//! refuses a taken name: the temp is hard-linked to the destination (which
//! fails when the name exists, even as a dangling link) and then unlinked.
//! Where the filesystem has no hard links (FAT, some network volumes), and on
//! Windows, it is the checked rename, which leaves that window open: a file
//! created in the instant between the check and the rename is replaced.
//!
//! The guard remembers the size, modification time and SHA-256 of the bytes
//! last read or written ([`Fingerprint`]); before the rename, a destination
//! whose content differs refuses the write so the app can ask (reload,
//! overwrite, save as).

use std::collections::HashMap;
use std::fmt;
use std::fs::{File, OpenOptions};
use std::io::{BufWriter, Read as _, Write as _};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::SystemTime;

use sha2::{Digest as _, Sha256};

use super::decode::{sniff_detail, Sniffed};
use crate::persistence::open_regular;

/// Stack buffer size for streaming SHA-256 fingerprint checks (fits in L1
/// cache and stays within clippy's 16 KiB stack-array limit with zero heap
/// allocations).
const STREAM_BUF_BYTES: usize = 16 * 1024;

/// Initial prefix chunk size for header-first format sniffing.
const SNIFF_CHUNK_BYTES: usize = 4 * 1024;

/// What the guard knows about a file's content.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Fingerprint {
    pub len: u64,
    /// The modification time, where the filesystem gives one. Informative:
    /// the content comparison uses the length and the hash.
    pub modified: Option<SystemTime>,
    pub sha256: [u8; 32],
}

impl Fingerprint {
    /// The fingerprint of `bytes` (as last read or written).
    pub fn of(bytes: &[u8], modified: Option<SystemTime>) -> Self {
        Self {
            len: bytes.len() as u64,
            modified,
            sha256: Sha256::digest(bytes).into(),
        }
    }

    /// Read a file of at most `max_bytes` and fingerprint it in one go (what
    /// an open does). A larger file is refused before it is read.
    pub fn read(path: &Path, max_bytes: u64) -> std::io::Result<(Vec<u8>, Self)> {
        let (bytes, modified) = read_capped_with_modified(path, max_bytes)?;
        let fingerprint = Self::of(&bytes, modified);
        Ok((bytes, fingerprint))
    }

    /// Fingerprint a file of at most `max_bytes` by streaming in fixed-size
    /// chunks, without buffering the whole file in memory. A larger file is
    /// refused before it is read, and a file growing past `max_bytes` mid-read
    /// is refused with `InvalidData`.
    pub fn hash_file(path: &Path, max_bytes: u64) -> std::io::Result<Self> {
        Self::hash_opened(open_regular(path)?, max_bytes)
    }

    /// Like [`Self::hash_file`], refusing a symbolic link at the final component.
    pub fn hash_file_nofollow(path: &Path, max_bytes: u64) -> std::io::Result<Self> {
        Self::hash_opened(crate::persistence::open_regular_nofollow(path)?, max_bytes)
    }

    fn hash_opened(
        (file, metadata): (File, std::fs::Metadata),
        max_bytes: u64,
    ) -> std::io::Result<Self> {
        if metadata.len() > max_bytes {
            return Err(too_large_error(max_bytes));
        }
        let modified = metadata.modified().ok();
        fingerprint_stream(file, &[], modified, max_bytes)
    }

    /// Whether `path` still holds the exact bytes `expected` describes, checked
    /// without buffering the file in memory. Returns `Ok(false)` immediately
    /// without reading when the file's length differs from `expected.len` or
    /// when the file grows past `expected.len` mid-read.
    pub fn matches_path(path: &Path, expected: &Self) -> std::io::Result<bool> {
        Self::matches_open_file(open_regular(path)?, expected)
    }

    /// Like [`Self::matches_path`], returning the `Metadata` of the exact open
    /// handle that was hashed when content matches, or `Ok(None)` on mismatch.
    pub fn matches_path_with_metadata(
        path: &Path,
        expected: &Self,
    ) -> std::io::Result<Option<std::fs::Metadata>> {
        let (file, metadata) = open_regular(path)?;
        if metadata.len() != expected.len {
            return Ok(None);
        }
        let modified = metadata.modified().ok();
        match fingerprint_stream(file, &[], modified, expected.len) {
            Ok(found) if found.same_content(expected) => Ok(Some(metadata)),
            Ok(_) => Ok(None),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Ok(None),
            Err(e) => Err(e),
        }
    }

    /// Check a file whose final component must still be a regular file.
    pub fn matches_path_nofollow(path: &Path, expected: &Self) -> std::io::Result<bool> {
        Self::matches_open_file(crate::persistence::open_regular_nofollow(path)?, expected)
    }

    fn matches_open_file(
        (file, metadata): (File, std::fs::Metadata),
        expected: &Self,
    ) -> std::io::Result<bool> {
        if metadata.len() != expected.len {
            return Ok(false);
        }
        let modified = metadata.modified().ok();
        match fingerprint_stream(file, &[], modified, expected.len) {
            Ok(found) => Ok(found.same_content(expected)),
            Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Ok(false),
            Err(e) => Err(e),
        }
    }

    /// Same content (length and hash), whatever the modification time says.
    pub fn same_content(&self, other: &Self) -> bool {
        self.len == other.len && self.sha256 == other.sha256
    }

    /// Stream SHA-256 directly from an already-open `File` without buffering
    /// the whole file in memory (OPT-02 / H6).
    pub(in crate::persistence) fn hash_open_file(
        file: File,
        max_bytes: u64,
    ) -> std::io::Result<Self> {
        let metadata = file.metadata()?;
        if metadata.len() > max_bytes {
            return Err(too_large_error(max_bytes));
        }
        let modified = metadata.modified().ok();
        fingerprint_stream(file, &[], modified, max_bytes)
    }
}

/// Result of header-first sniffing a project file with fingerprinting:
/// version 2 files are read into memory and fingerprinted from one open
/// handle, legacy SQLite files are fingerprinted by streaming without
/// full-file buffering, and unknown files are rejected from their prefix.
#[derive(Debug)]
pub enum OpenedFile {
    InvalidVersion {
        found: String,
    },
    V2 {
        bytes: Vec<u8>,
        fingerprint: Fingerprint,
    },
    Legacy {
        fingerprint: Fingerprint,
    },
    Unknown {
        len: u64,
    },
}

/// Result of header-first sniffing a project file when only version 2 files
/// need their full bytes loaded (skipping both buffering and hashing for
/// legacy and unknown files).
#[derive(Debug)]
pub enum SniffedRead {
    InvalidVersion {
        found: String,
    },
    V2 {
        bytes: Vec<u8>,
        modified: Option<SystemTime>,
    },
    Legacy,
    Unknown {
        len: u64,
    },
}

/// Open `path`, enforce `max_bytes`, sniff its header prefix, and then:
/// - for version 2: finish reading the same handle into `Vec<u8>` + fingerprint;
/// - for legacy SQLite: stream-hash the same handle into a `Fingerprint`
///   without buffering the file in memory;
/// - for unknown files: stop after the prefix without reading the rest.
pub fn open_sniffed(path: &Path, max_bytes: u64) -> std::io::Result<OpenedFile> {
    match sniff_open_file(path, max_bytes)? {
        SniffedOpen::V2 {
            file,
            prefix,
            metadata_len,
            modified,
        } => {
            let bytes = finish_read_v2(file, prefix, metadata_len, max_bytes)?;
            let fingerprint = Fingerprint::of(&bytes, modified);
            Ok(OpenedFile::V2 { bytes, fingerprint })
        }
        SniffedOpen::Legacy {
            file,
            prefix,
            modified,
        } => {
            let fingerprint = fingerprint_stream(file, &prefix, modified, max_bytes)?;
            Ok(OpenedFile::Legacy { fingerprint })
        }
        SniffedOpen::InvalidVersion { found, .. } => Ok(OpenedFile::InvalidVersion { found }),
        SniffedOpen::Unknown { len } => Ok(OpenedFile::Unknown { len }),
    }
}

/// Open `path`, enforce `max_bytes`, sniff its header prefix, and finish
/// reading into memory ONLY for version 2 files. Legacy and unknown files
/// return after reading only the header prefix (no whole-file buffer or hash).
pub fn read_v2_or_sniff(path: &Path, max_bytes: u64) -> std::io::Result<SniffedRead> {
    match sniff_open_file(path, max_bytes)? {
        SniffedOpen::V2 {
            file,
            prefix,
            metadata_len,
            modified,
        } => {
            let bytes = finish_read_v2(file, prefix, metadata_len, max_bytes)?;
            Ok(SniffedRead::V2 { bytes, modified })
        }
        SniffedOpen::Legacy { .. } => Ok(SniffedRead::Legacy),
        SniffedOpen::InvalidVersion { found, .. } => Ok(SniffedRead::InvalidVersion { found }),
        SniffedOpen::Unknown { len } => Ok(SniffedRead::Unknown { len }),
    }
}

enum SniffedOpen {
    InvalidVersion {
        found: String,
        #[cfg(test)]
        len: u64,
    },
    V2 {
        file: File,
        prefix: Vec<u8>,
        metadata_len: u64,
        modified: Option<SystemTime>,
    },
    Legacy {
        file: File,
        prefix: Vec<u8>,
        modified: Option<SystemTime>,
    },
    Unknown {
        len: u64,
    },
}

fn too_large_error(max_bytes: u64) -> std::io::Error {
    const MIB: u64 = 1024 * 1024;
    let limit = if max_bytes >= MIB && max_bytes.is_multiple_of(MIB) {
        format!("{} MiB", max_bytes / MIB)
    } else {
        format!("{max_bytes} bytes")
    };
    std::io::Error::new(
        std::io::ErrorKind::InvalidData,
        format!("the file is larger than {limit}, the most Stalagmight reads"),
    )
}

fn sniff_open_file(path: &Path, max_bytes: u64) -> std::io::Result<SniffedOpen> {
    let incomplete_cap = max_bytes.min(super::MAX_V2_FILE_BYTES);
    sniff_open_file_with_cap(path, max_bytes, incomplete_cap).map(|(opened, _)| opened)
}

#[cfg(test)]
pub(super) struct SniffStats {
    pub(super) iterations: usize,
    pub(super) bytes_read: u64,
}

#[cfg(not(test))]
struct SniffStats;

fn sniff_open_file_with_cap(
    path: &Path,
    max_bytes: u64,
    incomplete_cap: u64,
) -> std::io::Result<(SniffedOpen, SniffStats)> {
    let (mut file, metadata) = open_regular(path)?;
    let metadata_len = metadata.len();
    if metadata_len > max_bytes {
        return Err(too_large_error(max_bytes));
    }
    let modified = metadata.modified().ok();
    let mut prefix = Vec::with_capacity(
        usize::try_from(metadata_len)
            .unwrap_or(SNIFF_CHUNK_BYTES)
            .min(SNIFF_CHUNK_BYTES),
    );
    // Double the read chunk on `Incomplete` so a hostile whitespace-padded
    // file is scanned in O(N) total work rather than O(N^2), and bound the
    // prefix read at `incomplete_cap` (for `max_bytes > MAX_V2_FILE_BYTES`)
    // so an `Incomplete` file never overshoots `MAX_V2_FILE_BYTES`.
    let read_limit = if max_bytes <= incomplete_cap {
        max_bytes.saturating_add(1)
    } else {
        incomplete_cap
    };
    let mut chunk = SNIFF_CHUNK_BYTES as u64;
    let mut iterations = 0usize;
    loop {
        iterations += 1;
        let remaining = read_limit.saturating_sub(prefix.len() as u64);
        let want = chunk.min(remaining);
        let read = (&mut file).take(want).read_to_end(&mut prefix)?;
        if prefix.len() as u64 > max_bytes {
            return Err(too_large_error(max_bytes));
        }
        let at_eof = (read as u64) < want;
        let known_len = if at_eof {
            prefix.len() as u64
        } else {
            metadata_len.max(prefix.len() as u64)
        };
        #[cfg(test)]
        let stats = SniffStats {
            iterations,
            bytes_read: prefix.len() as u64,
        };
        #[cfg(not(test))]
        let stats = {
            let _ = iterations;
            SniffStats
        };
        match sniff_detail(&prefix) {
            Sniffed::Legacy => {
                return Ok((
                    SniffedOpen::Legacy {
                        file,
                        prefix,
                        modified,
                    },
                    stats,
                ));
            }
            Sniffed::V2(_) => {
                return Ok((
                    SniffedOpen::V2 {
                        file,
                        prefix,
                        metadata_len,
                        modified,
                    },
                    stats,
                ));
            }
            Sniffed::InvalidVersion(found) => {
                return Ok((
                    SniffedOpen::InvalidVersion {
                        found,
                        #[cfg(test)]
                        len: known_len,
                    },
                    stats,
                ));
            }
            Sniffed::ByteOrderMark | Sniffed::NotStalx => {
                return Ok((SniffedOpen::Unknown { len: known_len }, stats));
            }
            Sniffed::Incomplete(_) if at_eof || prefix.len() as u64 >= incomplete_cap => {
                return Ok((SniffedOpen::Unknown { len: known_len }, stats));
            }
            Sniffed::Incomplete(_) => {
                chunk = chunk.saturating_mul(2);
            }
        }
    }
}

#[cfg(test)]
pub(super) fn sniff_with_cap_for_test(
    path: &Path,
    max_bytes: u64,
    incomplete_cap: u64,
) -> std::io::Result<(super::Format, u64, SniffStats)> {
    let (opened, stats) = sniff_open_file_with_cap(path, max_bytes, incomplete_cap)?;
    let (format, len) = match opened {
        SniffedOpen::V2 { metadata_len, .. } => (super::Format::V2, metadata_len),
        SniffedOpen::Legacy { prefix, .. } => (super::Format::Legacy, prefix.len() as u64),
        SniffedOpen::InvalidVersion { len, .. } | SniffedOpen::Unknown { len } => {
            (super::Format::Unknown, len)
        }
    };
    Ok((format, len, stats))
}

fn finish_read_v2(
    file: File,
    prefix: Vec<u8>,
    metadata_len: u64,
    max_bytes: u64,
) -> std::io::Result<Vec<u8>> {
    // The caller may allow larger legacy files. Check before reserving
    // the rest of the buffer and bound growth on the same handle.
    let cap = max_bytes.min(super::MAX_V2_FILE_BYTES);
    if metadata_len > cap {
        return Err(too_large_error(cap));
    }
    finish_read_capped(file, prefix, metadata_len, cap)
}

fn finish_read_capped(
    mut file: File,
    mut bytes: Vec<u8>,
    metadata_len: u64,
    max_bytes: u64,
) -> std::io::Result<Vec<u8>> {
    let extra = usize::try_from(metadata_len)
        .unwrap_or(0)
        .saturating_sub(bytes.len());
    bytes.reserve(extra);
    let remaining = max_bytes.saturating_sub(bytes.len() as u64);
    (&mut file).take(remaining).read_to_end(&mut bytes)?;
    // Probe for concurrent growth without expanding a full buffer past the cap.
    if bytes.len() as u64 == max_bytes && file.read(&mut [0])? != 0 {
        return Err(too_large_error(max_bytes));
    }
    Ok(bytes)
}

fn fingerprint_stream(
    file: File,
    prefix: &[u8],
    modified: Option<SystemTime>,
    max_bytes: u64,
) -> std::io::Result<Fingerprint> {
    let mut hasher = Sha256::new();
    hasher.update(prefix);
    let mut total = prefix.len() as u64;
    if total > max_bytes {
        return Err(too_large_error(max_bytes));
    }
    let remaining = max_bytes.saturating_add(1).saturating_sub(total);
    let mut reader = file.take(remaining);
    let mut buf = [0u8; STREAM_BUF_BYTES];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                total = total.saturating_add(n as u64);
                if total > max_bytes {
                    return Err(too_large_error(max_bytes));
                }
                hasher.update(&buf[..n]);
            }
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => {}
            Err(e) => return Err(e),
        }
    }
    Ok(Fingerprint {
        len: total,
        modified,
        sha256: hasher.finalize().into(),
    })
}

/// Read a file of at most `max_bytes` into memory without hashing it. A file
/// whose size exceeds `max_bytes` is refused before allocating or reading, and
/// the stream itself is capped at `max_bytes + 1` bytes so a file growing
/// mid-read is still refused.
pub fn read_capped(path: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    read_capped_with_modified(path, max_bytes).map(|(bytes, _)| bytes)
}

/// Like [`read_capped`], refusing a symbolic link at the final component.
pub fn read_capped_nofollow(path: &Path, max_bytes: u64) -> std::io::Result<Vec<u8>> {
    let (file, metadata) = crate::persistence::open_regular_nofollow(path)?;
    let metadata_len = metadata.len();
    if metadata_len > max_bytes {
        return Err(too_large_error(max_bytes));
    }
    finish_read_capped(file, Vec::new(), metadata_len, max_bytes)
}

fn read_capped_with_modified(
    path: &Path,
    max_bytes: u64,
) -> std::io::Result<(Vec<u8>, Option<SystemTime>)> {
    let (file, metadata) = open_regular(path)?;
    let metadata_len = metadata.len();
    if metadata_len > max_bytes {
        return Err(too_large_error(max_bytes));
    }
    let modified = metadata.modified().ok();
    let bytes = finish_read_capped(file, Vec::new(), metadata_len, max_bytes)?;
    Ok((bytes, modified))
}

/// What the destination must hold just before the rename.
#[derive(Debug, Clone, Copy)]
pub enum Guard<'a> {
    /// Replace whatever is there (an explicit overwrite).
    Overwrite,
    /// The bytes last read or written: anything else is an external change.
    Expect(&'a Fingerprint),
    /// Like [`Guard::Expect`], refusing a symbolic link at the final component.
    ExpectNofollow(&'a Fingerprint),
    /// A settled SQLite database must still be a regular file, with no
    /// sidecars recreated while staging the replacement.
    Settled(&'a Fingerprint),
    /// Nothing: a first save must not replace a file that appeared meanwhile.
    Absent,
}

/// Why a save did not happen. The destination is unchanged in every case.
#[derive(Debug)]
pub enum WriteError {
    Io {
        stage: Stage,
        path: PathBuf,
        error: std::io::Error,
    },
    /// The file on disk is not the one last read or written. `found_len` is
    /// its size now, `None` when it is gone.
    ExternallyModified {
        path: PathBuf,
        found_len: Option<u64>,
    },
    /// [`Guard::Absent`], but a file is there.
    Exists { path: PathBuf },
}

/// The step a save failed at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Stage {
    CreateTemp,
    WriteTemp,
    SyncTemp,
    Guard,
    Rename,
}

impl fmt::Display for WriteError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Io { stage, path, error } => write!(
                f,
                "could not save {} ({}): {error}",
                path.display(),
                match stage {
                    Stage::CreateTemp => "creating the temporary file",
                    Stage::WriteTemp => "writing the temporary file",
                    Stage::SyncTemp => "flushing the temporary file to disk",
                    Stage::Guard => "checking the file on disk",
                    Stage::Rename => "moving the new file into place",
                }
            ),
            Self::ExternallyModified { path, found_len } => match found_len {
                Some(_) => write!(
                    f,
                    "{} was changed by another program since it was opened",
                    path.display()
                ),
                None => write!(
                    f,
                    "{} was moved or deleted by another program since it was opened",
                    path.display()
                ),
            },
            Self::Exists { path } => write!(f, "{} already exists", path.display()),
        }
    }
}

impl std::error::Error for WriteError {}

/// `<dest>.tmp` (`cave.stalx` legacy recovery name).
pub fn temp_path(dest: &Path) -> PathBuf {
    let mut name = dest
        .file_name()
        .map(std::ffi::OsStr::to_os_string)
        .unwrap_or_default();
    name.push(".tmp");
    dest.with_file_name(name)
}

/// Length-bounded unique sibling temp path (`<prefix>.<pid>.<seq>.<rand>.tmp`
/// <= 255 bytes) so concurrent writers never clobber each other's in-flight
/// temp file, long UTF-8 filenames never overflow Linux/Windows `NAME_MAX = 255`
/// (H6), and shared directories resist predictable-name pre-creation DoS.
pub(super) fn unique_temp_path(dest: &Path, seq: u64) -> (PathBuf, String) {
    use std::collections::hash_map::RandomState;
    use std::hash::{BuildHasher as _, Hasher as _};

    // A fixed budget keeps the sweep prefix stable as PID and sequence grow.
    const MAX_PREFIX: usize = 255 - ".4294967295.18446744073709551615.ffffffff.tmp".len();
    let pid = std::process::id();
    let mut hasher = RandomState::new().build_hasher();
    hasher.write_u64(seq);
    hasher.write_u32(pid);
    let rand_tag = hasher.finish() as u32;
    let suffix = format!(".{pid}.{seq}.{rand_tag:08x}.tmp");
    let raw = dest.file_name().unwrap_or_default();
    let prefix = match raw.to_str() {
        Some(name) if name.len() <= MAX_PREFIX => name.to_owned(),
        _ => format!(".stalx-{:x}", Sha256::digest(raw.as_encoded_bytes())),
    };
    (dest.with_file_name(format!("{prefix}{suffix}")), prefix)
}

/// Remove superseded temp siblings for `dest` after `place()` succeeds:
/// - legacy `<dest>.tmp` (if not a directory);
/// - `<prefix>.<pid>.<seq>.<rand>.tmp` from our own PID (safe because
///   `PathWriteLock` serializes all in-process writers to `dest`), or on Linux
///   from a dead PID (checked via `/proc/<pid>`), or on Unix any sibling hard
///   link sharing `dest`'s exact `(dev, ino)` left behind after a crashed
///   `Guard::Absent` hard-link.
fn sweep_stale_temps(dest: &Path, legacy_temp: &Path, prefix: &str) {
    if std::fs::symlink_metadata(legacy_temp).is_ok_and(|m| !m.is_dir()) {
        let _ = std::fs::remove_file(legacy_temp);
    }
    let dir = match dest.parent() {
        Some(p) if !p.as_os_str().is_empty() => p,
        _ => Path::new("."),
    };
    #[cfg(unix)]
    let dest_id = {
        use std::os::unix::fs::MetadataExt as _;
        std::fs::symlink_metadata(dest)
            .ok()
            .map(|m| (m.dev(), m.ino()))
    };
    let my_pid = std::process::id();
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name_str = name.to_string_lossy();
        let Some(rest) = name_str
            .strip_prefix(prefix)
            .and_then(|s| s.strip_prefix('.'))
            .and_then(|s| s.strip_suffix(".tmp"))
        else {
            continue;
        };
        // A numeric prefix alone can belong to another program's backup.
        // Match exactly the decimal PID, decimal sequence and eight hex digits
        // emitted by unique_temp_path before considering any unlink.
        let mut parts = rest.split('.');
        let (Some(pid), Some(seq), Some(tag)) = (
            parts.next().and_then(|s| s.parse::<u32>().ok()),
            parts.next().and_then(|s| s.parse::<u64>().ok()),
            parts.next().and_then(|s| u32::from_str_radix(s, 16).ok()),
        ) else {
            continue;
        };
        if rest != format!("{pid}.{seq}.{tag:08x}") {
            continue;
        }
        let candidate = entry.path();
        let Ok(meta) = std::fs::symlink_metadata(&candidate) else {
            continue;
        };
        if meta.is_dir() {
            continue;
        }
        #[cfg(unix)]
        let same_inode = {
            use std::os::unix::fs::MetadataExt as _;
            dest_id.is_some_and(|(dev, ino)| meta.dev() == dev && meta.ino() == ino)
        };
        #[cfg(not(unix))]
        let same_inode = false;
        #[cfg(target_os = "linux")]
        let dead_pid = pid != my_pid
            && meta
                .modified()
                .ok()
                .and_then(|time| time.elapsed().ok())
                .is_some_and(|age| age >= std::time::Duration::from_hours(1))
            && matches!(Path::new(&format!("/proc/{pid}")).try_exists(), Ok(false));
        #[cfg(not(target_os = "linux"))]
        let dead_pid = false;
        if pid == my_pid || same_inode || dead_pid {
            let _ = std::fs::remove_file(&candidate);
        }
    }
}

/// Whether `path` still holds the content `expected` describes: opens `path`
/// once so a concurrent delete cannot misclassify as `WriteError::Io`, checks
/// size first (no read when it differs), then streams SHA-256 directly from
/// the open handle (zero full-file heap allocation, OPT-02 / H6).
pub fn check_unchanged(path: &Path, expected: &Fingerprint) -> Result<(), WriteError> {
    let guard_error = |error: std::io::Error| WriteError::Io {
        stage: Stage::Guard,
        path: path.to_path_buf(),
        error,
    };
    let (file, metadata) = match open_regular(path) {
        Ok(opened) => opened,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            return Err(WriteError::ExternallyModified {
                path: path.to_path_buf(),
                found_len: None,
            })
        }
        Err(error) => return Err(guard_error(error)),
    };
    let len = metadata.len();
    let changed = || WriteError::ExternallyModified {
        path: path.to_path_buf(),
        found_len: Some(len),
    };
    if len != expected.len {
        return Err(changed());
    }
    match Fingerprint::hash_open_file(file, expected.len) {
        Ok(found) if found.same_content(expected) => Ok(()),
        Ok(_) => Err(changed()),
        // Grew between the size check and the read.
        Err(e) if e.kind() == std::io::ErrorKind::InvalidData => Err(changed()),
        Err(error) => Err(guard_error(error)),
    }
}

/// Fast metadata pre-check before staging a potentially large temporary file:
/// catches a missing destination, an obvious size mismatch, or an already-taken
/// first-save path without writing and fsyncing the temp file first. The full
/// [`check_guard`] still runs right before rename to cover same-size edits and
/// changes landing while the temp was written.
fn precheck_guard_metadata(dest: &Path, guard: Guard<'_>) -> Result<(), WriteError> {
    match guard {
        Guard::Overwrite => Ok(()),
        Guard::Absent => {
            if std::fs::symlink_metadata(dest).is_ok() {
                Err(WriteError::Exists {
                    path: dest.to_path_buf(),
                })
            } else {
                Ok(())
            }
        }
        Guard::Settled(_) => check_settled_path(dest),
        Guard::ExpectNofollow(expected) => match std::fs::symlink_metadata(dest) {
            Ok(metadata) if metadata.is_file() && metadata.len() == expected.len => Ok(()),
            Ok(metadata) => Err(WriteError::ExternallyModified {
                path: dest.to_path_buf(),
                found_len: Some(metadata.len()),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(WriteError::ExternallyModified {
                    path: dest.to_path_buf(),
                    found_len: None,
                })
            }
            Err(error) => Err(WriteError::Io {
                stage: Stage::Guard,
                path: dest.to_path_buf(),
                error,
            }),
        },
        Guard::Expect(expected) => match std::fs::metadata(dest) {
            Ok(metadata) if metadata.len() == expected.len => Ok(()),
            Ok(metadata) => Err(WriteError::ExternallyModified {
                path: dest.to_path_buf(),
                found_len: Some(metadata.len()),
            }),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                Err(WriteError::ExternallyModified {
                    path: dest.to_path_buf(),
                    found_len: None,
                })
            }
            Err(error) => Err(WriteError::Io {
                stage: Stage::Guard,
                path: dest.to_path_buf(),
                error,
            }),
        },
    }
}

/// A symbolic link at the destination is replaced by the new file, not
/// written through (as the SQLite project save and the exporters do).
/// Write `bytes` to `dest` durably and atomically: afterwards `dest` holds
/// either its old content or `bytes`, never a mix. Returns the new
/// fingerprint for the next save's guard.
pub fn write_atomic(
    dest: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_atomic_slices(dest, &[bytes], guard)
}

/// [`write_atomic`] that leaves every `.tmp` beside `dest` where it is. A save
/// supersedes what an interrupted one left; a repair does not: that file may
/// hold newer survey data than the damaged project, and Recovery offers it.
pub fn write_atomic_keeping_temps(
    dest: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_slices(
        dest,
        &[bytes],
        guard,
        WriteMode {
            keep_temps: true,
            private: false,
        },
    )
}

/// [`write_atomic_keeping_temps`] keeping the written file private (`0o600` on Unix).
pub fn write_atomic_keeping_temps_private(
    dest: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_slices(
        dest,
        &[bytes],
        guard,
        WriteMode {
            keep_temps: true,
            private: true,
        },
    )
}

/// Internal cache files stay private even if replacing an older public file.
pub fn write_atomic_private(
    dest: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_slices(
        dest,
        &[bytes],
        guard,
        WriteMode {
            keep_temps: false,
            private: true,
        },
    )
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct WriteMode {
    keep_temps: bool,
    private: bool,
}

/// Leaf per-path lock serializing concurrent in-process `write_atomic` calls
/// targeting the same destination without restricting concurrent writes to
/// different destinations.
struct PathWriteLock {
    key: PathBuf,
    lock: Arc<Mutex<()>>,
}

static PATH_WRITE_LOCKS: OnceLock<Mutex<HashMap<PathBuf, Arc<Mutex<()>>>>> = OnceLock::new();

fn lock_key_for(dest: &Path) -> PathBuf {
    let key = match (dest.parent(), dest.file_name()) {
        (Some(parent), Some(name)) => {
            let dir = if parent.as_os_str().is_empty() {
                Path::new(".")
            } else {
                parent
            };
            dir.canonicalize()
                .unwrap_or_else(|_| dir.to_path_buf())
                .join(name)
        }
        _ => dest.to_path_buf(),
    };
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    let key = PathBuf::from(key.to_string_lossy().to_lowercase());
    key
}

#[cfg(any(not(unix), test))]
pub(super) fn windows_commit_lock_dir(
    local_app_data: Option<std::ffi::OsString>,
) -> std::io::Result<PathBuf> {
    let root = local_app_data
        .filter(|root| !root.is_empty())
        .ok_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::Unsupported,
                "LOCALAPPDATA is unset; cannot open per-user commit lock",
            )
        })?;
    Ok(PathBuf::from(root).join("Stalagmight"))
}

/// Lock a stable object across the guard check and rename. Locking the
/// destination inode would strand waiters on the replaced file.
fn lock_for_commit(dest: &Path) -> std::io::Result<File> {
    #[cfg(unix)]
    let file = File::open(
        dest.parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or(Path::new(".")),
    )?;
    #[cfg(not(unix))]
    let file = {
        // Windows cannot lock directories or rename over a locked file.
        let _ = dest;
        let dir = windows_commit_lock_dir(std::env::var_os("LOCALAPPDATA"))?;
        std::fs::create_dir_all(&dir)?;
        OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(dir.join("commit.lock"))?
    };
    file.lock()?;
    Ok(file)
}

fn acquire_path_write_lock(dest: &Path) -> PathWriteLock {
    let key = lock_key_for(dest);
    let table = PATH_WRITE_LOCKS.get_or_init(|| Mutex::new(HashMap::new()));
    let lock = {
        let mut map = table
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        Arc::clone(
            map.entry(key.clone())
                .or_insert_with(|| Arc::new(Mutex::new(()))),
        )
    };
    PathWriteLock { key, lock }
}

impl Drop for PathWriteLock {
    fn drop(&mut self) {
        if let Some(table) = PATH_WRITE_LOCKS.get() {
            let mut map = table
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if map
                .get(&self.key)
                .is_some_and(|a| Arc::strong_count(a) <= 2)
            {
                map.remove(&self.key);
            }
        }
    }
}

/// [`write_atomic`] over a sequence of byte slices, written and hashed in one
/// pass without concatenating them into a single heap buffer.
pub fn write_atomic_slices(
    dest: &Path,
    parts: &[&[u8]],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_slices(
        dest,
        parts,
        guard,
        WriteMode {
            keep_temps: false,
            private: false,
        },
    )
}

/// [`write_atomic_slices`] keeping the written file private (`0o600` on Unix).
pub fn write_atomic_slices_private(
    dest: &Path,
    parts: &[&[u8]],
    guard: Guard<'_>,
) -> Result<Fingerprint, WriteError> {
    write_slices(
        dest,
        parts,
        guard,
        WriteMode {
            keep_temps: false,
            private: true,
        },
    )
}

#[cfg(unix)]
type CommitLockKey = PathBuf;
#[cfg(not(unix))]
type CommitLockKey = ();

#[cfg(unix)]
fn commit_lock_key(dest: &Path) -> CommitLockKey {
    let dir = dest
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .unwrap_or(Path::new("."));
    dir.canonicalize().unwrap_or_else(|_| dir.to_path_buf())
}

#[cfg(not(unix))]
fn commit_lock_key(_dest: &Path) -> CommitLockKey {}

thread_local! {
    static HELD_COMMIT_LOCKS: std::cell::RefCell<Vec<CommitLockKey>> =
        const { std::cell::RefCell::new(Vec::new()) };
}

struct CommitLockGuard {
    _file: Option<File>,
    key: Option<CommitLockKey>,
}

impl Drop for CommitLockGuard {
    fn drop(&mut self) {
        if let Some(key) = self.key.take() {
            HELD_COMMIT_LOCKS.with(|held| {
                let mut held = held.borrow_mut();
                if let Some(pos) = held.iter().rposition(|k| k == &key) {
                    held.remove(pos);
                }
            });
        }
    }
}

pub(super) fn is_unsupported_lock_error(error: &std::io::Error) -> bool {
    if matches!(
        error.kind(),
        std::io::ErrorKind::Unsupported | std::io::ErrorKind::PermissionDenied
    ) {
        return true;
    }
    #[cfg(unix)]
    {
        error.raw_os_error().is_some_and(|code| {
            code == libc::ENOTSUP
                || code == libc::EOPNOTSUPP
                || code == libc::ENOLCK
                || code == libc::ENOSYS
                || code == libc::EINVAL
        })
    }
    #[cfg(not(unix))]
    {
        false
    }
}

fn acquire_commit_lock(dest: &Path) -> Result<CommitLockGuard, WriteError> {
    let key = commit_lock_key(dest);
    let already_held = HELD_COMMIT_LOCKS.with(|held| held.borrow().iter().any(|k| k == &key));
    if already_held {
        return Ok(CommitLockGuard {
            _file: None,
            key: None,
        });
    }
    match lock_for_commit(dest) {
        Ok(lock) => {
            HELD_COMMIT_LOCKS.with(|held| held.borrow_mut().push(key.clone()));
            Ok(CommitLockGuard {
                _file: Some(lock),
                key: Some(key),
            })
        }
        Err(error) if is_unsupported_lock_error(&error) => {
            tracing::warn!(
                %error,
                "Cannot lock the save directory. Only writes in this process are serialized"
            );
            Ok(CommitLockGuard {
                _file: None,
                key: None,
            })
        }
        Err(error) => Err(WriteError::Io {
            stage: Stage::Guard,
            path: dest.to_path_buf(),
            error,
        }),
    }
}

fn create_unique_temp(dest: &Path, mode: WriteMode) -> Result<(PathBuf, String, File), WriteError> {
    static NEXT_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let mut attempt = 0u32;
    loop {
        let seq = NEXT_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        let (candidate, prefix) = unique_temp_path(dest, seq);
        let mut opts = OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt as _;
            if mode.private
                || dest
                    .extension()
                    .is_none_or(|ext| !ext.eq_ignore_ascii_case("stalx"))
                || std::fs::symlink_metadata(dest).is_ok()
            {
                opts.mode(0o600);
            }
        }
        match opts.open(&candidate) {
            Ok(file) => return Ok((candidate, prefix, file)),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists && attempt < 8 => {
                attempt += 1;
            }
            Err(error) => {
                return Err(WriteError::Io {
                    stage: Stage::CreateTemp,
                    path: candidate,
                    error,
                })
            }
        }
    }
}

/// Stage and sync `bytes` beside `dest` and check `guard`, then hold the
/// directory commit lock across `before_commit` and `place` so paired sibling
/// writes cannot interleave across processes.
pub fn write_atomic_staged<T, E>(
    dest: &Path,
    bytes: &[u8],
    guard: Guard<'_>,
    private: bool,
    before_commit: impl FnOnce() -> Result<T, E>,
    on_commit_error: impl FnOnce(T, WriteError) -> E,
) -> Result<Fingerprint, E>
where
    E: From<WriteError>,
{
    let mode = WriteMode {
        keep_temps: false,
        private,
    };
    let guard = match (mode.private, guard) {
        (true, Guard::Expect(expected)) => Guard::ExpectNofollow(expected),
        (_, other) => other,
    };
    precheck_guard_metadata(dest, guard)?;
    if std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_dir()) {
        return Err(WriteError::Io {
            stage: Stage::Rename,
            path: dest.to_path_buf(),
            error: std::io::Error::new(
                std::io::ErrorKind::IsADirectory,
                "destination is a directory",
            ),
        }
        .into());
    }
    let legacy_temp = temp_path(dest);
    if std::fs::symlink_metadata(&legacy_temp).is_ok_and(|m| m.is_dir()) {
        return Err(WriteError::Io {
            stage: Stage::CreateTemp,
            path: legacy_temp,
            error: std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "temporary path is blocked by a directory",
            ),
        }
        .into());
    }
    failpoint(Stage::CreateTemp).map_err(|error| WriteError::Io {
        stage: Stage::CreateTemp,
        path: legacy_temp.clone(),
        error,
    })?;
    // Hold the commit lock before the per-path lock and across `before_commit`
    // + `place` so paired `(plnx, stalx)` writes serialize across processes and
    // re-entrant sibling writes on this thread never invert locks.
    let _commit_lock = acquire_commit_lock(dest)?;
    let path_lock = acquire_path_write_lock(dest);
    let _path_guard = path_lock
        .lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (temp, prefix, file) = create_unique_temp(dest, mode)?;
    #[cfg(unix)]
    if !mode.private {
        inherit_mode(&file, dest);
    }
    let staged = fill_slices(file, &[bytes], &temp).and_then(|(len, sha256)| {
        check_guard(dest, guard)?;
        Ok((len, sha256))
    });
    let (len, sha256) = match staged {
        Ok(digest) => digest,
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            return Err(error.into());
        }
    };
    let prepared = match before_commit() {
        Ok(prepared) => prepared,
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
    };
    let placed = check_guard(dest, guard).and_then(|()| {
        #[cfg(test)]
        after_guard(dest);
        failpoint(Stage::Rename).map_err(|error| WriteError::Io {
            stage: Stage::Rename,
            path: dest.to_path_buf(),
            error,
        })?;
        place(&temp, dest, guard)?;
        sweep_stale_temps(dest, &legacy_temp, &prefix);
        Ok(())
    });
    if let Err(error) = placed {
        let _ = std::fs::remove_file(&temp);
        return Err(on_commit_error(prepared, error));
    }
    sync_parent(dest);
    let modified = std::fs::symlink_metadata(dest)
        .and_then(|m| m.modified())
        .ok();
    Ok(Fingerprint {
        len,
        modified,
        sha256,
    })
}

fn write_slices(
    dest: &Path,
    parts: &[&[u8]],
    guard: Guard<'_>,
    mode: WriteMode,
) -> Result<Fingerprint, WriteError> {
    let guard = match (mode.private, guard) {
        (true, Guard::Expect(expected)) => Guard::ExpectNofollow(expected),
        (_, other) => other,
    };
    precheck_guard_metadata(dest, guard)?;
    let legacy_temp = temp_path(dest);
    let io = |stage: Stage, path: &Path| {
        let path = path.to_path_buf();
        move |error: std::io::Error| WriteError::Io { stage, path, error }
    };
    // Respect an obstacle directory planted at `<dest>.tmp` (recovery / crash
    // tests) without unlinking any preexisting file there.
    if std::fs::symlink_metadata(&legacy_temp).is_ok_and(|m| m.is_dir()) {
        return Err(WriteError::Io {
            stage: Stage::CreateTemp,
            path: legacy_temp,
            error: std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                "temporary path is blocked by a directory",
            ),
        });
    }
    failpoint(Stage::CreateTemp).map_err(io(Stage::CreateTemp, &legacy_temp))?;
    // A shared directory may contain a writer with our PID on another host.
    // Acquire the directory commit lock before the per-path lock.
    let _commit_lock = acquire_commit_lock(dest)?;
    let path_lock = acquire_path_write_lock(dest);
    let _path_guard = path_lock
        .lock
        .lock()
        .unwrap_or_else(std::sync::PoisonError::into_inner);
    let (temp, prefix, file) = create_unique_temp(dest, mode)?;
    #[cfg(unix)]
    if !mode.private {
        inherit_mode(&file, dest);
    }
    let staged = fill_slices(file, parts, &temp).and_then(|(len, sha256)| {
        check_guard(dest, guard)?;
        Ok((len, sha256))
    });
    let (len, sha256) = match staged {
        Ok(digest) => digest,
        Err(error) => {
            let _ = std::fs::remove_file(&temp);
            return Err(error);
        }
    };
    #[cfg(test)]
    after_guard(dest);
    let placed = failpoint(Stage::Rename)
        .map_err(|error| WriteError::Io {
            stage: Stage::Rename,
            path: dest.to_path_buf(),
            error,
        })
        .and_then(|()| place(&temp, dest, guard));
    if let Err(error) = placed {
        let _ = std::fs::remove_file(&temp);
        return Err(error);
    }
    // Now that `dest` holds the new save, sweep any leftover legacy `<dest>.tmp`
    // and any stale same-PID, dead-PID, or same-inode temp siblings.
    if !mode.keep_temps {
        sweep_stale_temps(dest, &legacy_temp, &prefix);
    }
    sync_parent(dest);
    let modified = std::fs::symlink_metadata(dest)
        .and_then(|m| m.modified())
        .ok();
    Ok(Fingerprint {
        len,
        modified,
        sha256,
    })
}

/// Move the staged `temp` onto `dest` (module docs): a rename, except for a
/// first save on Unix, whose hard link refuses a name another program took
/// after the guard's check ([`WriteError::Exists`]).
fn place(temp: &Path, dest: &Path, guard: Guard<'_>) -> Result<(), WriteError> {
    #[cfg(unix)]
    if matches!(guard, Guard::Absent) {
        match std::fs::hard_link(temp, dest) {
            Ok(()) => {
                // The new file is in place under both names; the temp's goes.
                // A failure (or a crash before it) leaves `.tmp` as a second
                // NAME of the saved file: the next save's stale-temp removal
                // unlinks only that name, and the backup list never offers
                // it (it is the project's own file).
                if let Err(error) = std::fs::remove_file(temp) {
                    tracing::warn!(error = %error, "Saved the project, but could not remove its temporary name");
                }
                return Ok(());
            }
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                return Err(WriteError::Exists {
                    path: dest.to_path_buf(),
                });
            }
            // No hard links on this volume: the checked rename below.
            Err(error) => tracing::debug!(
                error = %error,
                "Could not link the first save into place; renaming it after the check"
            ),
        }
        check_guard(dest, guard)?;
    }
    if matches!(guard, Guard::Settled(_)) {
        check_settled_path(dest)?;
    }
    rename_checked(temp, dest, || check_guard(dest, guard))
}

/// Rename a staged file, repeating the caller's guard before each retry on
/// transient Windows sharing locks.
pub fn rename_checked(
    temp: &Path,
    dest: &Path,
    recheck: impl Fn() -> Result<(), WriteError>,
) -> Result<(), WriteError> {
    let mut attempt = 0;
    loop {
        if attempt > 0 {
            recheck()?;
        }
        match std::fs::rename(temp, dest) {
            Ok(()) => return Ok(()),
            Err(error)
                if cfg!(windows)
                    && attempt < 4
                    && (error.kind() == std::io::ErrorKind::PermissionDenied
                        || matches!(error.raw_os_error(), Some(5 | 32))) =>
            {
                attempt += 1;
                std::thread::sleep(std::time::Duration::from_millis(10 * attempt));
            }
            Err(error) => {
                return Err(WriteError::Io {
                    stage: Stage::Rename,
                    path: dest.to_path_buf(),
                    error,
                })
            }
        }
    }
}

fn fill_slices(file: File, parts: &[&[u8]], temp: &Path) -> Result<(u64, [u8; 32]), WriteError> {
    let write_err = |error: std::io::Error| WriteError::Io {
        stage: Stage::WriteTemp,
        path: temp.to_path_buf(),
        error,
    };
    failpoint(Stage::WriteTemp).map_err(write_err)?;
    let mut writer = BufWriter::with_capacity(STREAM_BUF_BYTES, file);
    let mut hasher = Sha256::new();
    let mut len: u64 = 0;
    for part in parts {
        if part.is_empty() {
            continue;
        }
        writer.write_all(part).map_err(write_err)?;
        hasher.update(part);
        len = len.saturating_add(part.len() as u64);
    }
    writer.flush().map_err(write_err)?;
    let file = writer.into_inner().map_err(|e| write_err(e.into_error()))?;
    failpoint(Stage::SyncTemp)
        .and_then(|()| file.sync_all())
        .map_err(|error| WriteError::Io {
            stage: Stage::SyncTemp,
            path: temp.to_path_buf(),
            error,
        })?;
    // `file` is closed here, before the rename (Windows).
    Ok((len, hasher.finalize().into()))
}

fn external_change(dest: &Path) -> WriteError {
    WriteError::ExternallyModified {
        path: dest.to_path_buf(),
        found_len: std::fs::symlink_metadata(dest).ok().map(|m| m.len()),
    }
}

fn check_settled_path(dest: &Path) -> Result<(), WriteError> {
    if super::super::legacy_settle::sidecars_absent(dest)
        && std::fs::symlink_metadata(dest).is_ok_and(|m| m.is_file())
    {
        Ok(())
    } else {
        Err(external_change(dest))
    }
}

/// Check the destination before preparing related files. The atomic writer
/// repeats the check immediately before publishing the save.
pub fn check_guard(dest: &Path, guard: Guard<'_>) -> Result<(), WriteError> {
    failpoint(Stage::Guard).map_err(|error| WriteError::Io {
        stage: Stage::Guard,
        path: dest.to_path_buf(),
        error,
    })?;
    match guard {
        Guard::Overwrite => Ok(()),
        Guard::Expect(expected) => check_unchanged(dest, expected),
        Guard::ExpectNofollow(expected) => {
            if !Fingerprint::matches_path_nofollow(dest, expected).unwrap_or(false) {
                return Err(external_change(dest));
            }
            Ok(())
        }
        Guard::Settled(expected) => {
            if !Fingerprint::matches_path_nofollow(dest, expected).unwrap_or(false) {
                return Err(external_change(dest));
            }
            check_settled_path(dest)
        }
        Guard::Absent => {
            if std::fs::symlink_metadata(dest).is_ok() {
                Err(WriteError::Exists {
                    path: dest.to_path_buf(),
                })
            } else {
                Ok(())
            }
        }
    }
}

/// Make the rename durable: fsync the directory that holds `dest`. Unix only
/// (a directory cannot be opened for syncing on Windows, where the rename is
/// journaled by NTFS). A failure is logged, not returned: the new file is
/// already in place. A folder that never syncs (some network or removable
/// volumes) warns once per run and is a debug line after that (release/0.6.0's
/// one-sync save, #823), so every save does not repeat it.
pub(in crate::persistence) fn sync_parent(dest: &Path) {
    #[cfg(unix)]
    {
        static WARNED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
        let parent = match dest.parent() {
            Some(p) if !p.as_os_str().is_empty() => p,
            _ => Path::new("."),
        };
        if let Err(error) = File::open(parent).and_then(|dir| dir.sync_all()) {
            if WARNED.swap(true, std::sync::atomic::Ordering::Relaxed) {
                tracing::debug!(
                    %error,
                    path = %parent.display(),
                    "Saved the project, but could not flush its folder to disk"
                );
            } else {
                tracing::warn!(
                    %error,
                    path = %parent.display(),
                    "Saved the project, but could not flush its folder to disk"
                );
            }
        }
    }
    #[cfg(not(unix))]
    let _ = dest;
}

/// Give the temp the permissions of the file it replaces (a fresh file is
/// `0o666 & !umask`; a user's `chmod 600` must survive a save).
#[cfg(unix)]
fn inherit_mode(temp: &File, dest: &Path) {
    use std::os::unix::fs::PermissionsExt as _;
    // Use `symlink_metadata` so we never follow a symlink planted at `dest` (H6).
    let Ok(metadata) = std::fs::symlink_metadata(dest) else {
        return;
    };
    if !metadata.file_type().is_file() {
        return;
    }
    let mode = metadata.permissions().mode() & 0o777;
    if let Err(error) = temp.set_permissions(std::fs::Permissions::from_mode(mode)) {
        tracing::warn!(error = %error, "Could not carry the project file's permissions onto its replacement");
    }
}

#[cfg(test)]
thread_local! {
    /// The stage the next save on this thread fails at (tests only).
    pub(super) static FAIL_AT: std::cell::Cell<Option<Stage>> = const { std::cell::Cell::new(None) };
    /// Run by the next save on this thread right after the guard passed and
    /// before the file is moved into place (tests only): another program's
    /// write landing in that window.
    pub(super) static AFTER_GUARD: std::cell::RefCell<Option<AfterGuard>> = const { std::cell::RefCell::new(None) };
}

/// See [`AFTER_GUARD`].
#[cfg(test)]
pub(super) type AfterGuard = Box<dyn FnOnce(&Path)>;

#[cfg(test)]
fn after_guard(dest: &Path) {
    if let Some(hook) = AFTER_GUARD.with(|h| h.borrow_mut().take()) {
        hook(dest);
    }
}

/// An injected I/O failure at `stage` (tests only; always `Ok` otherwise).
#[cfg_attr(
    not(test),
    expect(
        clippy::unnecessary_wraps,
        reason = "the test build injects failures through the same signature"
    )
)]
fn failpoint(stage: Stage) -> std::io::Result<()> {
    #[cfg(test)]
    if FAIL_AT.with(std::cell::Cell::get) == Some(stage) {
        return Err(std::io::Error::other(format!(
            "injected failure at {stage:?}"
        )));
    }
    let _ = stage;
    Ok(())
}
