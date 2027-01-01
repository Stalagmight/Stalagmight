use anyhow::Result;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use crate::cache::TileCache;
use crate::config::{ClosureAdjustmentConfig, Config, GasConfig};
use crate::models::survey::{AdjustedPositions, DerivedImpact, Project, RawPositions};
use crate::models::{
    AdjustmentReport, AlongLineResult, Cylinder, DistanceField, Diver, FrozenShotRef,
    GasReachField, PlanSegment, RulerEndpoint, Station, StationRef, SurfaceEstimate,
};
use crate::tile_stats::TileFetchStats;
use crate::tilemap_cache::TilemapCache;

use crate::core::{CommandResult, HistoryDropped, UndoStack};

/// Trait for types that can represent project lock errors.
/// Enables `with_project_mut` and `with_project` to work with different return types.
pub(super) trait FromProjectLockError {
    fn lock_failed() -> Self;
    fn no_project() -> Self;
}

impl FromProjectLockError for CommandResult {
    fn lock_failed() -> Self {
        CommandResult::failure("Failed to lock project".to_string())
    }
    fn no_project() -> Self {
        CommandResult::failure("No project open".to_string())
    }
}

impl<T> FromProjectLockError for Result<T, String> {
    fn lock_failed() -> Self {
        Err("Failed to lock project".to_string())
    }
    fn no_project() -> Self {
        Err("No project open".to_string())
    }
}

/// The derived views of the open project, each memoised under its own
/// revision counter so purely descriptive edits (comments, names, colors,
/// sections, credits, validation thresholds) preserve geometry and reachability
/// caches while geometry, quality, closure, datum, and shot-kind edits
/// invalidate exactly the views they affect. Never persisted.
#[derive(Default)]
pub(super) struct DerivedCache {
    /// Raw (measured) layout, keyed on `raw_revision`.
    pub(super) raw: Option<(u64, Arc<RawPositions>)>,
    /// Closure alignment flags parallel to `project.closures`, keyed on `raw_revision`.
    pub(super) aligned: Option<(u64, Arc<Vec<bool>>)>,
    /// Frozen shot references, keyed on `raw_revision`.
    pub(super) frozen: Option<(u64, Arc<Vec<FrozenShotRef>>)>,
    /// Max along-cave penetration distance from entrances, keyed on
    /// `(gas_revision, include_reference_legs)` (depends on shot kinds and geometry).
    pub(super) penetration: Option<(u64, bool, f64)>,
    /// Closures Computed View, keyed on `(adjusted_revision, config_hash)`.
    pub(super) adjusted: Option<(u64, u64, Arc<AdjustedPositions>)>,
    /// A copy of the project for lock-free derived solves (`adjusted_positions`
    /// on miss and `gas_reach_field`), tagged with `(derived_revs, full_rev)`.
    /// `gas_reach_field` matches on `derived_revs` alone (it reads no
    /// descriptive fields), while `with_adjusted_positions` also requires
    /// `full_rev` to match so a concurrent-edit fallback never exposes
    /// pre-edit descriptive fields.
    pub(super) snapshot: Option<((u64, u64, u64), u64, Arc<Project>)>,
    /// The gas reach field last computed, keyed on `(gas_revision, inputs_key)`.
    pub(super) gas: Option<(u64, String, GasReachField)>,
}

impl DerivedCache {
    /// Merge precomputed raw layout, closure alignment, frozen shots, and an
    /// optional penetration distance entry into this cache while preserving any
    /// concurrently populated adjusted/snapshot/gas entries.
    pub(super) fn seed_raw_refresh(
        &mut self,
        raw_revision: u64,
        raw: Arc<RawPositions>,
        aligned: Arc<Vec<bool>>,
        frozen: Arc<Vec<FrozenShotRef>>,
        penetration: Option<(u64, bool, f64)>,
    ) {
        self.raw = Some((raw_revision, raw));
        self.aligned = Some((raw_revision, aligned));
        self.frozen = Some((raw_revision, frozen));
        if let Some(pen) = penetration {
            self.penetration = Some(pen);
        }
    }
}

/// Hash the closure-adjustment config fields that affect the solve, for the
/// adjusted cache key.
pub(super) fn adjusted_config_hash(ca: &ClosureAdjustmentConfig) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    ca.base_sigma_length_m.to_bits().hash(&mut h);
    ca.base_sigma_azimuth_deg.to_bits().hash(&mut h);
    ca.base_sigma_depth_m.to_bits().hash(&mut h);
    h.finish()
}

