//! Coalesced background persistence for per-project display settings.
//!
//! Display toggles update [`FileState::extras.local.display`] immediately in
//! memory (guaranteeing last-toggle-wins and instant readback), then notify
//! this worker instead of rewriting and fsyncing the entire `.stalx` file on
//! the UI thread for every click.
//!
//! Lock-order guarantee (compile-time): the worker thread owns references ONLY
//! to `file_io_lock`, `file`, and its own `coord` mutex/condvar - never to
//! `AppState::project`, `command_lock`, or `undo_stack`. Deadlock against
//! `command_lock -> project -> file_io_lock -> file -> undo_stack` is therefore
//! impossible, and disk I/O runs while holding ONLY `file_io_lock` (leaving
//! `project` and `file` completely unblocked for edits, undo/redo, queries,
//! and further display toggles).

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

use crate::persistence::stalx_v2::{CachedV2, CachedWriteError, Guard};

use super::open_file::{read_unchanged, write_error, FileState, LocalSaveError, SavedV2};

/// Coalescing window after a display setting change before flushing to disk.
/// Long enough to batch rapid bursts (such as the Station IDs/Names exclusive
/// pair or clicking several view toggles in a row) into one atomic write, and
/// short enough that a toggle is durable promptly after the user stops clicking.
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
    /// the exact values already on disk before the coalescing timer elapsed.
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
    file_io_lock: Arc<Mutex<()>>,
    file: Arc<Mutex<FileState>>,
    worker: Mutex<Option<JoinHandle<()>>>,
}

