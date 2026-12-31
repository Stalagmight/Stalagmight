//! Display settings (per-machine view toggles): held in memory (`FileState`)
//! and persisted in the app's local data directory (`DisplayStore`), outside
//! the `.stalx` project file. Ungated: view state never modifies the survey
//! file, never dirties Git working trees, and works identically on read-only
//! and legacy projects.

use anyhow::Result;
use std::collections::HashMap;

use super::AppState;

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

    /// Set one display setting and persist it immediately to the per-project
    /// app-data store (without touching `.stalx` or marking the project
    /// unsaved). An unsaved project with neither a project id nor a path keeps
    /// it in memory until its first save.
    pub fn save_display_setting(&self, key: &str, value: &str) -> Result<()> {
        let changed = self.with_file(|file| {
            if file.display_settings.get(key).map(String::as_str) == Some(value) {
                return false;
            }
            file.display_settings
                .insert(key.to_string(), value.to_string());
            file.display_seq = file.display_seq.saturating_add(1);
            true
        });
        if changed {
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
        let should_schedule = self.with_file(|file| {
            if file.display_settings.get(key).map(String::as_str) == Some(value) {
                return false;
            }
            file.display_settings
                .insert(key.to_string(), value.to_string());
            file.display_seq = file.display_seq.saturating_add(1);
            !file.display_keys.is_empty()
        });
        if should_schedule && !self.display_persist.schedule() {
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