/// Application state managed by Tauri
pub struct AppState {
    /// Current project (if any): the station-graph survey (`models::survey`).
    pub(super) project: Mutex<Option<Project>>,
    /// Serializes durable disk writes to the open `.stalx` file without holding
    /// `project` or `file` across fsync. Lock order:
    /// `command_lock` -> `project` -> `file_io_lock` -> `file` -> `undo_stack`.
    pub(super) file_io_lock: Arc<Mutex<()>>,
    /// Everything the open project's file holds besides the survey and the
    /// history (SpeleoDB link and sync state, display settings, ignored
    /// warnings, preserved members, the external-modification guard). There
    /// is no live database handle (stream AS): see `open_file`.
    pub(super) file: Arc<Mutex<super::open_file::FileState>>,
    /// Per-project local display-settings store under app data.
    pub(super) display_store: Arc<super::display_store::DisplayStore>,
    /// Coalesced background persistence for display-setting toggles.
    pub(super) display_persist: super::display_persist::DisplayPersistHandle,
    /// Bumped on every change of the project slot (an edit, an undo or redo,
    /// a load, a close): the whole-project revision used for session consent
    /// tokens (`OpenProjectToken`).
    pub(super) revision: AtomicU64,
    /// Bumped only when a mutation can affect [`RawPositions`] (topology,
    /// line order, datums, placements, closures, shot geometry, hand moves,
    /// azimuth references, or a session load/create/close).
    pub(super) raw_revision: AtomicU64,
    /// Bumped only when a mutation can affect [`AdjustedPositions`] (everything
    /// in `raw_revision` plus per-line `quality`).
    pub(super) adjusted_revision: AtomicU64,
    /// Bumped only when a mutation can affect [`GasReachField`] (everything in
    /// `raw_revision` plus `shot.kind`).
    pub(super) gas_revision: AtomicU64,
    /// Raw, adjusted, and gas derived views (see [`DerivedCache`]). A leaf lock.
    pub(super) derived: Mutex<Option<DerivedCache>>,
    /// True while the open project's initial save is still deferred - created with
    /// no save path and never written to disk, so it has no `.stalx` and no Recent
    /// Projects entry yet. Tracked explicitly rather than inferred from
    /// `database.is_none()` (ambiguous for dropped handles) or file existence
    /// (ambiguous for reserved-path collisions), so the first import can durably
    /// persist it exactly once (#92 / PR #104).
    pub(super) initial_save_deferred: AtomicBool,
    /// Undo/redo stack
    pub(super) undo_stack: Mutex<UndoStack>,
    /// Application configuration
    pub(super) config: Mutex<Config>,
    /// Serialization lock for config READ-MODIFY-WRITE, held across all three
    /// steps. `config` above is only ever held for the read or the write, never
    /// both, so it cannot serialize a partial update: every partial-update command
    /// (`update_data_table_view`, `update_panel_sizes`, `update_panel_layout`)
    /// clones the whole `Config`, edits its own fields and writes the whole thing
    /// back. Two of them interleaving means A reads v1, B reads v1, A writes v1+A,
    /// B writes v1+B - and A is gone, from memory and from disk.
    ///
    /// That is reachable without contrivance: `savePanelSizes` (`store/uiStore.ts`)
    /// fires undebounced when a panel divider is released while the data-table view
    /// save fires 500 ms after the last change, and both live in `SingleSystemView`.
    ///
    /// NOT `command_lock`: that one serializes shot/project mutations and undo, and
    /// widening it to cover config would put a settings save behind an in-flight
    /// batch command for no benefit. Take it via [`AppState::modify_config`] rather
    /// than by hand - `update_config` takes it too, so a nested acquisition
    /// deadlocks.
    pub(super) config_write_lock: Mutex<()>,
    /// Recent projects list
    pub(super) recent_projects: Mutex<Vec<PathBuf>>,
    /// Accessed under the recents and config locks. Retry a failed config write
    /// even if the in-memory list already matches on the next save.
    pub(super) recents_save_pending: AtomicBool,
    /// SpeleoDB per-session connection state (endpoint, email, token store).
    /// Read-only spike (#183); the token never crosses into the webview.
    pub(super) speleodb: Mutex<super::speleodb::SpeleoDbSession>,
    /// What the open project is as far as the edit gate is concerned: unmanaged
    /// (always editable) or a SpeleoDB-managed project (editable only through a
    /// bound lock claim). TRANSIENT, never persisted. There is deliberately NO
    /// edit-gate boolean: `edit_enabled()` is derived from this, the claims and
    /// the session generation - see `speleodb_edit_gate`. A leaf lock: nothing
    /// else is ever taken while it is held.
    pub(super) speleodb_open_gate: Mutex<super::speleodb_edit_gate::OpenProjectGate>,
    /// The SpeleoDB collaborator listings already fetched, per (endpoint,
    /// account, project) - survey-credit suggestions (`speleodb_collaborators`).
    /// A leaf lock.
    pub(super) speleodb_collaborators: Mutex<super::speleodb_collaborators::CollaboratorCache>,
    /// Serialization lock for command execution.
    /// Held for the entire duration of execute(), undo(), and redo() to prevent
    /// concurrent commands from interleaving (especially with batch sub-commands).
    pub(super) command_lock: Mutex<()>,
    /// HTTP cache for map tiles, held strictly under the provider's own
    /// `Cache-Control` - imagery is never stored for offline use.
    ///
    /// Note: Uses Arc<Mutex<...>> rather than plain Mutex<...> because the protocol handler
    /// runs in a separate async task/thread that outlives the closure scope, requiring
    /// owned/cloneable access to the cache. This is a deliberate deviation from the spec
    /// for thread-safety requirements.
    ///
    /// Note: Changes to CacheConfig at runtime (via update_config) do NOT re-initialize
    /// this cache. Users must restart the app for cache config changes to take effect.
    pub(super) tile_cache: Arc<Mutex<Option<TileCache>>>,
    /// In-memory cache for ArcGIS tilemap API responses.
    /// Used to efficiently check tile availability before fetching.
    pub(super) tilemap_cache: Arc<Mutex<TilemapCache>>,
    /// Lock-free tile fetch statistics (in-flight count, latency, errors).
    /// Uses Arc because the protocol handler needs a cloneable reference.
    pub(super) tile_fetch_stats: Arc<TileFetchStats>,
    /// Sink for emitting events to the host application (set during app setup)
    pub(super) event_sink: Mutex<Option<Arc<dyn crate::core::events::EventSink>>>,
    /// Active loading cancellation token (if any load operation is in progress)
    pub(super) active_loading: Mutex<Option<Arc<AtomicBool>>>,
    /// Shots a load found carrying a `kind` byte this build does not recognise
    /// (#27), tagged with the `loading_id` of the load that found them. Never
    /// persisted - the fix is the user's answer, applied as an ordinary
    /// `SetShotKind`.
    ///
    /// The id is load-bearing, not bookkeeping. Two loads can overlap: switching
    /// projects cancels the first, but a cancelled load keeps running until its
    /// next checkpoint, so it can write here AFTER the new project already did.
    /// An unversioned slot would then hand project B the line and shot ids
    /// belonging to project A, and applying that resolution would write kinds
    /// onto whatever shots in B happen to share those ids.
    pub(super) unrecognised_shot_kinds: Mutex<Option<PendingUnrecognisedShotKinds>>,
    /// [#473] True when the OPEN project's persisted undo/redo history could not be
    /// read and was replaced by an empty stack.
    ///
    /// The load paths already degrade gracefully - a corrupt, truncated or hostile
    /// history table logs and continues with `Vec::new()`, because opening the project
    /// without its history beats not opening it. What they did NOT do is tell anyone:
    /// the user's entire undo AND redo history vanished behind a `tracing::warn!` in a
    /// file they will never read, which docs/notifications.md names as a "silent state
    /// change" and forbids. This flag is what the banner in `App.tsx` renders from.
    ///
    /// Written ONLY inside the load's non-cancellable finalize line, under the same
    /// `project` mutex acquisition that commits the project it describes. That is what
    /// keeps it honest under overlapping loads: a cancelled load never reaches finalize,
    /// so it cannot leave its verdict on the project the user actually opened. Every
    /// commit writes it, so a clean load clears a previous project's flag by assignment
    /// rather than by anyone remembering to reset it.
    ///
    /// ONE flag for TWO stacks, deliberately, and the banner copy is written to match.
    /// The undo and redo loads fail independently, so `true` means "at least one stack
    /// could not be read" - it cannot say which. That is not hypothetical: both stacks
    /// now share a single inflation budget, so a large-but-legitimate undo history can
    /// leave the redo pre-scan nothing to spend. Copy that named both stacks was
    /// therefore false in exactly that case, and now says only what this flag knows.
    /// Splitting it in two is the change to make if the copy ever needs to be specific.
    ///
    /// Transient, never persisted: it describes THIS read of the file, and the next save
    /// overwrites the unreadable rows anyway.
    pub(super) history_discarded: AtomicBool,
    /// Whether the history [`Self::history_discarded`] reports was dropped because an
    /// EARLIER version of the app wrote it (`UndoStack::load_from_persisted_with_timestamps`
    /// returning `HistoryDropped::EarlierVersion`), not because it was unreadable. The
    /// banner says which. Reset with the flag it qualifies.
    pub(super) history_from_earlier_version: AtomicBool,
    /// Legacy SpeleoDB revisions that pulls migrated into cache files: their
    /// conversion and shot-kind notices, keyed by cache path, for the open of
    /// each cache copy that follows (the cache then holds version 2, so the
    /// open has nothing to compare). Taken by the next commit of an open of
    /// the same path, which shows it only when it opened exactly the bytes the
    /// pull installed; downloads or opens of other paths leave it intact.
    pub(super) pending_download_notices: Mutex<
        std::collections::BTreeMap<PathBuf, super::speleodb_cache_install::PendingDownloadNotice>,
    >,
    /// Legacy files upgraded to version 2 while closed (a Recents rename, a
    /// SpeleoDB link strip) whose conversion moved something: the notice the
    /// next open of that path in this session shows (review finding
    /// D-migration-upgrade-4). Taken by that open's commit.
    pub(super) pending_upgrade_notices:
        Mutex<Vec<(PathBuf, super::conversion_notice::ConversionNotice)>>,
    /// The SpeleoDB SESSION generation: bumped on every session boundary - a
    /// project committed into (or cleared from) the `project` slot, and logout -
    /// and ONLY while holding the `project` mutex. Captured by Start Editing at
    /// entry and re-checked under the same mutex before its commit opens the edit
    /// gate, so a teardown landing inside its network window refuses the commit
    /// instead of opening a gate onto a torn-down world (F7). The same idiom as
    /// [`Self::revision`] / `unrecognised_shot_kinds`, applied to
    /// the one slot that never had it. See `core::state::speleodb_session`.
    pub(super) speleodb_session_generation: AtomicU64,
    /// How many of those moves only dropped a token the server rejected
    /// (`speleodb_credentials`): no reason to refuse a sign-in that was out.
    pub(super) speleodb_rejected_sessions: AtomicU64,
    /// The session generation whose edit session a confirmed lock loss ended
    /// (`core::state::speleodb_lock_loss`); `u64::MAX` for none. What the status
    /// reply's `lock_lost` is read from. Written under the SpeleoDB session lock.
    pub(super) speleodb_lock_lost_in: AtomicU64,
    /// Serializes SpeleoDB lock-acquisition spans against lock releases that run
    /// detached from the session that captured them (the delete's captured
    /// release, the stranded-claim janitor). Start Editing holds this across
    /// acquire -> commit, so a captured release either completes before a new
    /// acquire begins or observes the successor's claim and stands down - the F8
    /// "stale release frees the successor's mutex" interleaving cannot fit in
    /// between. ORDER: this mutex is OUTERMOST - it is held across network calls,
    /// and code holding `project`/`database`/`undo_stack` must never block on it
    /// (decide under `project`, drop it, then take this). Nor may a synchronous
    /// Tauri command: those run on the main thread, and an upload or download
    /// holds this for minutes. See `core::state::speleodb_session`.
    pub(super) speleodb_lock_ops: Mutex<()>,
    /// The #202 lock re-verify running in the background, if any: started by one
    /// edit, collected by a later one, so `execute()` never waits on the network.
    /// See `AppState::speleodb_verify_lock_if_expired`. Held only briefly, never
    /// across I/O.
    pub(super) speleodb_reverify: Mutex<Option<super::speleodb::PendingReverify>>,
    /// What this session uploaded of the open project, and what a landed upload
    /// replaced (R3): the push's licence to adopt a revision as its own landed
    /// upload, and the report of a lost race. See `core::state::speleodb_own_uploads`.
    /// Held only briefly, never across I/O.
    pub(super) speleodb_own_uploads: Mutex<Option<super::speleodb_own_uploads::OwnUploadsRecord>>,
}

