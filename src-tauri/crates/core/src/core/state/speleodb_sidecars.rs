//! SQLite's sidecar files beside a cached `.stalx`, and the rule every cache
//! install follows for them.
//!
//! Every cache file this build writes is a version 2 (JSON) file, which has no
//! sidecars. They exist only beside a LEGACY copy an older build left in the
//! cache, until an install replaces it or its first save upgrades it. This
//! build never reads a journal into a JSON file, but an older build opening the
//! file would: so the rule below still runs on every install, and a hot
//! journal still makes a legacy copy's state unknown (the copy's committed
//! state is in it).
//!
//! A SQLite database is not one file. Beside `project.stalx` the library keeps a
//! rollback journal (`project.stalx-journal`) for the length of every write
//! transaction, and in WAL mode (which no `.stalx` this app writes uses, but a
//! downloaded file may) a write-ahead log and its index (`-wal`, `-shm`). SQLite
//! finds them BY NAME and never checks that they belong to the file beside them.
//! So a sidecar left by a kill or a power loss mid-save outlives the database it
//! was written for: rename a fresh download over `project.stalx` and the next
//! read-write open rolls the old file's pages into the new one. The result is a
//! corrupt cache ("Page 35: never used") or, worse, a silently mixed file that
//! is linked and pushable.
//!
//! Hence the rule, applied at every write into the cache (the session-bound
//! install and the prepared reload, both through
//! `speleodb_reload::install_cache_bytes`): move every sidecar out of SQLite's
//! sight and make that durable BEFORE the new file appears under the name;
//! delete them once it has; put them back if it never does
//! ([`SetAsideSidecars`]). This build holds no connection to a cache file.
//!
//! What a sidecar may HOLD decides who may throw it away:
//!
//! - A HOT rollback journal holds the before-images of the pages an unfinished
//!   transaction had already overwritten, which makes it part of the copy's last
//!   COMMITTED state: without it the file is torn, with it a read-write open
//!   recovers exactly what was committed, un-pushed edits included. So a hot
//!   journal makes the local state UNKNOWN ([`has_hot_journal`], read by
//!   `speleodb_local_state`), the `Protect` guard refuses over it, and only a
//!   confirmed `Discard` (the user chose the server copy over this one) reaches
//!   an install that removes it.
//! - Everything else goes on every install: a journal that was never armed
//!   (empty, or a zero header), a WAL index, and a WAL. A WAL can hold committed
//!   frames too, but SQLite reads a WAL beside any non-empty database, so the
//!   guard's own read-only open of the copy either reads through it or fails
//!   closed: the guard has already decided on what it holds by the time an
//!   install moves it. And it must move: SQLite would apply its frames to the
//!   NEW file just as readily, whatever journal mode that file says it uses.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use crate::speleodb::SpeleoDbError;

/// The first eight bytes of an armed rollback journal (`aJournalMagic` in
/// SQLite's `pager.c`). SQLite writes the header with this magic only once the
/// transaction is about to modify the database file itself; until then the
/// journal holds nothing a rollback would need.
const JOURNAL_MAGIC: [u8; 8] = [0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7];

/// Every sidecar SQLite looks for beside a database, by suffix.
const SIDECARS: [&str; 3] = ["-journal", "-wal", "-shm"];

/// Appended to a sidecar for the length of one install: a name SQLite never
/// opens, so the new file cannot pick the old file's sidecar up.
const SET_ASIDE: &str = ".set-aside";
pub(super) const MAX_PARKED_INDEX: usize = 32;

/// `db`'s own file name with `suffix` appended, beside it.
pub(super) fn sidecar_path(db: &Path, suffix: &str) -> PathBuf {
    let mut name = db.file_name().unwrap_or_default().to_os_string();
    name.push(suffix);
    db.with_file_name(name)
}

/// Temporary parked path for a sidecar during [`SetAsideSidecars::take`]:
/// `<db><suffix>.set-aside` when it fits within 255 bytes; otherwise includes
/// a 12-hex hash of the full filename bytes and truncates the leading name on
/// a UTF-8 boundary so distinct long names never collide.
fn parked_sidecar_path(db: &Path, suffix: &str) -> PathBuf {
    numbered_path(db, suffix, 0)
}

