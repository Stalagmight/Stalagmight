//! Per-project local display-settings store under the application's local data
//! directory.
//!
//! View toggles (grid, station labels, depth gradient, geometry mode, etc.) are
//! per-machine UI preferences rather than survey data. Storing them outside the
//! `.stalx` project file means toggling view options never rewrites or rehashes
//! the survey file, works identically on read-only and legacy files, and never
//! dirties Git working trees.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
#[cfg(any(test, feature = "test-support"))]
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use super::display_settings::legacy_display;
use crate::persistence::stalx_v2::{
    write_atomic, CountLimits, Fingerprint, Guard, MAX_DISPLAY_FILE_BYTES,
};

/// Current payload version written to per-project display-settings files.
const STORE_VERSION: u32 = 1;

// Allow a modest overrun when replacing damaged settings, even if they cannot load.
const MAX_RECOVERY_BYTES: u64 = 4 * 1024 * 1024;

/// Lookup keys for a project's local display settings: primary by `project.id`,
/// with a canonical file path fallback for projects without an id.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct DisplayKeys {
    pub(crate) by_id: Option<String>,
    pub(crate) by_path: Option<String>,
}

impl DisplayKeys {
    pub(crate) fn for_project(project_id: Option<&str>, path: Option<&Path>) -> Self {
        let by_id = project_id
            .filter(|id| !id.is_empty())
            .map(|id| format!("id-{}", sha256_hex_32(id.as_bytes())));
        let by_path = path.map(|p| {
            let normalized = canonical_path_key(p);
            format!("path-{}", sha256_hex_32(normalized.as_encoded_bytes()))
        });
        Self { by_id, by_path }
    }

    /// Preferred storage key: project id when present, else canonical path.
    pub(crate) fn primary(&self) -> Option<&str> {
        self.by_id.as_deref().or(self.by_path.as_deref())
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.by_id.is_none() && self.by_path.is_none()
    }
}

/// Persistent per-project display-settings store.
///
/// Uses `<data_local_dir>/display-settings/<key>.json` on desktop and Android.
/// In tests, defaults to an isolated per-process temp directory (or an
/// explicit `set_dir_for_test` directory) so parallel tests never race with
/// `app_dirs::init_for_test` or leak state across test binaries.
#[derive(Debug, Default)]
pub(super) struct DisplayStore {
    #[cfg(any(test, feature = "test-support"))]
    dir_override: Mutex<Option<PathBuf>>,
    #[cfg(test)]
    pub(super) pause_next_save: Mutex<Option<std::sync::Arc<std::sync::Barrier>>>,
}

// Tauri can supply "." when the platform data directory is unavailable.
fn display_dir(base: &Path) -> Option<PathBuf> {
    base.is_absolute().then(|| base.join("display-settings"))
}

#[derive(Serialize)]
struct StoredFileOut<'a> {
    v: u32,
    display: BTreeMap<&'a str, Value>,
}

/// Skip unknown payloads without constructing a nested JSON tree. Even the
/// version itself could have an unfamiliar type in a future layout.
fn check_recovery_version(bytes: &[u8]) -> Result<(), String> {
    #[derive(Deserialize)]
    struct Version<'a> {
        #[serde(borrow)]
        v: &'a serde_json::value::RawValue,
    }
    match serde_json::from_slice::<Version<'_>>(bytes) {
        Ok(version) if version.v.get().parse::<u32>() == Ok(STORE_VERSION) => Ok(()),
        Err(err) if err.is_syntax() || err.is_eof() => Ok(()),
        _ => Err("unsupported display settings version".to_string()),
    }
}

/// A failed cache install may undo only a file it created itself.
pub(super) enum DisplayWrite {
    Unavailable,
    Persisted,
    Created(Fingerprint),
}

impl DisplayWrite {
    pub(super) fn persisted(&self) -> bool {
        !matches!(self, Self::Unavailable)
    }
}

impl DisplayStore {
    pub(super) fn new() -> Self {
        Self::default()
    }

