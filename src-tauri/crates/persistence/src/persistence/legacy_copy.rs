//! A private copy of a SQLite file and its sidecars, for work that must not
//! touch the user's file until it has succeeded.

use std::io::Read as _;
use std::path::{Path, PathBuf};

use super::legacy_settle::{copy_sidecars, sidecar_of, SIDECARS};
use super::stalx_v2::{Fingerprint, MAX_PROJECT_FILE_BYTES};

/// The longest file name the supported filesystems store: bytes on Unix, UTF-16
/// units on Windows.
const MAX_NAME_LENGTH: usize = 255;

#[derive(Debug)]
enum Database {
    Survey,
    Upgrade,
    Plans,
}

/// Content of the rollback journal and WAL at open. A 0-byte `-wal` has no
/// frames and is treated the same as absent, so a read-only SQLite probe
/// never triggers a false external-modification conflict.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct SidecarSnapshot(Vec<(&'static str, [u8; 32])>);

impl SidecarSnapshot {
    pub fn read(source: &Path, main_len: u64) -> std::io::Result<Self> {
        Self::read_at(main_len, |suffix| sidecar_of(source, suffix))
    }

    /// The files may have been parked under temporary names before replacement.
    pub fn read_at(main_len: u64, locate: impl Fn(&str) -> PathBuf) -> std::io::Result<Self> {
        let mut remaining = MAX_PROJECT_FILE_BYTES.saturating_sub(main_len);
        let mut entries = Vec::new();
        for suffix in SIDECARS {
            let path = locate(suffix);
            if !is_absent(&path) {
                let (file, _) = super::open_regular_nofollow(&path)?;
                let fp = Fingerprint::hash_open_file(file, remaining)?;
                remaining -= fp.len;
                if suffix == "-wal" && fp.len == 0 {
                    continue;
                }
                entries.push((suffix, fp.sha256));
            }
        }
        Ok(Self(entries))
    }
}

/// A file and the `-journal` / `-wal` beside it, copied into a temp folder
/// only this user can read, with what each of them held. Dropping it removes
/// the copy.
#[derive(Debug)]
pub struct PrivateCopy {
    dir: tempfile::TempDir,
    source: PathBuf,
    database: Database,
    main: Fingerprint,
    sidecars: Vec<(&'static str, Option<Fingerprint>)>,
}

impl PrivateCopy {
    /// Copy the file at `source`. The error says why in words.
    pub fn of(source: &Path) -> Result<Self, String> {
        Self::of_bounded(source, MAX_PROJECT_FILE_BYTES, Database::Survey)
    }

    /// Copy the file at `source` under an explicit combined byte cap.
    pub(super) fn of_survey_bounded(source: &Path, max_bytes: u64) -> Result<Self, String> {
        Self::of_bounded(source, max_bytes, Database::Survey)
    }

    /// A converting save replaces a regular file, never a link.
    pub fn for_upgrade(source: &Path) -> Result<Self, String> {
        Self::of_bounded(source, MAX_PROJECT_FILE_BYTES, Database::Upgrade)
    }

    pub fn sidecar_snapshot(&self) -> SidecarSnapshot {
        SidecarSnapshot(
            self.sidecars
                .iter()
                .filter_map(|(suffix, fp)| {
                    let fp = fp.as_ref()?;
                    if *suffix == "-wal" && fp.len == 0 {
                        return None;
                    }
                    Some((*suffix, fp.sha256))
                })
                .collect(),
        )
    }

    pub(super) fn of_plans(source: &Path, max_bytes: u64) -> Result<Self, String> {
        Self::of_bounded(source, max_bytes, Database::Plans)
    }

    /// A legacy survey shares its budget with its sidecars. A plan database
    /// can fill its entire budget and still need a rollback journal.
    fn of_bounded(source: &Path, max_bytes: u64, database: Database) -> Result<Self, String> {
        let dir = tempfile::Builder::new()
            .prefix("stalx-recovery-")
            .tempdir()
            .map_err(|e| format!("could not create a private folder: {e}"))?;
        let copy = dir.path().join("project.stalx");
        let opened = match database {
            Database::Survey => super::open_regular(source),
            Database::Plans | Database::Upgrade => super::open_regular_nofollow(source),
        };
        let copied = opened
            .and_then(|(from, _)| {
                let mut to = std::fs::File::create(&copy)?;
                std::io::copy(&mut from.take(max_bytes.saturating_add(1)), &mut to)
            })
            .map_err(|e| format!("could not copy the file: {e}"))?;
        if copied > max_bytes {
            return Err(format!(
                "it is larger than {} MiB, the most Stalagmight reads",
                max_bytes / (1024 * 1024)
            ));
        }
        let main_bytes = match database {
            Database::Survey | Database::Upgrade => copied,
            Database::Plans => 0,
        };
        copy_sidecars(source, &copy, main_bytes, max_bytes).map_err(|e| e.to_string())?;
        let print = |path: &Path| {
            Fingerprint::hash_file(path, max_bytes)
                .map_err(|e| format!("could not read the copy: {e}"))
        };
        let main = print(&copy)?;
        let mut sidecars = Vec::new();
        for suffix in SIDECARS {
            let sidecar = sidecar_of(&copy, suffix);
            let held = sidecar
                .try_exists()
                .map_err(|e| e.to_string())?
                .then(|| print(&sidecar))
                .transpose()?;
            sidecars.push((suffix, held));
        }
        if matches!(database, Database::Plans) {
            // SQLite rebuilds the index on the private copy. Track the source
            // index so cleanup can only remove the one in this snapshot.
            let shm = sidecar_of(source, "-shm");
            let held = if is_absent(&shm) {
                None
            } else {
                Some(
                    super::open_regular_nofollow(&shm)
                        .and_then(|(file, _)| Fingerprint::hash_open_file(file, max_bytes))
                        .map_err(|e| format!("could not read the dive-plan index: {e}"))?,
                )
            };
            sidecars.push(("-shm", held));
        }
        Ok(Self {
            dir,
            source: source.to_path_buf(),
            database,
            main,
            sidecars,
        })
    }