impl AppState {
    /// Create a new application state
    pub fn new() -> Result<Self> {
        let loaded = Config::load();
        // Only a config read from disk says which imagery providers exist: the
        // defaults that stand in for an unreadable one list none of the user's,
        // and must not cost them their cached tiles.
        let config_is_real = loaded.is_ok();
        let mut config = loaded.unwrap_or_default();
        // A hand-edited endpoint gets the same cleaning as a settings save (#675).
        config.speleodb.endpoint =
            super::config::clean_endpoint(config.speleodb.endpoint.as_deref());
        // Load recent projects from config
        let recent = config.general.recent_projects.clone();
        let undo_limit = config.general.undo_history_limit;

        // Initialize tile cache if enabled
        let tile_cache = if config.cache.tile_cache_enabled {
            match Self::init_tile_cache(&config, config_is_real) {
                Ok(cache) => Some(cache),
                Err(e) => {
                    tracing::warn!(
                        error = %e,
                        purpose = "enable tile caching at startup",
                        "Failed to initialize tile cache; every tile will be re-fetched"
                    );
                    None
                }
            }
        } else {
            tracing::info!(
                purpose = "respect user cache settings",
                "Tile cache disabled in configuration"
            );
            None
        };

        let file_io_lock = Arc::new(Mutex::new(()));
        let file = Arc::new(Mutex::new(super::open_file::FileState::default()));
        let display_store = Arc::new(super::display_store::DisplayStore::new());
        let display_persist = super::display_persist::DisplayPersistHandle::new(
            Arc::clone(&display_store),
            Arc::clone(&file),
        );

        Ok(Self {
            project: Mutex::new(None),
            file_io_lock,
            file,
            display_store,
            display_persist,
            revision: AtomicU64::new(0),
            raw_revision: AtomicU64::new(0),
            adjusted_revision: AtomicU64::new(0),
            gas_revision: AtomicU64::new(0),
            derived: Mutex::new(None),
            initial_save_deferred: AtomicBool::new(false),
            undo_stack: Mutex::new(UndoStack::new_with_limit(undo_limit)),
            config: Mutex::new(config),
            config_write_lock: Mutex::new(()),
            recent_projects: Mutex::new(recent),
            recents_save_pending: AtomicBool::new(false),
            speleodb: Mutex::new(super::speleodb::SpeleoDbSession::default()),
            // Nothing open: unmanaged, so editing never waits on a lock (#191).
            speleodb_open_gate: Mutex::default(),
            speleodb_collaborators: Mutex::new(HashMap::new()),
            command_lock: Mutex::new(()),
            tile_cache: Arc::new(Mutex::new(tile_cache)),
            tilemap_cache: Arc::new(Mutex::new(TilemapCache::new())),
            tile_fetch_stats: Arc::new(TileFetchStats::new()),
            event_sink: Mutex::new(None),
            active_loading: Mutex::new(None),
            unrecognised_shot_kinds: Mutex::new(None),
            // Default-false: no project is open, so no history has been discarded.
            history_discarded: AtomicBool::new(false),
            history_from_earlier_version: AtomicBool::new(false),
            pending_download_notices: Mutex::new(std::collections::BTreeMap::new()),
            pending_upgrade_notices: Mutex::new(Vec::new()),
            speleodb_session_generation: AtomicU64::new(0),
            speleodb_rejected_sessions: AtomicU64::new(0),
            speleodb_lock_lost_in: AtomicU64::new(u64::MAX),
            speleodb_lock_ops: Mutex::new(()),
            speleodb_reverify: Mutex::new(None),
            speleodb_own_uploads: Mutex::new(None),
        })
    }

