#![expect(
    clippy::unwrap_used,
    clippy::expect_used,
    clippy::cast_precision_loss,
    clippy::print_stdout,
    reason = "benchmark and allocation-measurement regression suite"
)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use stalagmight_models::survey::{LineMeta, Project, StartAt};
use stalagmight_models::ShotData;
use stalagmight_persistence::persistence::stalx_v2::{
    check_unchanged, encode, encode_validated_with_layout, rewrite_local, write_atomic, CachedV2,
    Extras, Guard, Mode, ValidatedProject,
};

struct CountingAlloc;

thread_local! {
    static TRACK_THIS_THREAD: Cell<bool> = const { Cell::new(false) };
}
static ALLOC_BYTES: AtomicUsize = AtomicUsize::new(0);
static LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);
static PEAK_BYTES: AtomicUsize = AtomicUsize::new(0);
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
/// Serializes allocation-measuring tests within this integration test binary.
static MEASURE_LOCK: Mutex<()> = Mutex::new(());

#[global_allocator]
static GLOBAL: CountingAlloc = CountingAlloc;

#[inline]
fn is_tracking() -> bool {
    TRACK_THIS_THREAD.try_with(Cell::get).unwrap_or(false)
}

#[expect(
    unsafe_code,
    reason = "GlobalAlloc trait requires unsafe allocation methods"
)]
// SAFETY: delegates directly to `System` while updating atomic counters on the
// currently measured thread only.
unsafe impl GlobalAlloc for CountingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        // SAFETY: forwarded to System allocator with identical layout.
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() && is_tracking() {
            let size = layout.size();
            ALLOC_BYTES.fetch_add(size, Ordering::Relaxed);
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            let live = LIVE_BYTES.fetch_add(size, Ordering::Relaxed) + size;
            PEAK_BYTES.fetch_max(live, Ordering::Relaxed);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if is_tracking() {
            let size = layout.size();
            let _ = LIVE_BYTES.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
                Some(cur.saturating_sub(size))
            });
        }
        // SAFETY: forwarded to System allocator with identical pointer and layout.
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        // SAFETY: forwarded to System allocator with identical arguments.
        let new_ptr = unsafe { System.realloc(ptr, layout, new_size) };
        if !new_ptr.is_null() && is_tracking() {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            if new_size >= layout.size() {
                let delta = new_size - layout.size();
                ALLOC_BYTES.fetch_add(new_size, Ordering::Relaxed);
                let live = LIVE_BYTES.fetch_add(delta, Ordering::Relaxed) + delta;
                PEAK_BYTES.fetch_max(live, Ordering::Relaxed);
            } else {
                let shrink = layout.size() - new_size;
                let _ = LIVE_BYTES.fetch_update(Ordering::Relaxed, Ordering::Relaxed, |cur| {
                    Some(cur.saturating_sub(shrink))
                });
            }
        }
        new_ptr
    }
}

#[derive(Debug, Clone, Copy)]
struct AllocStats {
    total_bytes: usize,
    peak_live_bytes: usize,
    alloc_count: usize,
}

fn measure_alloc<R>(f: impl FnOnce() -> R) -> (R, AllocStats) {
    let _guard = MEASURE_LOCK.lock().unwrap();
    ALLOC_BYTES.store(0, Ordering::SeqCst);
    LIVE_BYTES.store(0, Ordering::SeqCst);
    PEAK_BYTES.store(0, Ordering::SeqCst);
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    TRACK_THIS_THREAD.with(|flag| flag.set(true));
    let out = f();
    TRACK_THIS_THREAD.with(|flag| flag.set(false));
    let stats = AllocStats {
        total_bytes: ALLOC_BYTES.load(Ordering::SeqCst),
        peak_live_bytes: PEAK_BYTES.load(Ordering::SeqCst),
        alloc_count: ALLOC_COUNT.load(Ordering::SeqCst),
    };
    (out, stats)
}