    /// The copied database.
    pub fn path(&self) -> PathBuf {
        self.file("project.stalx")
    }

    /// Another file in the private folder.
    pub(super) fn file(&self, name: &str) -> PathBuf {
        self.dir.path().join(name)
    }

    /// The file this is a copy of.
    pub fn source(&self) -> &Path {
        &self.source
    }

    /// What the source's main file held when it was copied.
    pub const fn main(&self) -> &Fingerprint {
        &self.main
    }

    /// Whether the source and its sidecars still hold what was copied. A
    /// sidecar that appeared, went or changed counts: it is part of the file.
    pub fn source_unchanged(&self) -> bool {
        let main_matches = match self.database {
            Database::Survey => {
                Fingerprint::matches_path(&self.source, &self.main).unwrap_or(false)
            }
            Database::Plans | Database::Upgrade => holds(&self.source, Some(&self.main)),
        };
        main_matches && self.sidecars_match(|suffix| sidecar_of(&self.source, suffix))
    }

    /// Sidecars included in this snapshot. Never remove an unrelated file
    /// that appeared after the source was checked.
    pub(super) fn snapshot_sidecars(&self) -> impl Iterator<Item = PathBuf> + '_ {
        self.snapshot_sidecar_suffixes()
            .map(|suffix| sidecar_of(&self.source, suffix))
    }

    /// Suffixes of sidecars included in this snapshot.
    pub(super) fn snapshot_sidecar_suffixes(&self) -> impl Iterator<Item = &'static str> + '_ {
        self.sidecars
            .iter()
            .filter(|(_, held)| held.is_some())
            .map(|(suffix, _)| *suffix)
    }

    /// Whether the sidecars, looked for where `at` says each one is, hold what
    /// was copied.
    pub fn sidecars_match(&self, at: impl Fn(&str) -> PathBuf) -> bool {
        self.sidecars
            .iter()
            .all(|(suffix, held)| holds(&at(suffix), held.as_ref()))
    }
}

/// Whether `path` holds exactly `held`, or nothing when that is `None`.
fn holds(path: &Path, held: Option<&Fingerprint>) -> bool {
    held.map_or_else(
        || is_absent(path),
        |held| Fingerprint::matches_path_nofollow(path, held).unwrap_or(false),
    )
}

/// Whether nothing is at `path`. A name too long to exist counts; any other
/// failure to look does not.
pub(super) fn is_absent(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_err_and(|e| means_absent(e.kind(), path))
}

fn means_absent(error: std::io::ErrorKind, path: &Path) -> bool {
    error == std::io::ErrorKind::NotFound
        || (error == std::io::ErrorKind::InvalidFilename && filename_exceeds_component_limit(path))
}

/// Whether `path`'s file name alone is longer than any file name can be. Only
/// then does `InvalidFilename` mean there is no such file: it is also what a
/// path that is too long as a whole gives.
pub fn filename_exceeds_component_limit(path: &Path) -> bool {
    let Some(name) = path.file_name() else {
        return false;
    };
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt as _;
        name.encode_wide().count() > MAX_NAME_LENGTH
    }
    #[cfg(not(windows))]
    {
        name.as_encoded_bytes().len() > MAX_NAME_LENGTH
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::ErrorKind;

    #[cfg(unix)]
    #[test]
    fn a_link_to_identical_bytes_is_not_the_copied_plan_or_sidecar() -> std::io::Result<()> {
        let dir = tempfile::tempdir()?;
        let source = dir.path().join("cave.plnx");
        let sidecar = sidecar_of(&source, "-wal");
        let target = dir.path().join("same");
        for file in [&source, &sidecar, &target] {
            std::fs::write(file, b"identical")?;
        }
        let copy = PrivateCopy::of_plans(&source, 1024).map_err(std::io::Error::other)?;
        for file in [&sidecar, &source] {
            assert!(copy.source_unchanged());
            std::fs::remove_file(file)?;
            std::os::unix::fs::symlink(&target, file)?;
            assert!(!copy.source_unchanged());
            std::fs::remove_file(file)?;
            std::fs::write(file, b"identical")?;
        }
        Ok(())
    }

    /// Only a file that is not there, or could not be under that name, is
    /// absent. One this user may not look at is there, however long its name.
    /// Injection: judge by the length alone and the denied ones read as absent.
    #[test]
    fn a_file_that_cannot_be_looked_at_is_not_absent() {
        // 90 characters, 270 bytes, 90 UTF-16 units.
        let wide = PathBuf::from("\u{6d1e}".repeat(90));
        let long = PathBuf::from("a".repeat(256));
        let short = PathBuf::from("cave.stalx-wal");
        for path in [&wide, &long, &short] {
            assert!(means_absent(ErrorKind::NotFound, path));
            assert!(!means_absent(ErrorKind::PermissionDenied, path));
        }
        assert!(means_absent(ErrorKind::InvalidFilename, &long));
        assert!(!means_absent(ErrorKind::InvalidFilename, &short));
        assert_eq!(
            means_absent(ErrorKind::InvalidFilename, &wide),
            cfg!(not(windows))
        );
    }
}