    /// Initialize the tile cache based on config
    /// Open the tile cache. `config_is_real` is `false` when `config` is the
    /// default standing in for a config file that could not be read: then the
    /// tiles of providers it does not list are kept, as they may be the user's.
    pub(super) fn init_tile_cache(config: &Config, config_is_real: bool) -> Result<TileCache> {
        let cache_dir = crate::app_dirs::cache_dir()
            .ok_or_else(|| anyhow::anyhow!("Could not determine app cache directory"))?;
        let mut cache = TileCache::open(
            cache_dir,
            config.cache.tile_cache_max_mb,
            config.cache.tile_ttl_days,
        )?;
        Self::set_tile_retention(&mut cache, config);
        // After the retention, never before - see `purge_retired`. A failure
        // here is housekeeping, not a reason to run without a cache.
        if let Err(e) = cache.purge_retired() {
            tracing::warn!(error = %e, "Failed to drop tiles past retention at startup");
        }
        Self::drop_unreachable_tiles(&mut cache, config, config_is_real);
        Ok(cache)
    }

    /// Give `cache` every provider's retention (`tile_providers::tile_retention`).
    pub(super) fn set_tile_retention(cache: &mut TileCache, config: &Config) {
        let retention =
            crate::tile_providers::tile_retention(&config.cache, &config.map.custom_providers);
        cache.set_provider_ttls(&retention.ttl_days);
        cache.set_header_bound_providers(&retention.header_bound);
        cache.set_uncached_providers(&retention.uncached);
    }

    /// Apply the current config's retention to the open tile cache, and drop
    /// what it no longer allows to be kept, so a Settings change to a
    /// provider's caching takes effect at once rather than at the next start.
    pub(super) fn refresh_tile_retention(&self, config: &Config) {
        let Ok(mut guard) = self.tile_cache.lock() else {
            return;
        };
        let Some(cache) = guard.as_mut() else {
            return;
        };
        Self::set_tile_retention(cache, config);
        if let Err(e) = cache.purge_retired() {
            tracing::warn!(error = %e, "Failed to drop tiles past their new retention");
        }
    }

    /// Drop the tiles nothing can request again: a provider the user removed,
    /// or a revision of one they re-pointed, while the cache was off (or in a
    /// session that ended before the clear ran), or Esri World Imagery from a
    /// build that shipped it. They would only hold disk space (and third-party
    /// imagery) until retention ran out. Does nothing when `config_is_real` is
    /// `false` (see [`Self::init_tile_cache`]). Returns the tiles dropped.
    pub(super) fn drop_unreachable_tiles(
        cache: &mut TileCache,
        config: &Config,
        config_is_real: bool,
    ) -> u64 {
        if !config_is_real {
            tracing::info!(
                purpose = "keep imagery while the config is unreadable",
                "Kept cached tiles: the config could not be read, so its providers are unknown"
            );
            return 0;
        }
        let known = crate::tile_providers::known_cache_namespaces(&config.map.custom_providers);
        match cache.retain_providers(&known) {
            Ok(0) => 0,
            Ok(dropped) => {
                tracing::info!(
                    dropped,
                    purpose = "drop imagery of removed providers",
                    "Dropped cached tiles of providers that no longer exist"
                );
                dropped
            }
            Err(e) => {
                tracing::warn!(error = %e, "Failed to drop tiles of removed providers");
                0
            }
        }
    }

    /// Drop every stored tile (and tilemap answer) of the cache namespaces in
    /// `providers` (see `TileProvider::cache_namespace`).
    pub(super) fn forget_provider_tiles(&self, providers: &[String]) {
        if let Ok(mut guard) = self.tile_cache.lock() {
            if let Some(cache) = guard.as_mut() {
                for provider in providers {
                    if let Err(e) = cache.clear_provider(provider) {
                        tracing::warn!(
                            error = %e,
                            purpose = "drop imagery of a changed provider",
                            "Failed to clear a provider's cached tiles"
                        );
                    }
                }
            }
        }
        if let Ok(mut tilemap) = self.tilemap_cache.lock() {
            for provider in providers {
                tilemap.clear_provider(provider);
            }
        }
        tracing::info!(
            count = providers.len(),
            purpose = "drop imagery of a changed provider",
            "Cleared cached tiles of removed or re-pointed map providers"
        );
    }

    /// Get a clone of the tile cache Arc for sharing across threads
    pub fn tile_cache(&self) -> Arc<Mutex<Option<TileCache>>> {
        Arc::clone(&self.tile_cache)
    }

    /// Get a clone of the tilemap cache Arc for sharing across threads
    pub fn tilemap_cache(&self) -> Arc<Mutex<TilemapCache>> {
        Arc::clone(&self.tilemap_cache)
    }

    /// Get a clone of the tile fetch stats Arc for sharing across threads
    pub fn tile_fetch_stats(&self) -> Arc<TileFetchStats> {
        Arc::clone(&self.tile_fetch_stats)
    }

    /// Set the event sink (called during app setup)
    pub fn set_event_sink(&self, sink: Arc<dyn crate::core::events::EventSink>) {
        if let Ok(mut h) = self.event_sink.lock() {
            *h = Some(sink);
        }
    }

    /// Get the event sink
    pub fn get_event_sink(&self) -> Option<Arc<dyn crate::core::events::EventSink>> {
        self.event_sink.lock().ok().and_then(|h| h.clone())
    }

    /// Start a new loading operation, cancelling any existing one.
    /// Returns the cancellation token for the new operation.
    pub fn start_new_load(&self) -> Arc<AtomicBool> {
        let mut guard = self
            .active_loading
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);

        // Cancel any existing load
        if let Some(old_token) = guard.take() {
            old_token.store(true, Ordering::SeqCst);
        }

