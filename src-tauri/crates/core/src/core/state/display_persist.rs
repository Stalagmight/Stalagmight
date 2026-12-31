//! Coalesced background persistence for per-project display settings.
//!
//! Display toggles update [`FileState::display_settings`] immediately in
//! memory (guaranteeing last-toggle-wins and instant readback), then notify
//! this worker to write the per-project preferences JSON under the app's local
//! data directory ([`super::display_store::DisplayStore`]). The `.stalx`
//! survey file is never touched or locked by display toggles.
//!
//! Lock-order guarantee (compile-time): the worker thread owns references ONLY
//! to `store_io_lock`, `store`, `file`, and its own `coord` mutex/condvar -
//! never to `AppState::project`, `command_lock`, `file_io_lock`, or
//! `undo_stack`. Deadlock against
//! `command_lock -> project -> file_io_lock -> store_io_lock -> file -> undo_stack`
//! is therefore impossible, and disk I/O runs while holding ONLY
//! `store_io_lock`.

use std::collections::BTreeMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use super::display_store::{DisplayKeys, DisplayStore, DisplayWrite};
use super::open_file::FileState;

/// Coalescing window after a display setting change before flushing to disk.
const DEFAULT_DEBOUNCE: Duration = Duration::from_millis(120);

/// Maximum wait from the first un-flushed toggle in a continuous burst before
/// forcing a write so sustained toggling still becomes durable periodically.
const DEFAULT_MAX_WAIT: Duration = Duration::from_millis(400);

struct CoordState {
    debounce: Duration,
    max_wait: Duration,
    has_work: bool,
    flush_now: bool,
    shutdown: bool,
    first_pending_at: Option<Instant>,
    deadline: Option<Instant>,
}

struct DisplayPersistCoord {
    state: Mutex<CoordState>,
    cv: Condvar,
    /// Number of atomic disk writes completed by this coordinator.
    writes_completed: AtomicU64,
    /// Number of pending flushes skipped because display settings returned to
    /// the exact values already stored before the coalescing timer elapsed.
    skipped_unchanged: AtomicU64,
}

impl DisplayPersistCoord {
    fn new(debounce: Duration, max_wait: Duration) -> Self {
        Self {
            state: Mutex::new(CoordState {
                debounce,
                max_wait,
                has_work: false,
                flush_now: false,
                shutdown: false,
                first_pending_at: None,
                deadline: None,
            }),
            cv: Condvar::new(),
            writes_completed: AtomicU64::new(0),
            skipped_unchanged: AtomicU64::new(0),
        }
    }
}

/// Owned by [`super::AppState`]; lazily spawns a single background writer
/// thread on the first coalesced display-setting update and cleanly flushes
/// and joins it on drop.
pub(super) struct DisplayPersistHandle {
    coord: Arc<DisplayPersistCoord>,
    store_io_lock: Arc<Mutex<()>>,
    store: Arc<DisplayStore>,
    file: Arc<Mutex<FileState>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl DisplayPersistHandle {
    pub(super) fn new(store: Arc<DisplayStore>, file: Arc<Mutex<FileState>>) -> Self {
        Self {
            coord: Arc::new(DisplayPersistCoord::new(DEFAULT_DEBOUNCE, DEFAULT_MAX_WAIT)),
            store_io_lock: Arc::new(Mutex::new(())),
            store,
            file,
            worker: Mutex::new(None),
        }
    }

    /// Resolve preferences during a read without seeding a project that may
    /// still fail to open or upgrade.
    pub(super) fn load_for_file(
        &self,
        file: &mut FileState,
        keys: DisplayKeys,
        legacy: &BTreeMap<String, String>,
    ) {
        let (display, needs_seed) = self.store.load_with_legacy_fallback(&keys, legacy);
        file.display_keys = keys;
        file.persisted_display = display.clone();
        file.display_settings = display;
        file.display_needs_seed = needs_seed;
    }

    /// Commit a legacy fallback or path promotion only on a writable open
    /// or after a successful rewrite of a closed file.
    pub(super) fn seed_if_needed(&self, file: &mut FileState) {
        if !file.display_needs_seed || file.extras.read_only.is_some() {
            return;
        }
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.seed_locked(file);
    }

    fn seed_locked(&self, file: &mut FileState) {
        match self.store.save(&file.display_keys, &file.display_settings) {
            Ok(true) => file.display_needs_seed = false,
            Ok(false) => {}
            Err(error) => tracing::warn!(%error, "Could not seed the display settings store"),
        }
    }

    /// Retry an open file's migration before a rewrite can remove the fallback.
    /// The caller holds the project and file I/O locks, never the file mutex.
    pub(super) fn retry_seed(&self) {
        let pending = {
            let file = self
                .file
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            file.display_needs_seed && file.extras.read_only.is_none()
        };
        if pending {
            let _io = self
                .store_io_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) = flush_pending_display_locked(
                &self.file,
                &self.store,
                &self.coord,
                Flush::BeforeRewrite,
            ) {
                tracing::warn!(%error, "Could not seed the display settings store");
            }
        }
    }

