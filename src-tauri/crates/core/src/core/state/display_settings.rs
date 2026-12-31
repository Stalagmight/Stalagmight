//! Display settings (per-machine view toggles): held in memory (`FileState`)
//! and persisted in the app's local data directory (`DisplayStore`), outside
//! the `.stalx` project file. Ungated: view state never modifies the survey
//! file, never dirties Git working trees, and works identically on read-only
//! and legacy projects.

use anyhow::Result;
use std::collections::{BTreeMap, HashMap};

use super::display_store::DisplayStore;
use super::AppState;
use crate::persistence::stalx_v2::LocalState;

/// Only settings understood by the project reader belong in a migration fallback.
pub(super) fn legacy_display(display: &BTreeMap<String, String>) -> BTreeMap<String, String> {
    display
        .iter()
        .filter(|(key, _)| LocalState::is_display_key(key))
        .map(|(key, value)| (key.clone(), value.clone()))
        .collect()
}

impl AppState {
    /// The open project's display settings.
    pub fn load_display_settings(&self) -> Result<HashMap<String, String>> {
        Ok(self.with_file(|file| {
            file.display_settings()
                .iter()
                .map(|(k, v)| (k.clone(), v.clone()))
                .collect()
        }))
    }

    /// Validate the complete encoded payload, including escaping and store
    /// metadata, before publishing a change to the worker or the UI.
    fn update_display_setting(&self, key: &str, value: &str) -> Result<bool> {
        self.with_file(|file| {
            if file.display_settings.get(key).map(String::as_str) == Some(value) {
                return Ok(false);
            }
            let mut next = file.display_settings.clone();
            next.insert(key.to_owned(), value.to_owned());
            DisplayStore::encode(&next).map_err(anyhow::Error::msg)?;
            file.display_settings = next;
            file.display_seq = file.display_seq.saturating_add(1);
            Ok(!file.display_keys.is_empty())
        })
    }

    /// Set one display setting and persist it immediately to the per-project
    /// app-data store (without touching `.stalx` or marking the project
    /// unsaved). A new project keeps preferences in memory until its first save.
    pub fn save_display_setting(&self, key: &str, value: &str) -> Result<()> {
        if self.update_display_setting(key, value)? {
            self.display_persist
                .flush_now()
                .map_err(|e| anyhow::anyhow!("{e}"))?;
        }
        Ok(())
    }

    /// Set one display setting in memory immediately and coalesce its durable
    /// app-data store write on the background writer (used by the UI-facing
    /// IPC command so rapid display toggles coalesce into one atomic write
    /// without blocking the UI thread or touching `.stalx`).
    pub fn save_display_setting_coalesced(&self, key: &str, value: &str) -> Result<()> {
        if self.update_display_setting(key, value)? && !self.display_persist.schedule() {
            if let Err(err) = self.display_persist.flush_now() {
                tracing::warn!(
                    error = %err,
                    purpose = "persist display setting after background thread spawn failure",
                    "Fallback display-settings flush failed; setting stays in memory"
                );
            }
        }
        Ok(())
    }

    /// One display setting.
    pub fn get_display_setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self.with_file(|file| file.display_settings().get(key).cloned()))
    }
}