        // Create new token
        let token = Arc::new(AtomicBool::new(false));
        *guard = Some(Arc::clone(&token));
        token
    }

    /// Clear the active loading token (called when load completes or fails).
    /// Identity-safe: only clears if the provided token matches the current active token.
    /// This prevents a stale load from clearing a newer load's token.
    pub fn clear_active_load(&self, expected_token: &Arc<AtomicBool>) {
        if let Ok(mut guard) = self.active_loading.lock() {
            if let Some(ref current) = *guard {
                if Arc::ptr_eq(current, expected_token) {
                    *guard = None;
                }
            }
        }
    }

    // === Read-only edit gate + dirty bit (#191) ===
    //
    // `edit_enabled()` lives in `speleodb_edit_gate`: it is derived from the lock
    // claim, and there is no setter.

    /// The read-only edit gate (#191, D-B6). No mutation calls it directly: every
    /// SURVEY-CONTENT entry (`execute` and the edit pipeline,
    /// `undo`/`redo`/`undo_to`/`redo_to`, `set_project_name_for_path`, the ignore
    /// verbs) goes through `begin_edit` / `admit_edit` (`edit_admission`), which
    /// ask it between the two halves of the SpeleoDB lock check. Only a preview,
    /// which changes nothing, asks it alone. `Err` aborts the mutation when
    /// the open project is a SpeleoDB project with no edit session (no bound lock
    /// claim; see `speleodb_edit_gate`). No-op (`Ok`) for local-only projects, which
    /// are always editable. Display settings stay ungated (per-machine view state,
    /// never pushed).
    pub(super) fn guard_mutation(&self, what: &str) -> Result<(), CommandResult> {
        if self.edit_enabled() {
            return Ok(());
        }
        Err(CommandResult::failure(format!(
            "{}: {what} is disabled: this SpeleoDB project is open read-only. \
             Acquire the lock to edit.",
            crate::core::command::EDIT_DISABLED_CODE
        )))
    }

    /// What `cmd` is called in a message the user reads (a read-only refusal,
    /// a batch refusal) and in the undo history: worded with the names the
    /// open project holds now (`super::labels`). Takes the project lock
    /// briefly; never call it holding that lock.
    pub(super) fn command_label(&self, cmd: &crate::core::Command) -> String {
        let guard = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        match guard.as_ref() {
            Some(project) => super::labels::command_label(project, cmd),
            None => cmd.description(),
        }
    }

    /// Flip the SpeleoDB dirty bit `false -> true` AND refresh `last_edit_at` on
    /// a successful edit of a linked project (#191, D-B16). No-op for a local
    /// project. Set-only: only a confirmed push clears it. In memory, made
    /// durable at once by a local-only save (B3), so a crash after an edit
    /// still knows the copy has unpushed work.
    pub(super) fn mark_remote_dirty(&self) {
        // The flag is what a crash must not lose (this copy holds work that
        // is not on the server); the edit time is the push fence, read live,
        // and rides the next save with the survey it dates. So only the flip
        // to dirty rewrites the file now: every edit of a linked project used
        // to rewrite the whole file to restamp the time (C11).
        let flipped = self.with_file(|file| {
            let mut link = file.speleo_link();
            let l = link.as_mut()?;
            let flipped = !l.has_unpushed_edits || l.last_edit_at.is_none();
            let now = chrono::Utc::now();
            l.has_unpushed_edits = true;
            l.last_edit_at = Some(now.to_rfc3339());
            // S2: this build keeps the BASE survey digest, so it vouches for the
            // edit time it records - unless an edit by a writer that does not
            // know the digest came first (F2-digest-2).
            super::speleodb_base_survey::vouch_for_edit(&mut file.extras.local.speleodb, Some(now));
            file.set_speleo_link(link.as_ref());
            Some(flipped)
        });
        if flipped != Some(true) {
            return;
        }
        if let Err(e) = self.persist_local_state() {
            tracing::warn!(
                error = %e,
                purpose = "flip SpeleoDB dirty bit after a remote edit",
                "mark_remote_dirty: the dirty bit is set in memory only"
            );
        }
    }

    /// Record a successful forward mutation of the open project.
    ///
    /// A forward edit both dirties the remote link and invalidates the current Unwind
    /// position. Keep the two operations behind one verb so a new direct command path
    /// cannot leave real work classified as disposable chain state.
    pub(super) fn mark_remote_forward_edit(&self) {
        self.mark_remote_dirty();
        self.speleodb_forget_unwind_position();
    }

    /// Cancel any active loading operation (idempotent - safe to call anytime)
    pub fn cancel_loading(&self) {
        // A confirmed frontend transition (including one that later fails) must
        // invalidate older downloads before it probes or reads another cache.
        let _project = self
            .project
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.bump_speleodb_session();
        if let Ok(guard) = self.active_loading.lock() {
            if let Some(token) = guard.as_ref() {
                token.store(true, Ordering::SeqCst);
            }
        }
    }

    /// Lock the project mutex and pass an immutable reference to the callback.
    /// Returns the callback's result, or an error if the lock fails or no project is open.
    pub(super) fn with_project<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&Project) -> R,
        R: FromProjectLockError,
    {
        let Ok(guard) = self.project.lock() else {
            return R::lock_failed();
        };
        let Some(project) = guard.as_ref() else {
            return R::no_project();
        };
        f(project)
    }

    // === Derived views, memoised per granular revision ===

    /// A full revision bump of the project slot (load, create, close, or
    /// unclassified mutation): every cached derived view is stale. Called
    /// under the `project` lock.
    pub(super) fn bump_revision(&self) {
        self.revision.fetch_add(1, Ordering::SeqCst);
        self.raw_revision.fetch_add(1, Ordering::SeqCst);
        self.adjusted_revision.fetch_add(1, Ordering::SeqCst);
        self.gas_revision.fetch_add(1, Ordering::SeqCst);
    }

    /// A purely descriptive change of the project slot (e.g. renaming the
    /// project): advances `revision` for session-consent checks without
    /// invalidating any geometry or gas cache. Called under the `project` lock.
    pub(super) fn bump_metadata_revision(&self) {
        self.revision.fetch_add(1, Ordering::SeqCst);
    }

    /// Advance `revision` and only those derived-view revisions that `impact`
    /// proves can be affected. Called under the `project` lock.
    pub(super) fn bump_revision_for(&self, impact: DerivedImpact) {
        self.revision.fetch_add(1, Ordering::SeqCst);
        if impact.raw {
            self.raw_revision.fetch_add(1, Ordering::SeqCst);
        }
        if impact.adjusted {
            self.adjusted_revision.fetch_add(1, Ordering::SeqCst);
        }
        if impact.gas {
            self.gas_revision.fetch_add(1, Ordering::SeqCst);
        }
    }

    pub(super) fn current_revision(&self) -> u64 {
        self.revision.load(Ordering::SeqCst)
    }

    pub(super) fn current_raw_revision(&self) -> u64 {
        self.raw_revision.load(Ordering::SeqCst)
    }

    pub(super) fn current_adjusted_revision(&self) -> u64 {
        self.adjusted_revision.load(Ordering::SeqCst)
    }

    pub(super) fn current_gas_revision(&self) -> u64 {
        self.gas_revision.load(Ordering::SeqCst)
    }

    fn current_derived_revisions(&self) -> (u64, u64, u64) {
        (
            self.current_raw_revision(),
            self.current_adjusted_revision(),
            self.current_gas_revision(),
        )
    }

    /// Return the memoised raw layout if it is already warm for the current
    /// `raw_revision`, without computing anything on a miss.
    pub(super) fn cached_raw_positions(&self) -> Option<Arc<RawPositions>> {
        let raw_rev = self.current_raw_revision();
        let cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        cache
            .as_ref()
            .and_then(|entry| entry.raw.as_ref())
            .filter(|(rev, _)| *rev == raw_rev)
            .map(|(_, raw)| Arc::clone(raw))
    }

    /// The raw layout of `project` (the project in the slot, read under its
    /// lock), from the cache when this `raw_revision` has one.
    pub(super) fn raw_positions_of(&self, project: &Project) -> Arc<RawPositions> {
        let raw_rev = self.current_raw_revision();
        let mut cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, raw)) = cache
            .as_ref()
            .and_then(|e| e.raw.as_ref())
            .filter(|(rev, _)| *rev == raw_rev)
        {
            return Arc::clone(raw);
        }
        let raw = Arc::new(project.raw_positions());
        let entry = cache.get_or_insert_with(DerivedCache::default);
        entry.raw = Some((raw_rev, Arc::clone(&raw)));
        raw
    }

    /// Closure alignment flags of `project` (under the project lock), memoised
    /// per `raw_revision`.
    pub(super) fn closure_alignment_of(
        &self,
        project: &Project,
        raw: &RawPositions,
    ) -> Arc<Vec<bool>> {
        let raw_rev = self.current_raw_revision();
        let mut cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, aligned)) = cache
            .as_ref()
            .and_then(|e| e.aligned.as_ref())
            .filter(|(rev, _)| *rev == raw_rev)
        {
            return Arc::clone(aligned);
        }
        let aligned = Arc::new(if project.closures.is_empty() {
            Vec::new()
        } else {
            project.closure_alignment(raw)
        });
        let entry = cache.get_or_insert_with(DerivedCache::default);
        entry.aligned = Some((raw_rev, Arc::clone(&aligned)));
        aligned
    }

    /// Frozen shot references of `project` (under the project lock), memoised
    /// per `raw_revision`.
    pub(super) fn frozen_shots_of(
        &self,
        project: &Project,
        aligned: &[bool],
    ) -> Arc<Vec<FrozenShotRef>> {
        let raw_rev = self.current_raw_revision();
        let mut cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((_, frozen)) = cache
            .as_ref()
            .and_then(|e| e.frozen.as_ref())
            .filter(|(rev, _)| *rev == raw_rev)
        {
            return Arc::clone(frozen);
        }
        let frozen = Arc::new(project.frozen_shots(aligned));
        let entry = cache.get_or_insert_with(DerivedCache::default);
        entry.frozen = Some((raw_rev, Arc::clone(&frozen)));
        frozen
    }

    /// Maximum along-cave penetration distance of `project` (under the project
    /// lock), memoised per `(gas_revision, include_reference_legs)`.
    pub(super) fn penetration_distance_of(
        &self,
        project: &Project,
        include_reference_legs: bool,
    ) -> f64 {
        let gas_rev = self.current_gas_revision();
        let mut cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(&(_, _, penetration)) = cache
            .as_ref()
            .and_then(|e| e.penetration.as_ref())
            .filter(|(rev, inc, _)| *rev == gas_rev && *inc == include_reference_legs)
        {
            return penetration;
        }
        let penetration = project.penetration(include_reference_legs);
        let entry = cache.get_or_insert_with(DerivedCache::default);
        entry.penetration = Some((gas_rev, include_reference_legs, penetration));
        penetration
    }

    /// Run `f` against the live project and its Closures Computed View
    /// (`AdjustedPositions`, memoised per `(adjusted_revision, config_hash)`).
    ///
    /// - **Cache hit**: borrows `&Project` directly under the project lock with
    ///   zero `Project::clone()` while still seeing the latest descriptive
    ///   fields (names, comments, colors, archived records).
    /// - **Cache miss**: solves outside the project lock on a memoised
    ///   `Arc<Project>` snapshot, caches the result if `adjusted_revision` did
    ///   not move, and then runs `f` against the live project (or the solved
    ///   snapshot if a geometry/quality edit landed during the solve).
    pub(super) fn with_adjusted_positions<R>(
        &self,
        f: impl FnOnce(&Project, &RawPositions, &AdjustedPositions) -> R,
    ) -> Option<R> {
        let config = self.get_config().closure_adjustment;
        let key = adjusted_config_hash(&config);
        let (snapshot, adj_rev, raw) = {
            let guard = self.project.lock().ok()?;
            let project = guard.as_ref()?;
            let adj_rev = self.current_adjusted_revision();
            let raw_rev = self.current_raw_revision();
            let (hit_adj, hit_raw) = {
                let cache = self
                    .derived
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let adj = cache
                    .as_ref()
                    .and_then(|e| e.adjusted.as_ref())
                    .filter(|(rev, hash, _)| *rev == adj_rev && *hash == key)
                    .map(|(_, _, adjusted)| Arc::clone(adjusted));
                let raw = cache
                    .as_ref()
                    .and_then(|e| e.raw.as_ref())
                    .filter(|(rev, _)| *rev == raw_rev)
                    .map(|(_, raw)| Arc::clone(raw));
                (adj, raw)
            };
            if let Some(adjusted) = hit_adj {
                let raw = hit_raw.unwrap_or_else(|| self.raw_positions_of(project));
                return Some(f(project, &raw, &adjusted));
            }
            let raw = hit_raw.unwrap_or_else(|| self.raw_positions_of(project));
            let revs = self.current_derived_revisions();
            let full_rev = self.current_revision();
            let snapshot = {
                let mut cache = self
                    .derived
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let entry = cache.get_or_insert_with(DerivedCache::default);
                match entry
                    .snapshot
                    .as_ref()
                    .filter(|(r, fr, _)| *r == revs && *fr == full_rev)
                {
                    Some((_, _, snap)) => Arc::clone(snap),
                    None => {
                        let snap = Arc::new(project.clone());
                        entry.snapshot = Some((revs, full_rev, Arc::clone(&snap)));
                        snap
                    }
                }
            };
            (snapshot, adj_rev, raw)
        };
        let adjusted = Arc::new(snapshot.adjusted_positions_from(&raw, &config));
        let guard = self.project.lock().ok()?;
        let live = guard.as_ref()?;
        if self.current_adjusted_revision() == adj_rev {
            {
                let mut cache = self
                    .derived
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let entry = cache.get_or_insert_with(DerivedCache::default);
                entry.adjusted = Some((adj_rev, key, Arc::clone(&adjusted)));
            }
            return Some(f(live, &raw, &adjusted));
        }
        drop(guard);
        Some(f(&snapshot, &raw, &adjusted))
    }

    /// Return the memoised `Arc<AdjustedPositions>` for the current project
    /// under the current closure-adjustment config, without cloning `Project`
    /// on a cache hit.
    #[cfg(test)]
    pub(super) fn adjusted_positions_arc(&self) -> Option<Arc<AdjustedPositions>> {
        let config = self.get_config().closure_adjustment;
        let key = adjusted_config_hash(&config);
        let (snapshot, adj_rev, raw) = {
            let guard = self.project.lock().ok()?;
            let project = guard.as_ref()?;
            let adj_rev = self.current_adjusted_revision();
            let hit = {
                let cache = self
                    .derived
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                cache
                    .as_ref()
                    .and_then(|e| e.adjusted.as_ref())
                    .filter(|(rev, hash, _)| *rev == adj_rev && *hash == key)
                    .map(|(_, _, adjusted)| Arc::clone(adjusted))
            };
            if let Some(adjusted) = hit {
                return Some(adjusted);
            }
            let raw = self.raw_positions_of(project);
            let revs = self.current_derived_revisions();
            let full_rev = self.current_revision();
            let snapshot = {
                let mut cache = self
                    .derived
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let entry = cache.get_or_insert_with(DerivedCache::default);
                match entry
                    .snapshot
                    .as_ref()
                    .filter(|(r, fr, _)| *r == revs && *fr == full_rev)
                {
                    Some((_, _, snap)) => Arc::clone(snap),
                    None => {
                        let snap = Arc::new(project.clone());
                        entry.snapshot = Some((revs, full_rev, Arc::clone(&snap)));
                        snap
                    }
                }
            };
            (snapshot, adj_rev, raw)
        };
        let adjusted = Arc::new(snapshot.adjusted_positions_from(&raw, &config));
        let _guard = self.project.lock().ok()?;
        if self.current_adjusted_revision() == adj_rev {
            let mut cache = self
                .derived
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let entry = cache.get_or_insert_with(DerivedCache::default);
            entry.adjusted = Some((adj_rev, key, Arc::clone(&adjusted)));
        }
        Some(adjusted)
    }

    /// The closure-adjusted station coordinates (per slot) for the
    /// display-mode toggle. Non-destructive and memoised per `adjusted_revision`.
    /// Returns `None` if no project is open.
    pub fn get_adjusted_stations(&self) -> Option<Vec<Station>> {
        self.with_adjusted_positions(|project, _raw, adjusted| {
            project.adjusted_stations_wire(adjusted)
        })
    }

    /// Packed little-endian `[x, y, z]` (`f64`, 24 bytes/slot) adjusted
    /// station coordinates for the binary display-mode toggle. Reuses the
    /// memoised solve without building `SlotRelations`, `ShownOf` or a JSON
    /// `Vec<Station>`. Returns `None` if no project is open.
    pub fn get_adjusted_stations_binary(&self) -> Option<Vec<u8>> {
        self.with_adjusted_positions(|project, _raw, adjusted| {
            project.adjusted_station_coords_bytes(adjusted)
        })
    }

    /// The adjustment report (skipped closures, failed components, far GPS
    /// fixes) of the Computed View under the current config.
    pub fn get_adjustment_report(&self) -> Option<AdjustmentReport> {
        self.with_adjusted_positions(|project, raw, adjusted| {
            project.adjustment_report_from(raw, Some(adjusted))
        })
    }

    /// The estimated surface position of the station at `slot`, from the
    /// Computed View. `None` when no project is open or the slot is gone.
    pub fn get_surface_estimate(&self, slot: StationRef) -> Option<SurfaceEstimate> {
        let config = self.get_config().closure_adjustment;
        // As much work as the solve itself, so not under the project lock.
        let (project, raw, adjusted) = self.with_adjusted_positions(|project, raw, adjusted| {
            (project.clone(), raw.clone(), adjusted.clone())
        })?;
        project.surface_estimate(&raw, &adjusted, &config, project.station_at(slot)?)
    }

    /// Per-slot along-cave distance from `from` (or from the entrances when
    /// `None`), on the measured layout: reachability is topological, and the
    /// raw layout is instant.
    pub fn distance_field(&self, from: Option<&StationRef>) -> Option<DistanceField> {
        let include_reference = self.get_config().gas.include_reference_legs;
        let guard = self.project.lock().ok()?;
        let project = guard.as_ref()?;
        let raw = self.raw_positions_of(project);
        Some(project.distance_field_wire(raw.as_ref(), from.copied(), include_reference))
    }

    /// The gas reach field of a dive plan (`compute_gas_reach_field`, which
    /// the planner calls on every gas-input keystroke). The engine runs on
    /// the raw layout cached for `raw_revision` and on a copy of the project
    /// taken once per derived revision tuple, without holding the project lock;
    /// the last field per `gas_revision` is kept, so asking again with the
    /// same inputs costs nothing, and purely descriptive edits keep it warm.
    pub fn gas_reach_field(
        &self,
        origin: Option<&StationRef>,
        endpoint: Option<&StationRef>,
        waypoints: &[StationRef],
        segments: &[PlanSegment],
        diver: &Diver,
        cylinders: &[Cylinder],
        gas_config: &GasConfig,
        stage_drop_overrides: &[Option<StationRef>],
    ) -> Option<GasReachField> {
        // Every input, exactly (`Debug` tells -0.0, NaN and None apart).
        let key = format!(
            "{:?}",
            (
                origin,
                endpoint,
                waypoints,
                segments,
                diver,
                cylinders,
                gas_config,
                stage_drop_overrides,
            )
        );
        let (project, raw, gas_rev) = {
            let guard = self.project.lock().ok()?;
            let project = guard.as_ref()?;
            let gas_rev = self.current_gas_revision();
            let raw = self.raw_positions_of(project);
            let revs = self.current_derived_revisions();
            let mut cache = self
                .derived
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let entry = cache.get_or_insert_with(DerivedCache::default);
            if let Some((_, _, field)) = entry
                .gas
                .as_ref()
                .filter(|(rev, cached, _)| *rev == gas_rev && *cached == key)
            {
                return Some(field.clone());
            }
            let full_rev = self.current_revision();
            let snapshot = match entry.snapshot.as_ref().filter(|(r, _, _)| *r == revs) {
                Some((_, _, snap)) => Arc::clone(snap),
                None => {
                    let snap = Arc::new(project.clone());
                    entry.snapshot = Some((revs, full_rev, Arc::clone(&snap)));
                    snap
                }
            };
            (snapshot, raw, gas_rev)
        };
        let field = project.gas_reach_field_wire_with(
            &raw,
            origin,
            endpoint,
            waypoints,
            segments,
            diver,
            cylinders,
            gas_config,
            stage_drop_overrides,
        );
        let mut cache = self
            .derived
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if self.current_gas_revision() == gas_rev {
            let entry = cache.get_or_insert_with(DerivedCache::default);
            entry.gas = Some((gas_rev, key, field.clone()));
        }
        Some(field)
    }

    /// The ruler: the along-cave distance between two endpoints, on the
    /// adjusted layout (as 0.6.0).
    pub fn along_line_between(
        &self,
        a: RulerEndpoint,
        b: RulerEndpoint,
    ) -> Option<AlongLineResult> {
        let include_reference = self.get_config().gas.include_reference_legs;
        self.with_adjusted_positions(|project, _raw, adjusted| {
            project.along_line_wire(adjusted, &a, &b, include_reference)
        })
    }
}