fn numbered_path(db: &Path, suffix: &str, index: usize) -> PathBuf {
    let full_suffix = if index == 0 {
        format!("{suffix}{SET_ASIDE}")
    } else {
        format!("{suffix}{SET_ASIDE}.{index}")
    };
    let raw_os = db.file_name();
    let raw = raw_os.map_or_else(String::new, |n| n.to_string_lossy().into_owned());
    let max_bytes = super::project_io::MAX_FILENAME_BYTES;
    if raw.len() + full_suffix.len() <= max_bytes {
        return db.with_file_name(format!("{raw}{full_suffix}"));
    }
    let key = super::project_io::fnv1a_48_hex(
        raw_os.map_or(b"project", std::ffi::OsStr::as_encoded_bytes),
    );
    let tail = format!(".{key}{full_suffix}");
    let budget = max_bytes.saturating_sub(tail.len());
    let base = super::project_io::truncate_utf8_bytes(&raw, budget);
    db.with_file_name(format!("{base}{tail}"))
}

/// Whether the rollback journal beside `db` is armed, i.e. may hold committed
/// pages that a read-write open would roll back into `db`.
///
/// Mirrors SQLite's own test rather than relying on a read-only open to trip
/// over it (`SQLITE_READONLY_ROLLBACK`), so the guard's answer does not depend
/// on which connection flags a reader happens to use. Fails closed: a journal
/// that is there but cannot be read counts as armed.
pub(super) fn has_hot_journal(db: &Path) -> bool {
    let journal_path = sidecar_path(db, "-journal");
    let mut header = [0u8; JOURNAL_MAGIC.len()];
    match crate::persistence::open_regular_nofollow(&journal_path) {
        Ok((mut journal, _)) => match journal.read_exact(&mut header) {
            Ok(()) => header == JOURNAL_MAGIC,
            // Shorter than a header: nothing was ever armed in it.
            Err(e) if e.kind() == std::io::ErrorKind::UnexpectedEof => false,
            Err(_) => true,
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => false,
        Err(e)
            if e.kind() == std::io::ErrorKind::InvalidFilename
                && super::project_io::filename_exceeds_component_limit(&journal_path) =>
        {
            false
        }
        Err(_) => true,
    }
}

/// The sidecars of one cache file, moved out of SQLite's sight for the length of
/// one install. Exactly one of [`Self::discard`] (the new file is in place) or
/// [`Self::restore`] (the original file is still in place) must follow.
///
/// No `Drop` either way, deliberately: restoring by default would put an old
/// journal back beside a NEW file the moment a caller forgot to discard, which
/// is the very corruption this exists to prevent, and discarding by default
/// would throw away the only recovery data a failed install leaves.
#[must_use = "discard after a successful install, restore after a failed one"]
pub(super) struct SetAsideSidecars {
    /// (name SQLite reads, name it is parked under), in the order they moved.
    moved: Vec<(PathBuf, PathBuf)>,
}

impl SetAsideSidecars {
    /// Move every sidecar of `db` aside and make the move durable.
    ///
    /// No connection may be open on `db`: a live connection's journal is
    /// mid-transaction state, not debris. This build never opens one on a cache
    /// file (it keeps no database handle; a legacy copy is read through a private
    /// temp copy), so a sidecar here is always a leftover of an older build.
    /// Project restore (`project_restore`) uses the same rule beside a file it
    /// replaces.
    ///
    /// A sidecar that cannot be moved fails the install before anything is
    /// replaced (and puts back what had already moved): installing next to it is
    /// exactly the replay this prevents.
    pub(super) fn take(db: &Path) -> Result<Self, SpeleoDbError> {
        Self::take_checked(db).map_err(|e| {
            SpeleoDbError::Io(format!(
                "could not move SQLite sidecars aside before replacing {}: {e}",
                db.display()
            ))
        })
    }

    pub(super) fn take_checked(db: &Path) -> std::io::Result<Self> {
        let mut parked = Self { moved: Vec::new() };
        if let Err(error) = parked.park(db) {
            parked.restore();
            return Err(error);
        }
        Ok(parked)
    }

    fn park(&mut self, db: &Path) -> std::io::Result<()> {
        for suffix in SIDECARS {
            let original = sidecar_path(db, suffix);
            match std::fs::symlink_metadata(&original) {
                Ok(m) if m.is_file() => {}
                Ok(_) => {
                    return Err(std::io::Error::other(format!(
                        "{} is not a regular file",
                        original.display()
                    )))
                }
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                Err(e)
                    if e.kind() == std::io::ErrorKind::InvalidFilename
                        && super::project_io::filename_exceeds_component_limit(&original) =>
                {
                    continue
                }
                Err(e) => return Err(e),
            }
            let mut parked = parked_sidecar_path(db, suffix);
            for index in 0..=MAX_PARKED_INDEX {
                match move_to_free_name(&original, &parked) {
                    Ok(()) => break,
                    Err(e)
                        if e.kind() == std::io::ErrorKind::AlreadyExists
                            && index < MAX_PARKED_INDEX =>
                    {
                        parked = numbered_path(db, suffix, index + 1);
                    }
                    Err(e) => return Err(e),
                }
            }
            self.moved.push((original, parked));
        }
        if !self.is_empty() {
            sync_directory(db)?;
        }
        Ok(())
    }

    pub(super) fn is_empty(&self) -> bool {
        self.moved.is_empty()
    }

    /// Where the sidecar with `suffix` is parked. When it was not there to move,
    /// where one would be if it appeared since.
    pub(super) fn parked(&self, db: &Path, suffix: &str) -> PathBuf {
        let original = sidecar_path(db, suffix);
        self.moved
            .iter()
            .find(|(from, _)| *from == original)
            .map_or(original, |(_, parked)| parked.clone())
    }

    /// The original file is still at its name (the install failed before or
    /// while replacing it, or put it back): return its sidecars to it, so a
    /// later open recovers exactly what it would have before.
    pub(super) fn restore(self) {
        for (original, parked) in self.moved.iter().rev() {
            if let Err(error) = move_to_free_name(parked, original) {
                tracing::error!(
                    %error,
                    path = %original.display(),
                    parked = %parked.display(),
                    "speleodb: could not put a set-aside SQLite sidecar back after a failed install"
                );
            }
        }
        if let Some((original, _)) = self.moved.first() {
            // Any sidecar names a file in the cache directory, which is what syncs.
            super::speleodb_cache_install::sync_cache_directory(original);
        }
    }

    /// The new file holds the name: the old file's sidecars describe nothing that
    /// exists any more. Best-effort - a leftover under the set-aside name is inert.
    pub(super) fn discard(self) {
        for (_, parked) in &self.moved {
            #[cfg(not(unix))]
            clear_readonly_file(parked);
            if let Err(error) = std::fs::remove_file(parked) {
                tracing::warn!(
                    %error,
                    path = %parked.display(),
                    "speleodb: could not delete a set-aside SQLite sidecar; it is inert"
                );
            }
        }
        if let Some((original, _)) = self.moved.first() {
            super::speleodb_cache_install::sync_cache_directory(original);
        }
    }
}

fn move_to_free_name(from: &Path, to: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    match std::fs::hard_link(from, to) {
        Ok(()) => {
            if let Err(error) = std::fs::remove_file(from) {
                let _ = std::fs::remove_file(to);
                return Err(error);
            }
            return Ok(());
        }
        Err(e)
            if matches!(
                e.kind(),
                std::io::ErrorKind::AlreadyExists | std::io::ErrorKind::NotFound
            ) =>
        {
            return Err(e);
        }
        // Volumes without hard links (FAT, exFAT, SMB, macOS ENOTSUP): fall back
        // to the absent-guarded rename below.
        Err(_) => {}
    }
    match std::fs::symlink_metadata(to) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            use crate::persistence::stalx_v2::{check_guard, rename_checked, Guard, WriteError};

            rename_checked(from, to, || check_guard(to, Guard::Absent)).map_err(|e| match e {
                WriteError::Io { error, .. } => error,
                other => std::io::Error::other(other),
            })
        }
        Err(e) => Err(e),
        Ok(_) => {
            tracing::warn!(path = ?to, "Keeping an existing SQLite sidecar after an interrupted replacement");
            Err(std::io::Error::new(
                std::io::ErrorKind::AlreadyExists,
                format!("{} already exists", to.display()),
            ))
        }
    }
}