    /// Keep the worker out of the seed/flush window. The caller installs
    /// the new session under the returned guard, so no toggle can slip
    /// between the last sequence check and the switch.
    pub(super) fn lock_for_switch(
        &self,
        incoming: &mut FileState,
    ) -> std::sync::MutexGuard<'_, FileState> {
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.clear_scheduled_work();
        let current = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let same = !current.display_keys.is_empty()
            && current.display_keys.primary() == incoming.display_keys.primary();
        let seq = current.display_seq;
        drop(current);
        if (!same || seq == 0) && incoming.display_needs_seed && incoming.extras.read_only.is_none()
        {
            self.seed_locked(incoming);
        }
        let current = self.lock_after_flush(seq);
        if same && current.display_seq > 0 {
            incoming.display_settings = current.display_settings.clone();
            incoming.persisted_display = current.persisted_display.clone();
            incoming.display_needs_seed = current.display_needs_seed;
            incoming.display_seq = current.display_seq;
            incoming.display_persisted_seq = current.display_persisted_seq;
            incoming.display_attempted_seq = current.display_attempted_seq;
        }
        current
    }

    /// Save As needs the last outgoing toggle in both copies. Keep the file
    /// locked from the final sequence check through assignment of the new key.
    pub(super) fn lock_for_rekey(&self) -> std::sync::MutexGuard<'_, FileState> {
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.clear_scheduled_work();
        let seq = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .display_seq;
        self.lock_after_flush(seq)
    }

    fn lock_after_flush(&self, mut seq: u64) -> std::sync::MutexGuard<'_, FileState> {
        loop {
            let flushed = flush_pending_display_locked(
                &self.file,
                &self.store,
                &self.coord,
                Flush::Foreground,
            );
            if let Err(error) = flushed {
                tracing::warn!(%error, "Could not flush display settings before switching projects");
            }
            let current = self
                .file
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if current.display_seq <= seq || current.display_seq <= current.display_persisted_seq {
                return current;
            }
            seq = current.display_seq;
        }
    }

    /// Serialize foreground writes with the worker. Callers must release the
    /// file mutex first, since the worker takes it under the store lock.
    pub(super) fn save_under_lock(
        &self,
        keys: &DisplayKeys,
        display: &BTreeMap<String, String>,
    ) -> Result<(), String> {
        let _io_guard = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.store.save(keys, display).map(|_| ())
    }

    /// Only after installing a repair can its new id supersede a path
    /// fallback. A Section renumber alone leaves unrelated preferences intact.
    pub(super) fn reset_after_repair(
        &self,
        keys: &DisplayKeys,
        new_identity: bool,
    ) -> Result<(), String> {
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let mut display = BTreeMap::new();
        if new_identity {
            if !self.store.has_path_fallback(keys) {
                return Ok(());
            }
        } else {
            (display, _) = self.store.load_with_legacy_fallback(keys, &display);
            if display.remove("hiddenSections").is_none() {
                return Ok(());
            }
        }
        self.store.save(keys, &display).map(|_| ())
    }

    /// Reuse an existing target view when a download names a different
    /// project. Only a replacement of the same open id owns that view.
    /// Return the existing view, if any, and whether the store is up to date.
    pub(super) fn save_cache_display(
        &self,
        keys: &DisplayKeys,
        display: &BTreeMap<String, String>,
        same_open_id: bool,
    ) -> (Option<BTreeMap<String, String>>, DisplayWrite) {
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if !same_open_id {
            if let Some(existing) = self.store.load_primary(keys) {
                return (Some(existing), DisplayWrite::Persisted);
            }
        }
        if display.is_empty() && !self.store.has_path_fallback(keys) {
            return (None, DisplayWrite::Persisted);
        }
        let written = self.store.save_primary(keys, display).unwrap_or_else(|error| {
            tracing::warn!(%error, "Could not preserve display settings across SpeleoDB download");
            DisplayWrite::Unavailable
        });
        (None, written)
    }

    pub(super) fn finish_cache_display(
        &self,
        keys: &DisplayKeys,
        written: &DisplayWrite,
        installed: bool,
    ) {
        let _io = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if installed {
            if written.persisted() {
                self.store.retire_path(keys);
            }
        } else if let DisplayWrite::Created(fingerprint) = written {
            self.store.rollback_created(keys, fingerprint);
        }
    }

    /// Schedule a coalesced background flush of pending display settings.
    /// Returns `false` if the background writer thread could not be spawned.
    pub(super) fn schedule(&self) -> bool {
        if !self.ensure_worker() {
            return false;
        }
        let mut state = self
            .coord
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        let now = Instant::now();
        let first = *state.first_pending_at.get_or_insert(now);
        let max_deadline = first + state.max_wait;
        state.deadline = Some((now + state.debounce).min(max_deadline));
        state.has_work = true;
        self.coord.cv.notify_one();
        true
    }

    /// Flush any pending coalesced display settings to the app-data store
    /// immediately. Returns immediately without taking `store_io_lock` when no
    /// display setting is unpersisted.
    pub(super) fn flush_now(&self) -> Result<(), String> {
        if !self.has_unpersisted_display() {
            return Ok(());
        }
        let _io_guard = self
            .store_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.clear_scheduled_work();
        flush_pending_display_locked(&self.file, &self.store, &self.coord, Flush::Foreground)
    }

    /// Best-effort flush bounded by `timeout`, for app-exit and update-restart
    /// hooks. Returns immediately when nothing is pending; otherwise runs the
    /// flush on a short-lived thread so stalled storage cannot hang shutdown.
    pub(super) fn flush_best_effort_bounded(&self, timeout: Duration) {
        if !self.has_unpersisted_display() {
            return;
        }
        let coord = Arc::clone(&self.coord);
        let store_io_lock = Arc::clone(&self.store_io_lock);
        let store = Arc::clone(&self.store);
        let file = Arc::clone(&self.file);
        let (tx, rx) = std::sync::mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("display-settings-exit-flush".to_string())
            .spawn(move || {
                let io_guard = store_io_lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                {
                    let mut state = coord
                        .state
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    state.has_work = false;
                    state.deadline = None;
                    state.first_pending_at = None;
                }
                let result = flush_pending_display_locked(&file, &store, &coord, Flush::Foreground);
                drop(io_guard);
                let _ = tx.send(result);
            });
        match spawned {
            Ok(_) => match rx.recv_timeout(timeout) {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    tracing::warn!(
                        error = %error,
                        purpose = "flush pending display settings before exiting",
                        "Could not flush pending display settings before exit"
                    );
                }
                Err(_) => {
                    tracing::warn!(
                        timeout_ms = timeout.as_millis(),
                        purpose = "flush pending display settings before exiting",
                        "Timed out waiting for display settings flush before exit"
                    );
                }
            },
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    purpose = "spawn bounded exit display flush thread",
                    "Could not spawn bounded exit display flush thread"
                );
            }
        }
    }

    pub(super) fn has_unpersisted_display(&self) -> bool {
        let file = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        !file.display_keys.is_empty() && file.display_seq > file.display_persisted_seq
    }

    /// Clear any scheduled timer state without writing.
    pub(super) fn clear_scheduled_work(&self) {
        let mut state = self
            .coord
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.has_work = false;
        state.deadline = None;
        state.first_pending_at = None;
    }

    /// Configure the coalescing timings (tests only).
    #[cfg(test)]
    pub(super) fn set_timings_for_test(&self, debounce: Duration, max_wait: Duration) {
        let mut state = self
            .coord
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        state.debounce = debounce;
        state.max_wait = max_wait;
    }

    /// Counters for tests and benchmarks: `(disk_writes, skipped_unchanged)`.
    #[cfg(test)]
    pub(super) fn stats(&self) -> (u64, u64) {
        (
            self.coord.writes_completed.load(Ordering::Acquire),
            self.coord.skipped_unchanged.load(Ordering::Acquire),
        )
    }

    /// Wait until all currently scheduled display writes have been attempted
    /// by the worker (tests only).
    #[cfg(test)]
    pub(super) fn wait_idle_for_test(&self, timeout: Duration) -> bool {
        let deadline = Instant::now() + timeout;
        loop {
            let pending = {
                let file = self
                    .file
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                !file.display_keys.is_empty() && file.display_seq > file.display_attempted_seq
            };
            if !pending {
                // Also wait until any active disk write releases `store_io_lock`.
                let _io = self
                    .store_io_lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let still_pending = {
                    let file = self
                        .file
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    !file.display_keys.is_empty() && file.display_seq > file.display_attempted_seq
                };
                if !still_pending {
                    return true;
                }
            }
            if Instant::now() >= deadline {
                return false;
            }
            std::thread::sleep(Duration::from_millis(5));
        }
    }

    fn ensure_worker(&self) -> bool {
        let mut slot = self
            .worker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some(handle) = slot.as_ref() {
            if !handle.is_finished() {
                return true;
            }
        }
        if let Some(finished) = slot.take() {
            let _ = finished.join();
        }
        let shutting_down = self
            .coord
            .state
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .shutdown;
        if shutting_down {
            return false;
        }
        let coord = Arc::clone(&self.coord);
        let store_io_lock = Arc::clone(&self.store_io_lock);
        let store = Arc::clone(&self.store);
        let file = Arc::clone(&self.file);
        match std::thread::Builder::new()
            .name("display-settings-writer".to_string())
            .spawn(move || worker_loop(&coord, &store_io_lock, &store, &file))
        {
            Ok(handle) => {
                *slot = Some(handle);
                true
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    purpose = "spawn background display-settings persistence worker",
                    "Could not spawn display-settings writer thread; settings stay pending for next flush"
                );
                false
            }
        }
    }
}