/// Pending unreadable-shot-kind diagnostics for the open project.
#[derive(Debug)]
pub(super) struct PendingUnrecognisedShotKinds {
    pub(super) loading_id: u64,
    pub(super) deferred: bool,
    pub(super) shots: Vec<crate::models::UnrecognisedShotKind>,
}

impl AppState {
    /// Record the shots a load found with an unreadable `kind` (#27), tagged
    /// with that load's `loading_id`. Called once per load.
    pub(crate) fn set_unrecognised_shot_kinds(
        &self,
        loading_id: u64,
        found: Vec<crate::models::UnrecognisedShotKind>,
    ) {
        let deferred = !self.edit_enabled();
        let mut guard = match self.unrecognised_shot_kinds.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        // Never let an OLDER load clobber a newer one's diagnostics. A cancelled
        // load runs on to its next checkpoint, so it can reach this line after
        // the project the user actually opened already stored its own.
        if guard
            .as_ref()
            .is_some_and(|seen| seen.loading_id > loading_id)
        {
            return;
        }
        *guard = Some(PendingUnrecognisedShotKinds {
            loading_id,
            deferred,
            shots: found,
        });
    }

    /// Record unrecognised shot kinds for an in-place SpeleoDB reload (which
    /// commits under the project lock with no `ProgressEmitter` loading id).
    pub(crate) fn set_reload_unrecognised_shot_kinds(
        &self,
        found: Vec<crate::models::UnrecognisedShotKind>,
    ) {
        let deferred = !self.edit_enabled();
        let mut guard = match self.unrecognised_shot_kinds.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        *guard = Some(PendingUnrecognisedShotKinds {
            loading_id: 0,
            deferred,
            shots: found,
        });
    }