    /// Override the on-disk storage directory (tests only).
    #[cfg(any(test, feature = "test-support"))]
    pub(super) fn set_dir_for_test(&self, dir: Option<PathBuf>) {
        *self
            .dir_override
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = dir;
    }

    #[cfg(any(test, feature = "test-support"))]
    #[expect(
        clippy::expect_used,
        reason = "a test must never fall back to user data"
    )]
    fn resolve_dir(&self) -> Option<PathBuf> {
        if let Some(dir) = self
            .dir_override
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
        {
            return dir.is_absolute().then_some(dir);
        }
        static TEST_DIR: std::sync::OnceLock<tempfile::TempDir> = std::sync::OnceLock::new();
        let dir = TEST_DIR.get_or_init(|| tempfile::tempdir().expect("create test display store"));
        display_dir(dir.path())
    }

    #[cfg(not(any(test, feature = "test-support")))]
    fn resolve_dir(&self) -> Option<PathBuf> {
        crate::app_dirs::data_local_dir()
            .and_then(display_dir)
            .or_else(|| {
                let dirs = directories::ProjectDirs::from("com", "stalagmight", "Stalagmight")?;
                display_dir(dirs.data_local_dir())
            })
    }

    /// Read display settings for `keys` without writing to disk.
    ///
    /// Returns `(settings, needs_seed)`:
    /// - if stored under `by_id`: `(stored, false)`;
    /// - if stored under `by_path`: `(stored, keys.by_id.is_some())` so the
    ///   commit path can migrate it to `by_id`;
    /// - otherwise use a nonempty legacy fallback only if it fits the store.
    ///   Oversized settings would prevent subsequent toggles from saving.
    pub(super) fn load_with_legacy_fallback(
        &self,
        keys: &DisplayKeys,
        legacy_fallback: &BTreeMap<String, String>,
    ) -> (BTreeMap<String, String>, bool) {
        if let Some(id_key) = keys.by_id.as_deref() {
            if let Some(found) = self.read_key(id_key) {
                return (found, false);
            }
        }
        if let Some(path_key) = keys.by_path.as_deref() {
            if let Some(found) = self.read_key(path_key) {
                return (found, keys.by_id.is_some());
            }
        }
        let legacy = legacy_display(legacy_fallback);
        if !legacy.is_empty() && Self::encode(&legacy).is_ok() {
            return (legacy, true);
        }
        (BTreeMap::new(), false)
    }

    /// Load display settings for `keys`, falling back to `legacy_fallback` on
    /// first open and seeding the store immediately.
    #[cfg(test)]
    pub(super) fn load_or_seed(
        &self,
        keys: &DisplayKeys,
        legacy_fallback: &BTreeMap<String, String>,
    ) -> BTreeMap<String, String> {
        let (settings, needs_seed) = self.load_with_legacy_fallback(keys, legacy_fallback);
        if needs_seed {
            if let Err(err) = self.save(keys, &settings) {
                tracing::debug!(
                    error = %err,
                    "Could not seed display settings store"
                );
            }
        }
        settings
    }

    /// Load existing stored display settings for `keys` without seeding.
    #[cfg(test)]
    pub(super) fn load(&self, keys: &DisplayKeys) -> Option<BTreeMap<String, String>> {
        if let Some(id_key) = keys.by_id.as_deref() {
            if let Some(found) = self.read_key(id_key) {
                return Some(found);
            }
        }
        keys.by_path
            .as_deref()
            .and_then(|path_key| self.read_key(path_key))
    }

    /// Even a copy with default settings must mask a previous occupant's view.
    pub(super) fn has_path_fallback(&self, keys: &DisplayKeys) -> bool {
        let Some(key) = &keys.by_path else {
            return false;
        };
        self.resolve_dir().is_some_and(|dir| {
            std::fs::symlink_metadata(dir.join(format!("{key}.json")))
                .is_ok_and(|m| m.file_type().is_file())
        })
    }

    /// A path fallback can still be promoted when the project id is new.
    pub(super) fn load_primary(&self, keys: &DisplayKeys) -> Option<BTreeMap<String, String>> {
        keys.primary().and_then(|key| self.read_key(key))
    }

    /// Return true only after a durable write. A missing key or app-data
    /// directory leaves the settings in memory for a later attempt.
    pub(super) fn save(
        &self,
        keys: &DisplayKeys,
        display: &BTreeMap<String, String>,
    ) -> Result<bool, String> {
        let written = self.save_primary(keys, display)?.persisted();
        if written {
            self.retire_path(keys);
        }
        Ok(written)
    }

    /// During cache replacement the path still belongs to the outgoing file.
    pub(super) fn save_primary(
        &self,
        keys: &DisplayKeys,
        display: &BTreeMap<String, String>,
    ) -> Result<DisplayWrite, String> {
        let Some(primary) = keys.primary() else {
            return Ok(DisplayWrite::Unavailable);
        };
        let Some(dir) = self.resolve_dir() else {
            tracing::debug!(
                key = primary,
                "Display-settings directory unavailable, keeping view toggles in memory only"
            );
            return Ok(DisplayWrite::Unavailable);
        };
        #[cfg(test)]
        if let Some(gate) = self
            .pause_next_save
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take()
        {
            gate.wait();
            gate.wait();
        }
        Self::write_key(&dir, primary, display)
    }

    /// Retire the path fallback only once the project and its id entry are durable.
    pub(super) fn retire_path(&self, keys: &DisplayKeys) {
        if let (Some(_), Some(key)) = (&keys.by_id, &keys.by_path) {
            if let Some(dir) = self.resolve_dir() {
                let path = dir.join(format!("{key}.json"));
                if let Ok(Some(previous)) = Self::replaceable_fingerprint(&path) {
                    Self::remove_if_unchanged(&path, &previous);
                }
            }
        }
    }

    pub(super) fn rollback_created(&self, keys: &DisplayKeys, written: &Fingerprint) {
        let (Some(key), Some(dir)) = (keys.primary(), self.resolve_dir()) else {
            return;
        };
        Self::remove_if_unchanged(&dir.join(format!("{key}.json")), written);
    }

    fn remove_if_unchanged(path: &Path, written: &Fingerprint) {
        // A later toggle can have replaced the seed while the cache was written.
        if std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file())
            && Fingerprint::matches_path(path, written).unwrap_or(false)
        {
            if let Err(error) = std::fs::remove_file(path) {
                tracing::warn!(?path, %error, "Could not remove display settings");
            }
        }
    }

    fn read_file(path: &Path, cap: u64) -> Result<Option<(Vec<u8>, Fingerprint)>, String> {
        match std::fs::symlink_metadata(path) {
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => return Ok(None),
            Err(err) => return Err(format!("could not inspect display settings: {err}")),
            Ok(meta) if !meta.file_type().is_file() => {
                return Err("display settings must be a regular file".to_string())
            }
            Ok(_) => {}
        }
        Fingerprint::read(path, cap)
            .map(Some)
            .map_err(|err| format!("could not read display settings: {err}"))
    }

    fn replaceable_fingerprint(path: &Path) -> Result<Option<Fingerprint>, String> {
        let Some((bytes, fingerprint)) = Self::read_file(path, MAX_RECOVERY_BYTES)? else {
            return Ok(None);
        };
        // The atomic guard must describe exactly the bytes whose version we checked.
        check_recovery_version(&bytes)?;
        Ok(Some(fingerprint))
    }

    fn read_key(&self, key: &str) -> Option<BTreeMap<String, String>> {
        let dir = self.resolve_dir()?;
        let path = dir.join(format!("{key}.json"));
        let (bytes, _) = Self::read_file(&path, MAX_DISPLAY_FILE_BYTES)
            .inspect_err(
                |error| tracing::warn!(?path, %error, "Ignoring unreadable display settings"),
            )
            .ok()??;
        let mut file: Map<String, Value> = serde_json::from_slice(&bytes).ok()?;
        if file.get("v")?.as_u64()? != u64::from(STORE_VERSION) {
            return None;
        }
        let display = match file.remove("display") {
            Some(Value::Object(display))
                if display.len() <= CountLimits::default().display_settings =>
            {
                display
            }
            None => return Some(BTreeMap::new()),
            _ => return None,
        };
        let mut out = BTreeMap::new();
        for (k, v) in display {
            match v {
                Value::String(s) => {
                    out.insert(k, s);
                }
                Value::Bool(b) => {
                    out.insert(k, b.to_string());
                }
                _ => {}
            }
        }
        Some(out)
    }

    pub(super) fn encode(display: &BTreeMap<String, String>) -> Result<Vec<u8>, String> {
        let max = CountLimits::default().display_settings;
        if display.len() > max {
            return Err(format!("display settings exceed {max} keys"));
        }
        let mapped: BTreeMap<&str, Value> = display
            .iter()
            .map(|(k, v)| {
                let val = match v.as_str() {
                    "true" => Value::Bool(true),
                    "false" => Value::Bool(false),
                    _ => Value::String(v.clone()),
                };
                (k.as_str(), val)
            })
            .collect();
        let mut bytes = serde_json::to_vec(&StoredFileOut {
            v: STORE_VERSION,
            display: mapped,
        })
        .map_err(|e| format!("could not encode display settings: {e}"))?;
        bytes.push(b'\n');
        if bytes.len() as u64 > MAX_DISPLAY_FILE_BYTES {
            return Err(format!(
                "display-settings payload exceeds {MAX_DISPLAY_FILE_BYTES} bytes"
            ));
        }
        Ok(bytes)
    }

    fn write_key(
        dir: &Path,
        key: &str,
        display: &BTreeMap<String, String>,
    ) -> Result<DisplayWrite, String> {
        std::fs::create_dir_all(dir).map_err(|e| {
            format!(
                "could not create display-settings directory {}: {e}",
                dir.display()
            )
        })?;
        let bytes = Self::encode(display)?;
        let path = dir.join(format!("{key}.json"));
        // A future layout must survive both a toggle and a fallback migration.
        let previous = Self::replaceable_fingerprint(&path)?;
        let guard = previous.as_ref().map_or(Guard::Absent, Guard::Expect);
        write_atomic(&path, &bytes, guard)
            .map(|written| {
                if previous.is_none() {
                    DisplayWrite::Created(written)
                } else {
                    DisplayWrite::Persisted
                }
            })
            .map_err(|e| {
                format!(
                    "could not write display settings to {}: {e}",
                    path.display()
                )
            })
    }
}