impl Drop for DisplayPersistHandle {
    fn drop(&mut self) {
        {
            let mut state = self
                .coord
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.shutdown = true;
            state.flush_now = true;
            self.coord.cv.notify_all();
        }
        let handle = self
            .worker
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .take();
        if let Some(handle) = handle {
            let _ = handle.join();
        }
    }
}

#[cfg(test)]
#[expect(
    clippy::unwrap_used,
    reason = "unit test asserts foreground write ordering"
)]
#[test]
fn foreground_saves_wait_for_the_worker_store_lock() {
    use std::sync::mpsc::{channel, RecvTimeoutError};

    let dir = tempfile::tempdir().unwrap();
    let store = Arc::new(DisplayStore::new());
    store.set_dir_for_test(Some(dir.path().to_owned()));
    let handle = DisplayPersistHandle::new(Arc::clone(&store), Arc::default());
    let keys = DisplayKeys::for_project(Some("test"), None);
    let settings = BTreeMap::from([("grid".to_string(), "false".to_string())]);
    let (started, ready) = channel();
    let (done, result) = channel();
    std::thread::scope(|scope| {
        let guard = handle.store_io_lock.lock().unwrap();
        scope.spawn(|| {
            started.send(()).unwrap();
            done.send(handle.save_under_lock(&keys, &settings)).unwrap();
        });
        ready.recv().unwrap();
        let blocked = result.recv_timeout(Duration::from_millis(50));
        drop(guard);
        assert_eq!(blocked, Err(RecvTimeoutError::Timeout));
        result.recv().unwrap().unwrap();
    });
    assert_eq!(store.load(&keys), Some(settings));
}

