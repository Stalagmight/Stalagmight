use anyhow::Result;
use std::collections::HashMap;

use super::AppState;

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
        Ok(())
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

    /// Clear the in-memory display settings cache (called after save when settings are persisted to DB)
    pub(super) fn clear_display_settings_cache(&self) {
        if let Ok(mut cache) = self.display_settings_cache.lock() {
            cache.clear();
        }
    }
}