fn canonical_path_key(path: &Path) -> std::ffi::OsString {
    let resolved = match (path.parent(), path.file_name()) {
        (Some(folder), Some(name)) => {
            let folder = if folder.as_os_str().is_empty() {
                Path::new(".")
            } else {
                folder
            };
            folder
                .canonicalize()
                .unwrap_or_else(|_| folder.to_path_buf())
                .join(name)
        }
        _ => path.to_path_buf(),
    };
    resolved.into_os_string()
}

fn sha256_hex_32(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let digest = Fingerprint::of(bytes, None).sha256;
    let mut out = String::with_capacity(32);
    for &byte in &digest[..16] {
        out.push(HEX[usize::from(byte >> 4)] as char);
        out.push(HEX[usize::from(byte & 0x0f)] as char);
    }
    out
}

#[cfg(test)]
#[expect(clippy::unwrap_used, reason = "unit tests assert store invariants")]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn round_trips_on_disk_and_migrates_from_path_and_legacy() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));

        let project_path = dir.path().join("cave.stalx");
        let path_only = DisplayKeys::for_project(None, Some(&project_path));
        let mut legacy = BTreeMap::new();
        legacy.insert("showGrid".to_string(), "true".to_string());
        legacy.insert("gridSpacing".to_string(), "25".to_string());

        let mut padded = legacy.clone();
        padded.insert(
            "_pad".to_string(),
            "x".repeat(MAX_DISPLAY_FILE_BYTES as usize - 8),
        );
        let loaded = store.load_or_seed(&path_only, &padded);
        assert_eq!(loaded, legacy);

        // Subsequent open reads stored values even when legacy fallback is empty.
        let loaded_again = store.load_or_seed(&path_only, &BTreeMap::new());
        assert_eq!(loaded_again, legacy);

        // Once the project has an id, path-keyed entry migrates to id-keyed entry
        // and survives moving the file to another path.
        let with_id = DisplayKeys::for_project(Some("proj-uuid-1"), Some(&project_path));
        assert_eq!(store.load_or_seed(&with_id, &BTreeMap::new()), legacy);
        assert_eq!(store.load(&path_only), None);

        let moved_path = dir.path().join("subdir").join("renamed.stalx");
        let moved_keys = DisplayKeys::for_project(Some("proj-uuid-1"), Some(&moved_path));
        assert_eq!(store.load_or_seed(&moved_keys, &BTreeMap::new()), legacy);
    }

    #[test]
    fn only_absolute_data_directories_can_host_the_store() {
        assert_eq!(display_dir(Path::new(".")), None);
        assert_eq!(display_dir(Path::new("relative/data")), None);
        let isolated = DisplayStore::new().resolve_dir().unwrap();
        assert!(isolated.is_absolute());
        assert!(isolated.starts_with(std::env::temp_dir()));
        assert_eq!(DisplayStore::new().resolve_dir(), Some(isolated));
    }

    #[test]
    fn oversized_display_cannot_replace_a_readable_store_or_be_loaded() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("oversized"), None);
        let file = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        let previous = BTreeMap::from([("grid".into(), "true".into())]);
        store.save(&keys, &previous).unwrap();
        let bytes = std::fs::read(&file).unwrap();
        let huge = BTreeMap::from([("hiddenSections".into(), "x".repeat(1024 * 1024))]);
        assert!(store.save(&keys, &huge).is_err());
        assert_eq!(std::fs::read(&file).unwrap(), bytes);
        assert_eq!(store.load(&keys), Some(previous.clone()));
        let oversized = serde_json::json!({"v":1, "display":huge}).to_string();
        std::fs::write(file, oversized).unwrap();
        assert_eq!(store.load(&keys), None);
        assert_eq!(
            store.load_with_legacy_fallback(&keys, &huge),
            (BTreeMap::new(), false)
        );
        let escaped = BTreeMap::from([("hiddenSections".into(), "\n".repeat(512 * 1024))]);
        assert_eq!(
            store.load_with_legacy_fallback(&keys, &escaped),
            (BTreeMap::new(), false)
        );
        assert!(store.save(&keys, &previous).unwrap());
        assert_eq!(store.load(&keys).as_ref(), Some(&previous));
        assert!(!store.save(&DisplayKeys::default(), &previous).unwrap());
    }

    #[test]
    fn missing_and_unsupported_versions_are_neither_loaded_nor_replaced() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("versioned"), None);
        let file = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        let toggle = BTreeMap::from([("showGrid".into(), "true".into())]);
        let nested = format!("{}0{}", "[".repeat(150), "]".repeat(150));
        for bytes in [
            r#"{"display":{"showGrid":false}}"#,
            r#"{"v":0,"display":{"showGrid":false}}"#,
            r#"{"v":"2","display":{}}"#,
            &format!(r#"{{"v":2,"view":{nested}}}"#),
            &format!(r#"{{"view":{nested},"v":2}}"#),
            r#"{"v":2,"display":{"showGrid":false},"future":42}"#,
            r#"{"v":2,"display":["future format"]}"#,
        ] {
            std::fs::write(&file, bytes).unwrap();
            assert!(store.load(&keys).is_none());
            assert!(store.save(&keys, &toggle).is_err());
            assert_eq!(std::fs::read_to_string(&file).unwrap(), bytes);
        }
        let future = serde_json::json!({"v":2,"view":"x".repeat(MAX_DISPLAY_FILE_BYTES as usize)})
            .to_string();
        std::fs::write(&file, &future).unwrap();
        assert!(store.save(&keys, &toggle).is_err());
        assert_eq!(std::fs::read_to_string(file).unwrap(), future);
    }

    #[test]
    fn recovery_refuses_files_over_the_read_cap() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("huge"), None);
        let path = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        std::fs::File::create(&path)
            .unwrap()
            .set_len(MAX_RECOVERY_BYTES + 1)
            .unwrap();
        assert!(store.load(&keys).is_none());
        assert!(store.save(&keys, &BTreeMap::new()).is_err());
        assert_eq!(
            std::fs::metadata(path).unwrap().len(),
            MAX_RECOVERY_BYTES + 1
        );
    }

    #[cfg(unix)]
    #[test]
    fn only_a_regular_file_can_supply_a_path_fallback() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(None, Some(&dir.path().join("link.stalx")));
        let path = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        let target = dir.path().join("target");
        std::fs::write(&target, "{}").unwrap();
        std::os::unix::fs::symlink(&target, &path).unwrap();
        assert!(!store.has_path_fallback(&keys));
        std::fs::remove_file(&path).unwrap();
        std::fs::rename(target, path).unwrap();
        assert!(store.has_path_fallback(&keys));
    }

    #[cfg(unix)]
    #[test]
    fn recovery_never_follows_or_replaces_a_symlink() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("link"), None);
        let path = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        let target = dir.path().join("target");
        std::os::unix::fs::symlink(&target, &path).unwrap();
        for padding in [0, MAX_DISPLAY_FILE_BYTES as usize] {
            let bytes = format!(r#"{{"v":1}}{}"#, " ".repeat(padding));
            std::fs::write(&target, &bytes).unwrap();
            assert!(store.load(&keys).is_none());
            assert!(store.save(&keys, &BTreeMap::new()).is_err());
            assert!(path.is_symlink());
            assert_eq!(std::fs::read_to_string(&target).unwrap(), bytes);
        }
    }

    #[test]
    fn corrupt_store_file_is_ignored_leniently() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("corrupt-id"), None);
        let file = dir.path().join(format!("{}.json", keys.primary().unwrap()));
        std::fs::write(&file, b"{not valid json").unwrap();
        assert!(store.load(&keys).is_none());
        let toggle = BTreeMap::from([("showGrid".into(), "true".into())]);
        assert!(store.save(&keys, &toggle).unwrap());
        assert_eq!(store.load(&keys), Some(toggle));
    }

    #[test]
    fn migration_retires_corrupt_but_preserves_future_path_files() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(Some("id"), Some(&dir.path().join("view.stalx")));
        let path = dir
            .path()
            .join(format!("{}.json", keys.by_path.as_ref().unwrap()));
        std::fs::write(&path, r#"{"v":2}"#).unwrap();
        store.save(&keys, &BTreeMap::new()).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), r#"{"v":2}"#);
        std::fs::write(&path, b"{").unwrap();
        store.save(&keys, &BTreeMap::new()).unwrap();
        assert!(!path.exists());
    }

    #[test]
    fn rolling_back_a_path_seed_keeps_a_newer_toggle() {
        let dir = TempDir::new().unwrap();
        let store = DisplayStore::new();
        store.set_dir_for_test(Some(dir.path().to_path_buf()));
        let keys = DisplayKeys::for_project(None, Some(&dir.path().join("view.stalx")));
        let DisplayWrite::Created(seed) = store.save_primary(&keys, &BTreeMap::new()).unwrap()
        else {
            unreachable!("an empty directory must give a new path seed");
        };
        let changed = BTreeMap::from([("showGrid".into(), "true".into())]);
        store.save(&keys, &changed).unwrap();
        store.rollback_created(&keys, &seed);
        assert_eq!(store.load(&keys), Some(changed));
    }
}
