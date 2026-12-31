use anyhow::Result;
use std::collections::HashMap;
use std::sync::atomic::Ordering;

use super::AppState;
use crate::persistence::Database;

impl AppState {
    /// Load display settings from database or in-memory cache
    pub fn load_display_settings(&self) -> Result<HashMap<String, String>> {
        let guard = self
            .database
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock database"))?;
        let mut settings = match guard.as_ref() {
            Some(db) => db.load_display_settings()?,
            None => HashMap::new(),
        };
        // Settings written while disconnected override older rows on reconnect.
        let cache = self
            .display_settings_cache
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock display settings cache"))?;
        settings.extend(cache.clone());
        Ok(settings)
    }

    /// Save a display setting to database or in-memory cache
    pub fn save_display_setting(&self, key: &str, value: &str) -> Result<()> {
        let db_guard = self
            .database
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock database"))?;
        let mut cache = self
            .display_settings_cache
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock display settings cache"))?;
        if let Some(db) = db_guard.as_ref() {
            db.save_display_setting(key, value)?;
            cache.remove(key);
        } else {
            cache.insert(key.to_owned(), value.to_owned());
        }
        self.display_settings_gen.fetch_add(1, Ordering::Relaxed);
        Ok(())
    }

    // Display writes take the database lock but do not wait for a project save.
    // Carry writes to the outgoing handle into the same cache used while offline.
    pub(super) fn close_for_save(&self, generation: u64) -> Result<bool> {
        let mut database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.display_settings_gen.load(Ordering::Relaxed) != generation {
            if let Some(db) = database.as_ref() {
                let latest = db.load_display_settings()?;
                let mut cache = self
                    .display_settings_cache
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                for (key, value) in latest {
                    cache.entry(key).or_insert(value);
                }
            }
        }
        Ok(database.take().is_some())
    }

    // Include toggles made while the handle was closed. Failed writes stay in
    // memory for the next save, and no writer can race the cache cleanup.
    pub(super) fn reopen_after_save(&self, db: Database, staged: &HashMap<String, String>) {
        let mut database = self
            .database
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut cache = self
            .display_settings_cache
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache.retain(|key, value| {
            if staged.get(key) == Some(value) {
                return false;
            }
            if let Err(error) = db.save_display_setting(key, value) {
                tracing::warn!(%error, "Keeping a display change in memory until the next save");
                return true;
            }
            false
        });
        *database = Some(db);
    }

    /// Get a single display setting from database or in-memory cache
    pub fn get_display_setting(&self, key: &str) -> Result<Option<String>> {
        let guard = self
            .database
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock database"))?;
        if let Some(value) = self
            .display_settings_cache
            .lock()
            .map_err(|_| anyhow::anyhow!("Failed to lock display settings cache"))?
            .get(key)
        {
            return Ok(Some(value.clone()));
        }
        match guard.as_ref() {
            Some(db) => db.get_display_setting(key),
            None => Ok(None),
        }
    }

    /// Forget the outgoing project's settings at a session boundary.
    pub(super) fn clear_display_settings_cache(&self) {
        if let Ok(mut cache) = self.display_settings_cache.lock() {
            cache.clear();
        }
    }
}