fn worker_loop(
    coord: &DisplayPersistCoord,
    store_io_lock: &Mutex<()>,
    store: &DisplayStore,
    file: &Mutex<FileState>,
) {
    loop {
        let should_flush = {
            let mut state = coord
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            loop {
                if state.shutdown {
                    break state.has_work;
                }
                if state.flush_now && state.has_work {
                    break true;
                }
                if state.has_work {
                    if let Some(deadline) = state.deadline {
                        let now = Instant::now();
                        if now >= deadline {
                            break true;
                        }
                        let (guard, _) = coord
                            .cv
                            .wait_timeout(state, deadline.saturating_duration_since(now))
                            .unwrap_or_else(std::sync::PoisonError::into_inner);
                        state = guard;
                        continue;
                    }
                    break true;
                }
                state = coord
                    .cv
                    .wait(state)
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
            }
        };

        if should_flush {
            {
                let mut state = coord
                    .state
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                state.has_work = false;
                state.flush_now = false;
                state.deadline = None;
                state.first_pending_at = None;
            }
            let io_guard = store_io_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) = flush_pending_display_locked(file, store, coord, Flush::Background)
            {
                tracing::warn!(
                    error = %error,
                    purpose = "persist coalesced display settings",
                    "Background display-settings save failed; settings remain in memory"
                );
            }
            drop(io_guard);
        }

        let done = {
            let state = coord
                .state
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            state.shutdown && !state.has_work
        };
        if done {
            break;
        }
    }
}