impl DisplayPersistHandle {
    pub(super) fn new(file_io_lock: Arc<Mutex<()>>, file: Arc<Mutex<FileState>>) -> Self {
        Self {
            coord: Arc::new(DisplayPersistCoord::new(DEFAULT_DEBOUNCE, DEFAULT_MAX_WAIT)),
            file_io_lock,
            file,
            worker: Mutex::new(None),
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

    /// Flush any pending coalesced display settings to disk immediately,
    /// acquiring `file_io_lock` to serialize against any in-flight write.
    /// Returns immediately without taking `file_io_lock` when no display
    /// setting is unpersisted.
    pub(super) fn flush_now(&self) -> Result<(), LocalSaveError> {
        if !self.has_unpersisted_display() {
            return Ok(());
        }
        let io_guard = self
            .file_io_lock
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        self.flush_under_io_lock(&io_guard)
    }

    /// Best-effort flush bounded by `timeout`, for app-exit and update-restart
    /// hooks. Returns immediately when nothing is pending; otherwise runs the
    /// flush on a short-lived thread so stalled storage cannot hang shutdown.
    pub(super) fn flush_best_effort_bounded(&self, timeout: Duration) {
        if !self.has_unpersisted_display() {
            return;
        }
        let coord = Arc::clone(&self.coord);
        let file_io_lock = Arc::clone(&self.file_io_lock);
        let file = Arc::clone(&self.file);
        let (tx, rx) = std::sync::mpsc::channel();
        let spawned = std::thread::Builder::new()
            .name("display-settings-exit-flush".to_string())
            .spawn(move || {
                let io_guard = file_io_lock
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
                let result = flush_pending_display_locked(&file, &coord, true);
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

    fn has_unpersisted_display(&self) -> bool {
        let file = self
            .file
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        file.can_save_locally()
            && file.path.is_some()
            && file.display_seq > file.display_persisted_seq
    }

    /// Flush any pending coalesced display settings while the caller already
    /// holds `file_io_lock`. Explicit flushes retry even if an earlier
    /// background attempt hit a transient error or external modification.
    pub(super) fn flush_under_io_lock(
        &self,
        _io_guard: &MutexGuard<'_, ()>,
    ) -> Result<(), LocalSaveError> {
        self.clear_scheduled_work();
        flush_pending_display_locked(&self.file, &self.coord, true)
    }

    /// Clear any scheduled timer state without writing (used when an in-place
    /// file replacement already folded in-memory display settings into the new
    /// file bytes under `file_io_lock`).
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
                file.can_save_locally()
                    && file.path.is_some()
                    && file.display_seq > file.display_attempted_seq
            };
            if !pending {
                // Also wait until any active disk write releases `file_io_lock`.
                let _io = self
                    .file_io_lock
                    .lock()
                    .unwrap_or_else(std::sync::PoisonError::into_inner);
                let still_pending = {
                    let file = self
                        .file
                        .lock()
                        .unwrap_or_else(std::sync::PoisonError::into_inner);
                    file.can_save_locally()
                        && file.path.is_some()
                        && file.display_seq > file.display_attempted_seq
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
        let file_io_lock = Arc::clone(&self.file_io_lock);
        let file = Arc::clone(&self.file);
        match std::thread::Builder::new()
            .name("display-settings-writer".to_string())
            .spawn(move || worker_loop(&coord, &file_io_lock, &file))
        {
            Ok(handle) => {
                *slot = Some(handle);
                true
            }
            Err(error) => {
                tracing::warn!(
                    error = %error,
                    purpose = "spawn background display-settings persistence worker",
                    "Could not spawn display-settings writer thread; settings stay pending for next flush or save"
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

fn worker_loop(coord: &DisplayPersistCoord, file_io_lock: &Mutex<()>, file: &Mutex<FileState>) {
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
            let io_guard = file_io_lock
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            if let Err(error) = flush_pending_display_locked(file, coord, false) {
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

/// Flush all pending display-setting updates to disk while the caller holds
/// `file_io_lock`. Drops the `file` mutex across all disk I/O so edits and
/// further toggles never wait on fsync, and loops if another toggle arrives
/// while a write is in flight (last-toggle-wins).
///
/// When `retry_attempted` is `false` (background timer worker), toggles that
/// were already attempted and failed are skipped to avoid spinning on a
/// standing error (such as an external modification). When `retry_attempted`
/// is `true` (explicit `flush_now` / close / switch / exit), any toggle not
/// yet durably persisted (`display_seq > display_persisted_seq`) is retried
/// so transient errors recover and persistent refusals surface to the caller.
fn flush_pending_display_locked(
    file_mutex: &Mutex<FileState>,
    coord: &DisplayPersistCoord,
    retry_attempted: bool,
) -> Result<(), LocalSaveError> {
    loop {
        let snapshot = {
            let mut file = file_mutex
                .lock()
                .unwrap_or_else(std::sync::PoisonError::into_inner);
            let done_seq = if retry_attempted {
                file.display_persisted_seq
            } else {
                file.display_attempted_seq
            };
            if file.display_seq <= done_seq {
                return Ok(());
            }
            let (Some(path), true, Some(expected)) = (
                file.path.clone(),
                file.can_save_locally(),
                file.fingerprint.clone(),
            ) else {
                file.local_pending = true;
                return Ok(());
            };
            if file.extras.local.display == file.persisted_display && !file.local_pending {
                file.display_persisted_seq = file.display_seq;
                file.display_attempted_seq = file.display_seq;
                coord.skipped_unchanged.fetch_add(1, Ordering::Release);
                return Ok(());
            }
            let target_seq = file.display_seq;
            let session_id = file.session_id;
            let saved = file.saved_for(&expected);
            let extras = file.extras.clone();
            (session_id, path, expected, saved, extras, target_seq)
        };

        let (session_id, path, expected, saved, extras, target_seq) = snapshot;
        let cached = match saved {
            Some(saved) => saved
                .into_indexed()
                .map_err(|e| LocalSaveError::Encode(e.to_string())),
            None => read_unchanged(&path, &expected).and_then(|bytes| {
                CachedV2::parse(Arc::from(bytes)).map_err(|e| LocalSaveError::Encode(e.to_string()))
            }),
        };
        let written = cached.and_then(|cached| {
            cached
                .write_local_atomic(&path, &extras, true, Guard::Expect(&expected))
                .map_err(|e| match e {
                    CachedWriteError::Encode(err) => LocalSaveError::Encode(err.to_string()),
                    CachedWriteError::Write(err) => write_error(&err),
                })
        });

        let mut file = file_mutex
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if file.session_id != session_id || file.fingerprint.as_ref() != Some(&expected) {
            // The session moved or another writer replaced the file while we
            // were outside `file`; do not clobber the newer state.
            return Ok(());
        }
        match written {
            Ok((fingerprint, next_cached)) => {
                file.saved_bytes = Some((fingerprint.clone(), SavedV2::Indexed(next_cached)));
                file.fingerprint = Some(fingerprint);
                file.persisted_display = extras.local.display;
                file.display_persisted_seq = file.display_persisted_seq.max(target_seq);
                file.display_attempted_seq = file.display_attempted_seq.max(target_seq);
                if file.display_seq <= file.display_persisted_seq && !file.local_pending_asks {
                    file.local_pending = false;
                }
                coord.writes_completed.fetch_add(1, Ordering::Release);
                if file.display_seq <= file.display_attempted_seq {
                    return Ok(());
                }
            }
            Err(err) => {
                file.display_attempted_seq = file.display_attempted_seq.max(target_seq);
                file.local_pending = true;
                return Err(err);
            }
        }
    }
}