    /// Clear any pending unrecognised-shot-kind prompt for the outgoing project
    /// without lowering the monotonic load id guard.
    pub(crate) fn clear_unrecognised_shot_kinds(&self) {
        let _ = self.take_deferred_and_clear_unrecognised_shot_kinds();
    }

    /// Clear pending unrecognised-shot-kind diagnostics for the outgoing project
    /// without lowering the monotonic load id guard, returning any shots still
    /// deferred because editing was never enabled.
    pub(crate) fn take_deferred_and_clear_unrecognised_shot_kinds(
        &self,
    ) -> Vec<crate::models::UnrecognisedShotKind> {
        let mut guard = match self.unrecognised_shot_kinds.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let Some(pending) = guard.as_mut() else {
            return Vec::new();
        };
        let deferred = std::mem::take(&mut pending.deferred);
        let shots = std::mem::take(&mut pending.shots);
        if deferred {
            shots
        } else {
            Vec::new()
        }
    }

    /// Retain unresolved deferred shot-kind diagnostics in
    /// `pending_download_notices` across a read-only close so reopening the
    /// exact same bytes and enabling editing still delivers the prompt.
    pub(super) fn restore_deferred_unrecognised_shot_kinds(
        &self,
        path: Option<PathBuf>,
        installed: Option<crate::persistence::stalx_v2::Fingerprint>,
        shots: Vec<crate::models::UnrecognisedShotKind>,
    ) {
        if shots.is_empty() {
            return;
        }
        let (Some(path), Some(installed)) = (path, installed) else {
            return;
        };
        let mut pending = self
            .pending_download_notices
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let existing_key = pending
            .keys()
            .find(|key| super::project_io::same_file(&path, key))
            .cloned();
        if let Some(key) = existing_key {
            if let Some(existing) = pending.get_mut(&key) {
                if existing.installed.same_content(&installed)
                    && existing.unrecognised_shot_kinds.is_empty()
                {
                    existing.unrecognised_shot_kinds = shots;
                }
            }
            return;
        }
        while pending.len() >= super::speleodb_cache_install::MAX_PENDING_DOWNLOAD_NOTICES {
            pending.pop_first();
        }
        pending.insert(
            path,
            super::speleodb_cache_install::PendingDownloadNotice {
                installed,
                notice: None,
                unrecognised_shot_kinds: shots,
            },
        );
    }