fn synthetic_project(shots_count: usize) -> Project {
    let mut p = Project::new("P2 Bench".to_string(), None);
    let shots_per_line = 100;
    let lines = shots_count / shots_per_line;
    let mut uuid = 0usize;
    for l in 0..lines {
        let shots: Vec<ShotData> = (0..shots_per_line)
            .map(|_| {
                let i = uuid;
                uuid += 1;
                ShotData {
                    uuid: Some(format!("00000000-0000-4000-8000-{i:012x}")),
                    length: 5.0,
                    azimuth_in: (i % 360) as f64,
                    azimuth_out: ((i + 180) % 360) as f64,
                    depth_in: 10.0 + (i % 20) as f64 * 0.25,
                    depth_out: 10.25 + (i % 20) as f64 * 0.25,
                    left: Some(2.0),
                    right: Some(2.5),
                    up: Some(3.0),
                    down: Some(1.5),
                    ..Default::default()
                }
            })
            .collect();
        let meta = LineMeta {
            name: Some(format!("Line {l}")),
            color: "#00aaff".to_string(),
            ..Default::default()
        };
        let start = if l == 0 {
            StartAt::New
        } else {
            let prev_end = p.lines()[l - 1].shots.last().unwrap().to;
            StartAt::Station(prev_end)
        };
        p.add_line(meta, start, shots).unwrap();
    }
    let ids: Vec<_> = p.stations.keys().copied().collect();
    for id in ids {
        p.station_mut(id).unwrap().name = format!("S{id}");
    }
    let first = p.lines()[0].start;
    p.set_placement(first, 0.0, 0.0).unwrap();
    let violations = p.validate();
    assert!(violations.is_empty(), "{violations:?}");
    p
}

fn median_ms(mut samples: Vec<Duration>) -> f64 {
    samples.sort();
    samples[samples.len() / 2].as_secs_f64() * 1e3
}

/// Regression test (#844 P2): guard verification must stream-hash with bounded
/// constant memory rather than buffering the entire `.stalx` file on the heap.
#[test]
fn guard_check_uses_bounded_heap_memory() {
    let dir = tempfile::tempdir().unwrap();
    let project = synthetic_project(3_000);
    let bytes = encode(&project, &Extras::default(), Mode::Normal).unwrap();
    assert!(bytes.len() > 256 * 1024, "expected >256 KiB test file");
    let path = dir.path().join("guard-bounded.stalx");
    let fp = write_atomic(&path, &bytes, Guard::Absent).unwrap();

    let ((), stats) = measure_alloc(|| check_unchanged(&path, &fp).unwrap());
    assert!(
        stats.total_bytes < 4 * 1024 && stats.peak_live_bytes < 4 * 1024,
        "check_unchanged must not buffer the file on the heap (file={} bytes, alloc={stats:?})",
        bytes.len()
    );
}

/// Regression test (#844 P2): cached local rewrites must touch only the small
/// header/local slices and never copy or re-parse the survey body.
#[test]
fn cached_local_rewrite_does_not_copy_survey_body() {
    let dir = tempfile::tempdir().unwrap();
    let project = synthetic_project(3_000);
    let mut extras = Extras::default();
    extras
        .local
        .display
        .insert("showGrid".to_string(), "false".to_string());
    let validated = ValidatedProject::validate(&project).unwrap();
    let (bytes, _, layout) =
        encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
    let file_len = bytes.len();
    assert!(file_len > 256 * 1024);

    let path = dir.path().join("cached-local.stalx");
    let fp = write_atomic(&path, &bytes, Guard::Absent).unwrap();
    let cached = CachedV2::from_encoded(Arc::from(bytes), layout);

    extras
        .local
        .display
        .insert("showGrid".to_string(), "true".to_string());
    let (next, prep_stats) = measure_alloc(|| cached.with_local(&extras, true).unwrap());
    assert!(
        prep_stats.total_bytes < 16 * 1024 && prep_stats.peak_live_bytes < 16 * 1024,
        "CachedV2::with_local must be O(header), not O(body) (file={file_len}, stats={prep_stats:?})"
    );

    let (fp2, write_stats) = measure_alloc(|| next.write_atomic(&path, Guard::Expect(&fp)).unwrap());
    assert!(!fp2.same_content(&fp));
    // BufWriter allocates at most 32 KiB + small path/slice Vec overhead.
    assert!(
        write_stats.peak_live_bytes < 64 * 1024,
        "CachedV2::write_atomic must stream with bounded memory (file={file_len}, stats={write_stats:?})"
    );
}