fn sync_directory(db: &Path) -> std::io::Result<()> {
    #[cfg(unix)]
    {
        let dir = db
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        std::fs::File::open(dir)?.sync_all()?;
    }
    #[cfg(not(unix))]
    let _ = db;
    Ok(())
}

#[cfg(not(unix))]
fn clear_readonly_file(path: &Path) {
    let Ok(meta) = std::fs::symlink_metadata(path) else {
        return;
    };
    if !meta.is_file() {
        return;
    }
    let mut permissions = meta.permissions();
    if !permissions.readonly() {
        return;
    }
    permissions.set_readonly(false);
    let _ = std::fs::set_permissions(path, permissions);
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "test fixtures and assertions")]
mod tests {
    use super::*;
    use tempfile::TempDir;

    /// `filename_exceeds_component_limit` returns true only when the final
    /// filename component itself exceeds 255 bytes (not for a short basename
    /// under a deep directory), keeping `PATH_MAX` failures fail-closed in
    /// `has_hot_journal` and `SetAsideSidecars::take`.
    /// Injection: ignoring `InvalidFilename` without the basename check causes
    /// `has_hot_journal` to return `false` on a >`PATH_MAX` path.
    #[test]
    fn component_limit_predicate_checks_basename_only() {
        let deep_dir = PathBuf::from("/".to_string() + &"sub/".repeat(1200) + "cave.stalx");
        let deep_journal = sidecar_path(&deep_dir, "-journal");
        assert!(
            !super::super::project_io::filename_exceeds_component_limit(&deep_journal),
            "short basename under deep path must stay fail-closed"
        );
        #[cfg(unix)]
        assert!(
            has_hot_journal(&deep_dir),
            "PATH_MAX InvalidFilename with a short basename must fail closed"
        );
        let impossible_name = PathBuf::from(format!("/tmp/{}.stalx-journal", "a".repeat(250)));
        assert!(super::super::project_io::filename_exceeds_component_limit(
            &impossible_name
        ));
    }