    /// Take the recorded set if it belongs to `loading_id` (or was deferred
    /// until editing became enabled), leaving the slot empty. While editing is
    /// blocked on a read-only SpeleoDB session, keep the list pending without
    /// draining it so acquiring the lock can surface it later.
    pub fn take_unrecognised_shot_kinds(
        &self,
        loading_id: u64,
    ) -> Vec<crate::models::UnrecognisedShotKind> {
        if !self.edit_enabled() {
            return Vec::new();
        }
        let mut guard = match self.unrecognised_shot_kinds.lock() {
            Ok(g) => g,
            Err(poisoned) => poisoned.into_inner(),
        };
        let matches = guard.as_ref().is_some_and(|pending| {
            pending.loading_id == loading_id || (loading_id == 0 && pending.deferred)
        });
        if !matches {
            return Vec::new();
        }
        guard
            .as_mut()
            .map(|pending| {
                pending.deferred = false;
                std::mem::take(&mut pending.shots)
            })
            .unwrap_or_default()
    }

    /// [#473] Record whether the just-committed project's history survived its load.
    ///
    /// Unconditional assignment, not a set-on-failure: see [`Self::history_discarded`]
    /// for why every commit must write it.
    pub fn set_history_discarded(&self, discarded: bool) {
        self.history_discarded.store(discarded, Ordering::SeqCst);
        self.history_from_earlier_version
            .store(false, Ordering::SeqCst);
    }

    /// Record what the history load of the just-committed project dropped, if
    /// anything: either reason raises the discarded-history banner, and an earlier
    /// version's history gets its own words there (it was not damaged, only written in
    /// the format before compact undo entries).
    pub fn note_history_dropped(&self, dropped: Option<HistoryDropped>) {
        let Some(reason) = dropped else {
            return;
        };
        self.history_discarded.store(true, Ordering::SeqCst);
        self.history_from_earlier_version
            .store(reason == HistoryDropped::EarlierVersion, Ordering::SeqCst);
    }

    /// Whether [`Self::history_discarded`]'s history was an earlier version's.
    pub fn history_discarded_from_earlier_version(&self) -> bool {
        self.history_discarded() && self.history_from_earlier_version.load(Ordering::SeqCst)
    }

    /// [#473] Whether the open project lost its edit history on load.
    ///
    /// A plain read rather than a take, unlike [`Self::take_unrecognised_shot_kinds`]:
    /// that one drives a one-shot prompt the user answers, this one describes an ongoing
    /// condition (docs/notifications.md: banner-class), so re-asking must keep returning
    /// the same answer for as long as the project is open. Dismissal is the frontend's
    /// business, exactly as it is for the integrity banner.
    pub fn history_discarded(&self) -> bool {
        self.history_discarded.load(Ordering::SeqCst)
    }
}

#[cfg(test)]
impl AppState {
    /// Lock the project mutex and pass a mutable reference to the callback.
    /// Returns the callback's result, or an error if the lock fails or no project is open.
    /// Bumps the revision (whatever the callback did): a caller that only
    /// reads uses [`Self::with_project`]. Test-only: production edits go
    /// through the execute pipeline (`run_recorded`).
    pub(super) fn with_project_mut<F, R>(&self, f: F) -> R
    where
        F: FnOnce(&mut Project) -> R,
        R: FromProjectLockError,
    {
        let Ok(mut guard) = self.project.lock() else {
            return R::lock_failed();
        };
        let Some(project) = guard.as_mut() else {
            return R::no_project();
        };
        let result = f(project);
        self.bump_revision();
        result
    }
}