enum Flush {
    /// Attempt each toggle sequence once.
    Background,
    /// Retry a failed toggle write.
    Foreground,
    /// Retry a seed even when the user made no changes.
    BeforeRewrite,
}

/// Flush all pending display-setting updates to [`DisplayStore`] while the
/// caller holds `store_io_lock`. Drops the `file` mutex across all disk I/O so
/// edits and further toggles never wait on fsync, and loops if another toggle
/// arrives while a write is in flight (last-toggle-wins).
fn flush_pending_display_locked(
    file_mutex: &Mutex<FileState>,
    store: &DisplayStore,
    coord: &DisplayPersistCoord,
    reason: Flush,
) -> Result<(), String> {
    loop {
        let snapshot = {
            let mut file = file_mutex
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let done_seq = match reason {
                Flush::Background => file.display_attempted_seq,
                Flush::Foreground | Flush::BeforeRewrite => file.display_persisted_seq,
            };
            let seed = file.display_needs_seed && file.extras.read_only.is_none();
            if file.display_seq <= done_seq && !(seed && matches!(reason, Flush::BeforeRewrite)) {
                return Ok(());
            }
            if file.display_keys.is_empty() {
                return Ok(());
            }
            if !seed && file.display_settings == file.persisted_display {
                file.display_persisted_seq = file.display_seq;
                file.display_attempted_seq = file.display_seq;
                coord.skipped_unchanged.fetch_add(1, Ordering::Release);
                return Ok(());
            }
            let target_seq = file.display_seq;
            let session_id = file.session_id;
            let keys = file.display_keys.clone();
            let display = file.display_settings.clone();
            (session_id, keys, display, target_seq)
        };

        let (session_id, keys, display, target_seq) = snapshot;
        let written = store.save(&keys, &display);

        let mut file = file_mutex
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if file.session_id != session_id || file.display_keys != keys {
            return Ok(());
        }
        match written {
            Ok(false) => {
                file.display_attempted_seq = file.display_attempted_seq.max(target_seq);
                return Ok(());
            }
            Ok(true) => {
                file.display_needs_seed = false;
                file.persisted_display = display;
                file.display_persisted_seq = file.display_persisted_seq.max(target_seq);
                file.display_attempted_seq = file.display_attempted_seq.max(target_seq);
                coord.writes_completed.fetch_add(1, Ordering::Release);
                if file.display_seq <= file.display_attempted_seq {
                    return Ok(());
                }
            }
            Err(err) => {
                file.display_attempted_seq = file.display_attempted_seq.max(target_seq);
                return Err(err);
            }
        }
    }
}