/// Regression test (#844 P2): single-buffer validated encoding must not double
/// the survey output buffer (eliminating the old `head` + `body` copy).
#[test]
fn encode_validated_uses_single_output_buffer() {
    let project = synthetic_project(3_000);
    let extras = Extras::default();
    let validated = ValidatedProject::validate(&project).unwrap();
    let ((bytes, _, _), stats) =
        measure_alloc(|| encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap());
    assert!(
        stats.total_bytes < bytes.len() * 2,
        "encode_validated should allocate a single output buffer without copying body (file={}, stats={stats:?})",
        bytes.len()
    );
    assert!(
        stats.peak_live_bytes < bytes.len() * 2,
        "peak live bytes should stay under 2x output size (file={}, stats={stats:?})",
        bytes.len()
    );
}

#[test]
#[ignore = "P2 benchmark: run on demand in release"]
fn p2_persistence_bench() {
    let dir = tempfile::tempdir().unwrap();
    println!("| shots | file_bytes | encode_ms | encode_val_ms | encode_val_alloc | encode_val_peak | guard_ms | guard_alloc | cached_rewrite_us | cached_rewrite_alloc | cached_write_ms | legacy_rewrite_ms |");
    println!("|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (shots, reps) in [(500, 15), (3_000, 11), (12_000, 9), (50_000, 5)] {
        let project = synthetic_project(shots);
        let mut extras = Extras::default();
        extras
            .local
            .display
            .insert("showGrid".to_string(), "false".to_string());

        let validated = ValidatedProject::validate(&project).unwrap();
        let ((bytes, _, layout), encode_val_alloc) =
            measure_alloc(|| encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap());
        let encode_ms = median_ms(
            (0..reps)
                .map(|_| {
                    let t = Instant::now();
                    let _ = encode(&project, &extras, Mode::Normal).unwrap();
                    t.elapsed()
                })
                .collect(),
        );
        let encode_val_ms = median_ms(
            (0..reps)
                .map(|_| {
                    let t = Instant::now();
                    let _ =
                        encode_validated_with_layout(validated, &extras, Mode::Normal).unwrap();
                    t.elapsed()
                })
                .collect(),
        );

        let path = dir.path().join(format!("p2-{shots}.stalx"));
        let mut fp = write_atomic(&path, &bytes, Guard::Overwrite).unwrap();

        let ((), guard_alloc) = measure_alloc(|| check_unchanged(&path, &fp).unwrap());
        let guard_ms = median_ms(
            (0..reps)
                .map(|_| {
                    let t = Instant::now();
                    check_unchanged(&path, &fp).unwrap();
                    t.elapsed()
                })
                .collect(),
        );

        let mut cached = CachedV2::from_encoded(Arc::from(bytes.clone()), layout);
        extras
            .local
            .display
            .insert("showGrid".to_string(), "true".to_string());
        let (_, cached_rewrite_alloc) = measure_alloc(|| cached.with_local(&extras, true).unwrap());
        let cached_rewrite_us = median_ms(
            (0..reps * 5)
                .map(|_| {
                    let t = Instant::now();
                    let _ = cached.with_local(&extras, true).unwrap();
                    t.elapsed()
                })
                .collect(),
        ) * 1e3;
        let legacy_rewrite_ms = median_ms(
            (0..reps)
                .map(|_| {
                    let t = Instant::now();
                    let _ = rewrite_local(&bytes, &extras).unwrap();
                    t.elapsed()
                })
                .collect(),
        );

        let cached_write_ms = median_ms(
            (0..reps)
                .map(|i| {
                    extras.local.display.insert(
                        "showGrid".to_string(),
                        if i % 2 == 0 { "true" } else { "false" }.to_string(),
                    );
                    let t = Instant::now();
                    let (next_fp, next_cached) = cached
                        .write_local_atomic(&path, &extras, true, Guard::Expect(&fp))
                        .unwrap();
                    let elapsed = t.elapsed();
                    fp = next_fp;
                    cached = next_cached;
                    elapsed
                })
                .collect(),
        );

        println!(
            "| {shots} | {} | {encode_ms:.2} | {encode_val_ms:.2} | {} | {} | {guard_ms:.2} | {} | {cached_rewrite_us:.1} | {} | {cached_write_ms:.2} | {legacy_rewrite_ms:.2} |",
            bytes.len(),
            encode_val_alloc.total_bytes,
            encode_val_alloc.peak_live_bytes,
            guard_alloc.total_bytes,
            cached_rewrite_alloc.total_bytes,
        );
        let _ = encode_val_alloc.alloc_count;
    }
}