    #[test]
    fn a_parked_wal_from_an_interrupted_save_survives_a_second_attempt() {
        let dir = TempDir::new().unwrap();
        let db = dir.path().join("survey.stalx");
        let journal = sidecar_path(&db, "-journal");
        let wal = sidecar_path(&db, "-wal");
        let parked = parked_sidecar_path(&db, "-wal");
        std::fs::write(&journal, b"journal").unwrap();
        std::fs::write(&wal, b"new").unwrap();
        std::fs::write(&parked, b"old").unwrap();
        assert_eq!(
            move_to_free_name(&wal, &parked).unwrap_err().kind(),
            std::io::ErrorKind::AlreadyExists
        );
        let taken = SetAsideSidecars::take(&db).unwrap();
        assert_eq!(std::fs::read(taken.parked(&db, "-wal")).unwrap(), b"new");
        assert_eq!(std::fs::read(&parked).unwrap(), b"old");
        taken.restore();
        assert_eq!(std::fs::read(&journal).unwrap(), b"journal");
        assert_eq!(std::fs::read(&wal).unwrap(), b"new");
        assert_eq!(std::fs::read(&parked).unwrap(), b"old");
        assert!(!parked_sidecar_path(&db, "-journal").exists());
    }

    /// Two long-named projects sharing a >237-byte prefix park their sidecars
    /// at distinct hashed `.set-aside` paths so neither clobbers the other.
    /// Injection: dropping the hash from `parked_sidecar_path` gives both
    /// identical parked paths and clobbers sibling A's journal.
    #[test]
    fn parked_sidecars_do_not_collide_across_long_shared_prefixes() {
        let dir = TempDir::new().unwrap();
        // 238-byte shared prefix + 3-byte suffix + ".stalx" = 247 bytes;
        // "+-journal" = 255 bytes (valid on disk), "+-journal.set-aside" = 265 bytes (requires truncation).
        let shared = "a".repeat(238);
        let db_a = dir.path().join(format!("{shared}AAA.stalx"));
        let db_b = dir.path().join(format!("{shared}BBB.stalx"));
        std::fs::write(&db_a, b"db-a").unwrap();
        std::fs::write(&db_b, b"db-b").unwrap();
        let journal_a = sidecar_path(&db_a, "-journal");
        let journal_b = sidecar_path(&db_b, "-journal");
        std::fs::write(&journal_a, b"journal-a").unwrap();
        std::fs::write(&journal_b, b"journal-b").unwrap();

        assert_ne!(
            parked_sidecar_path(&db_a, "-journal"),
            parked_sidecar_path(&db_b, "-journal")
        );

        let taken_a = SetAsideSidecars::take(&db_a).unwrap();
        let taken_b = SetAsideSidecars::take(&db_b).unwrap();

        assert!(!journal_a.exists());
        assert!(!journal_b.exists());

        taken_a.restore();
        taken_b.restore();

        assert_eq!(std::fs::read(&journal_a).unwrap(), b"journal-a");
        assert_eq!(std::fs::read(&journal_b).unwrap(), b"journal-b");
    }
}
