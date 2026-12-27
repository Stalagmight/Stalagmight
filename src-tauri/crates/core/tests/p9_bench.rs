//! Reproducible benchmark across history recording/snapshotting, local undo
//! byte retention, borrowed read-only previews (500 / 3,000 / 12,000 shots),
//! and streaming sniff/fingerprint disk-guard checks.
//!
//! Uses a tracking global allocator to report exact allocation counts, total
//! allocated bytes, and peak live heap bytes alongside release wall-clock times.
//!
//! Run with:
//! ```text
//! cargo test --manifest-path src-tauri/Cargo.toml --release -p stalagmight-core --test p9_bench -- --ignored --nocapture --test-threads=1
//! ```

#![expect(
    clippy::unwrap_used,
    clippy::panic,
    clippy::print_stdout,
    reason = "ignored benchmark binary reporting measurements to stdout"
)]

use std::alloc::{GlobalAlloc, Layout, System};
use std::io::Write as _;
use std::sync::atomic::{AtomicBool, AtomicIsize, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use chrono::Utc;
use stalagmight_core::core::state::AppState;
use stalagmight_core::core::undo::{UndoEntry, UndoStack};
use stalagmight_core::core::Command;
use stalagmight_models::survey::changeset::{
    capture, testkit, HistoryEntry, HistoryRefs, RecordedPreview,
};
use stalagmight_models::ShotUpdates;
use stalagmight_persistence::persistence::stalx_v2::{
    self, check_unchanged, encode, open_sniffed, read_v2_or_sniff, Extras, Fingerprint, Mode,
    OpenedFile, SniffedRead, MAX_PROJECT_FILE_BYTES, SQLITE_MAGIC,
};
use tempfile::TempDir;

struct TrackingAlloc;

static TRACKING: AtomicBool = AtomicBool::new(false);
static ALLOC_COUNT: AtomicUsize = AtomicUsize::new(0);
static ALLOC_BYTES: AtomicUsize = AtomicUsize::new(0);
static LIVE_BYTES: AtomicIsize = AtomicIsize::new(0);
static PEAK_LIVE_BYTES: AtomicUsize = AtomicUsize::new(0);

#[global_allocator]
static GLOBAL: TrackingAlloc = TrackingAlloc;

fn record_live_delta(delta: isize) {
    let live = LIVE_BYTES.fetch_add(delta, Ordering::Relaxed) + delta;
    if live > 0 {
        PEAK_LIVE_BYTES.fetch_max(live as usize, Ordering::Relaxed);
    }
}

#[expect(unsafe_code, reason = "GlobalAlloc trait requires unsafe methods")]
unsafe impl GlobalAlloc for TrackingAlloc {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() && TRACKING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            ALLOC_BYTES.fetch_add(layout.size(), Ordering::Relaxed);
            record_live_delta(layout.size() as isize);
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        if TRACKING.load(Ordering::Relaxed) {
            record_live_delta(-(layout.size() as isize));
        }
        unsafe { System.dealloc(ptr, layout) };
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let out = unsafe { System.realloc(ptr, layout, new_size) };
        if !out.is_null() && TRACKING.load(Ordering::Relaxed) {
            ALLOC_COUNT.fetch_add(1, Ordering::Relaxed);
            if new_size > layout.size() {
                let delta = new_size - layout.size();
                ALLOC_BYTES.fetch_add(delta, Ordering::Relaxed);
                record_live_delta(delta as isize);
            } else {
                record_live_delta(-((layout.size() - new_size) as isize));
            }
        }
        out
    }
}

#[derive(Debug, Clone, Copy)]
struct AllocStats {
    allocs: usize,
    total_bytes: usize,
    peak_live_bytes: usize,
}

fn measure_allocs_value<T>(f: impl FnOnce() -> T) -> (T, AllocStats) {
    ALLOC_COUNT.store(0, Ordering::SeqCst);
    ALLOC_BYTES.store(0, Ordering::SeqCst);
    LIVE_BYTES.store(0, Ordering::SeqCst);
    PEAK_LIVE_BYTES.store(0, Ordering::SeqCst);
    TRACKING.store(true, Ordering::SeqCst);
    let value = f();
    TRACKING.store(false, Ordering::SeqCst);
    let stats = AllocStats {
        allocs: ALLOC_COUNT.load(Ordering::SeqCst),
        total_bytes: ALLOC_BYTES.load(Ordering::SeqCst),
        peak_live_bytes: PEAK_LIVE_BYTES.load(Ordering::SeqCst),
    };
    (value, stats)
}

fn measure_allocs(f: impl FnOnce()) -> AllocStats {
    measure_allocs_value(f).1
}

fn median_us(reps: usize, mut f: impl FnMut()) -> f64 {
    f();
    let mut times: Vec<Duration> = (0..reps)
        .map(|_| {
            let t = Instant::now();
            f();
            t.elapsed()
        })
        .collect();
    times.sort();
    times[times.len() / 2].as_secs_f64() * 1e6
}

fn small_history_entry() -> HistoryEntry {
    let gate = testkit::gate_survey(2, None);
    let before = gate.project;
    let mut after = before.clone();
    let line = after.lines()[0].id;
    let shot = after.lines()[0].shots[0].id;
    let _ = after.update_shot(
        line,
        shot,
        &ShotUpdates {
            comment: Some(Some("bench comment update".to_string())),
            ..ShotUpdates::default()
        },
    );
    HistoryEntry {
        timestamp: Utc::now(),
        kind: "update_shot".to_string(),
        label: "Update shot Line 1: 1 -> 2".to_string(),
        label_parts: Vec::new(),
        refs: HistoryRefs::default(),
        preview: RecordedPreview::default(),
        changes: capture(&before, &after),
    }
}

fn large_history_entry(lines: usize) -> HistoryEntry {
    // Importing a large synthetic multi-line survey yields a ~1 MiB history entry
    // (comparable to a large import / Add .stalx / large deletion).
    let gate = testkit::gate_survey(lines, None);
    let before = gate.project;
    let empty = stalagmight_models::survey::Project::new("Empty", None);
    HistoryEntry {
        timestamp: Utc::now(),
        kind: "import".to_string(),
        label: "Large synthetic import".to_string(),
        label_parts: Vec::new(),
        refs: HistoryRefs::default(),
        preview: RecordedPreview::default(),
        changes: capture(&empty, &before),
    }
}

#[test]
#[ignore = "bench: run on demand in release"]
fn bench_p9_all_paths() {
    // Isolate app directories inside a temporary directory so AppState::new()
    // and Command::OpenProject never read or write the developer's live config.
    let app_dir = TempDir::new().unwrap();
    stalagmight_models::app_dirs::init_paths(
        app_dir.path().join("data"),
        app_dir.path().join("config"),
        app_dir.path().join("cache"),
        Some(app_dir.path().join("docs")),
    );

    println!("=== P9 BENCHMARK (AFTER) ===");

    // -------------------------------------------------------------------------
    // 1. History recording (UndoEntry::new) & save snapshot (persisted_window)
    // -------------------------------------------------------------------------
    // 1a. Pure UndoEntry::new (pre-cloned outside timer/allocator so only
    // encoding/canonicalization is measured, not HistoryEntry::clone).
    let small = small_history_entry();
    let small_encoded_len = UndoEntry::new(small.clone()).unwrap().bytes();
    let small_100_us = median_us(15, || {
        for _ in 0..100 {
            let _ = std::hint::black_box(UndoEntry::new(small.clone()).unwrap());
        }
    });
    let small_batch: Vec<_> = (0..100).map(|_| small.clone()).collect();
    let (small_entries, small_100_alloc) = measure_allocs_value(|| {
        small_batch
            .into_iter()
            .map(|e| UndoEntry::new(e).unwrap())
            .collect::<Vec<_>>()
    });
    drop(std::hint::black_box(small_entries));

    // ~0.76 MiB entry (160 lines x 50 shots = 8,000 shots added in one changeset)
    let large = large_history_entry(160);
    let large_encoded_len = UndoEntry::new(large.clone()).unwrap().bytes();
    let large_1_pure_us = {
        let mut samples = Vec::with_capacity(11);
        for _ in 0..11 {
            let input = large.clone();
            let t = Instant::now();
            let e = std::hint::black_box(UndoEntry::new(input).unwrap());
            samples.push(t.elapsed());
            drop(e);
        }
        samples.sort();
        samples[samples.len() / 2].as_secs_f64() * 1e6
    };
    let large_input = large.clone();
    let (large_built, large_1_pure_alloc) =
        measure_allocs_value(|| UndoEntry::new(large_input).unwrap());
    drop(std::hint::black_box(large_built));
    // Also compare directly against the old encode_entry + RawJson::parse path
    // on the exact same entry for an apples-to-apples side-by-side ratio.
    let large_old_us = {
        let mut samples = Vec::with_capacity(11);
        for _ in 0..11 {
            let t = Instant::now();
            let text = stalagmight_models::survey::changeset::encode_entry(&large).unwrap();
            let raw = stalx_v2::RawJson::parse(&text).unwrap();
            samples.push(t.elapsed());
            let _ = std::hint::black_box(raw);
        }
        samples.sort();
        samples[samples.len() / 2].as_secs_f64() * 1e6
    };
    let large_old_alloc = measure_allocs(|| {
        let text = stalagmight_models::survey::changeset::encode_entry(&large).unwrap();
        let raw = stalx_v2::RawJson::parse(&text).unwrap();
        std::hint::black_box(raw);
    });

    // Save-time history snapshot (persisted_window) on 20 large entries
    let mut snap_stack = UndoStack::new_with_limit(100);
    for _ in 0..20 {
        snap_stack.record(large.clone()).unwrap();
    }
    let persisted_20_us = median_us(15, || {
        let _ = std::hint::black_box(snap_stack.persisted_window(None));
    });
    let persisted_20_alloc = measure_allocs(|| {
        let h = snap_stack.persisted_window(None);
        std::hint::black_box(h);
    });

    println!("\n[1] History recording & persisted_window:");
    println!(
        "  100x small UndoEntry::new ({small_encoded_len} B/entry): {:.2} ms | pure allocs={} total_alloc={} KiB peak_live={} KiB",
        small_100_us / 1e3,
        small_100_alloc.allocs,
        small_100_alloc.total_bytes / 1024,
        small_100_alloc.peak_live_bytes / 1024,
    );
    println!(
        "  1x large old encode+RawJson::parse ({:.2} MiB): {:.2} ms | allocs={} total_alloc={:.2} MiB peak_live={:.2} MiB",
        large_encoded_len as f64 / (1024.0 * 1024.0),
        large_old_us / 1e3,
        large_old_alloc.allocs,
        large_old_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        large_old_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  1x large new UndoEntry::new        ({:.2} MiB): {:.2} ms | allocs={} total_alloc={:.2} MiB peak_live={:.2} MiB",
        large_encoded_len as f64 / (1024.0 * 1024.0),
        large_1_pure_us / 1e3,
        large_1_pure_alloc.allocs,
        large_1_pure_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        large_1_pure_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  persisted_window(None) on 20x large ({:.2} MiB stack): {:.2} ms | allocs={} total_alloc={:.2} MiB peak_live={:.2} MiB",
        snap_stack.bytes() as f64 / (1024.0 * 1024.0),
        persisted_20_us / 1e3,
        persisted_20_alloc.allocs,
        persisted_20_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        persisted_20_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );

    // -------------------------------------------------------------------------
    // 2. Local count-based undo history retention (100 small vs 100 large)
    // -------------------------------------------------------------------------
    let mut local_small = UndoStack::new_with_limit(100);
    for _ in 0..100 {
        local_small.record(small.clone()).unwrap();
    }
    let mut local_large = UndoStack::new_with_limit(100);
    let large_entry = UndoEntry::new(large).unwrap();
    for _ in 0..100 {
        local_large.push_undo(large_entry.clone());
    }
    println!("\n[2] Local DepthLimit::Count(100) retained history:");
    println!(
        "  100x small ({small_encoded_len} B): retained={} entries, bytes={} KiB",
        local_small.len(),
        local_small.bytes() / 1024,
    );
    println!(
        "  100x large ({:.2} MiB): retained={} entries, bytes={:.2} MiB",
        large_encoded_len as f64 / (1024.0 * 1024.0),
        local_large.len(),
        local_large.bytes() as f64 / (1024.0 * 1024.0),
    );

    // -------------------------------------------------------------------------
    // 3. Read-only previews at 500 / 3,000 / 12,000 shots
    // -------------------------------------------------------------------------
    println!("\n[3] Read-only previews (AFTER: borrowing &Project + cached raw layout):");
    {
        let preview_dir = TempDir::new().unwrap();
        for (label, line_count) in [
            ("500 shots", 10),
            ("3,000 shots", 60),
            ("12,000 shots", 240),
        ] {
            let gate = testkit::gate_survey(line_count, None);
            let total_shots: usize = gate.project.lines().iter().map(|l| l.shots.len()).sum();

            let v2_path = preview_dir
                .path()
                .join(format!("survey_{line_count}.stalx"));
            let v2_bytes = encode(&gate.project, &Extras::default(), Mode::Normal).unwrap();
            std::fs::write(&v2_path, &v2_bytes).unwrap();

            let state = AppState::new().unwrap();
            let res = state.execute(Command::OpenProject {
                path: v2_path.clone(),
            });
            assert!(res.success, "open failed: {:?}", res.error);
            let opened = state.get_project_state().unwrap();
            let line_id = opened.lines()[0].id;
            let mid_shot = opened.lines()[0].shots[25].id;
            let range_start = opened.lines()[0].shots[10].id;
            let range_end = opened.lines()[0].shots[20].id;
            drop(opened);

            let rel_us = median_us(15, || {
                let _ = std::hint::black_box(state.get_line_relationships(line_id).unwrap());
            });
            let rel_alloc = measure_allocs(|| {
                let _ = std::hint::black_box(state.get_line_relationships(line_id).unwrap());
            });

            let del_shot_us = median_us(15, || {
                let _ = std::hint::black_box(state.preview_delete_shot(line_id, mid_shot).unwrap());
            });
            let del_shot_alloc = measure_allocs(|| {
                let _ = std::hint::black_box(state.preview_delete_shot(line_id, mid_shot).unwrap());
            });

            let del_range_us = median_us(15, || {
                let _ = std::hint::black_box(
                    state
                        .preview_delete_shot_range(line_id, range_start, range_end)
                        .unwrap(),
                );
            });
            let del_range_alloc = measure_allocs(|| {
                let _ = std::hint::black_box(
                    state
                        .preview_delete_shot_range(line_id, range_start, range_end)
                        .unwrap(),
                );
            });

            let has_open_us = median_us(15, || {
                let _ = std::hint::black_box(state.has_open_project());
            });
            let has_open_alloc = measure_allocs(|| {
                let _ = std::hint::black_box(state.has_open_project());
            });

            println!("  -- {label} (actual {total_shots} shots) --");
            println!(
                "    get_line_relationships:    {:>8.1} us | allocs={:<7} total_alloc={:>8} KiB peak_live={:>8} KiB",
                rel_us,
                rel_alloc.allocs,
                rel_alloc.total_bytes / 1024,
                rel_alloc.peak_live_bytes / 1024,
            );
            println!(
                "    preview_delete_shot:       {:>8.1} us | allocs={:<7} total_alloc={:>8} KiB peak_live={:>8} KiB",
                del_shot_us,
                del_shot_alloc.allocs,
                del_shot_alloc.total_bytes / 1024,
                del_shot_alloc.peak_live_bytes / 1024,
            );
            println!(
                "    preview_delete_shot_range: {:>8.1} us | allocs={:<7} total_alloc={:>8} KiB peak_live={:>8} KiB",
                del_range_us,
                del_range_alloc.allocs,
                del_range_alloc.total_bytes / 1024,
                del_range_alloc.peak_live_bytes / 1024,
            );
            println!(
                "    has_open_project check:    {:>8.1} us | allocs={:<7} total_alloc={:>8} KiB peak_live={:>8} KiB",
                has_open_us,
                has_open_alloc.allocs,
                has_open_alloc.total_bytes / 1024,
                has_open_alloc.peak_live_bytes / 1024,
            );
        }
    }

    // -------------------------------------------------------------------------
    // 4. Legacy open / Unknown reject / disk-guard Fingerprint (100 MiB files)
    // -------------------------------------------------------------------------
    println!("\n[4] 100 MiB file sniff/fingerprint & disk-guard checks:");
    let dir = TempDir::new().unwrap();
    let legacy_path = dir.path().join("legacy_100mb.stalx");
    let unknown_path = dir.path().join("unknown_100mb.bin");
    let size_100m = 100 * 1024 * 1024usize;
    let chunk = vec![0x42u8; 1024 * 1024];

    {
        let mut f = std::fs::File::create(&legacy_path).unwrap();
        f.write_all(SQLITE_MAGIC).unwrap();
        f.write_all(&chunk[..chunk.len() - SQLITE_MAGIC.len()])
            .unwrap();
        for _ in 1..100 {
            f.write_all(&chunk).unwrap();
        }
    }
    {
        let mut f = std::fs::File::create(&unknown_path).unwrap();
        for _ in 0..100 {
            f.write_all(&chunk).unwrap();
        }
    }
    let (_, expected_fp) = Fingerprint::read(&legacy_path, MAX_PROJECT_FILE_BYTES).unwrap();
    assert_eq!(expected_fp.len as usize, size_100m);

    // 4a. Legacy sniff + streaming fingerprint (as read_project_file does)
    let legacy_us = median_us(5, || {
        let opened = open_sniffed(&legacy_path, MAX_PROJECT_FILE_BYTES).unwrap();
        let OpenedFile::Legacy { fingerprint } = opened else {
            panic!("expected Legacy");
        };
        assert!(fingerprint.same_content(&expected_fp));
        let _ = std::hint::black_box(fingerprint);
    });
    let legacy_alloc = measure_allocs(|| {
        let opened = open_sniffed(&legacy_path, MAX_PROJECT_FILE_BYTES).unwrap();
        let OpenedFile::Legacy { fingerprint } = opened else {
            panic!("expected Legacy");
        };
        assert!(fingerprint.same_content(&expected_fp));
        let _ = std::hint::black_box(fingerprint);
    });

    // 4a2. Legacy sniff-only (as repair / salvage / check_opens / read_survey / prepare_download do)
    let legacy_sniff_us = median_us(15, || {
        let read = read_v2_or_sniff(&legacy_path, MAX_PROJECT_FILE_BYTES).unwrap();
        assert!(matches!(read, SniffedRead::Legacy));
        let _ = std::hint::black_box(read);
    });
    let legacy_sniff_alloc = measure_allocs(|| {
        let read = read_v2_or_sniff(&legacy_path, MAX_PROJECT_FILE_BYTES).unwrap();
        assert!(matches!(read, SniffedRead::Legacy));
        let _ = std::hint::black_box(read);
    });

    // 4b. Unknown file rejection (header-first sniff)
    let unknown_us = median_us(15, || {
        let opened = open_sniffed(&unknown_path, MAX_PROJECT_FILE_BYTES).unwrap();
        assert!(matches!(opened, OpenedFile::Unknown { len } if len as usize == size_100m));
        let _ = std::hint::black_box(opened);
    });
    let unknown_alloc = measure_allocs(|| {
        let opened = open_sniffed(&unknown_path, MAX_PROJECT_FILE_BYTES).unwrap();
        assert!(matches!(opened, OpenedFile::Unknown { len } if len as usize == size_100m));
        let _ = std::hint::black_box(opened);
    });

    // 4c. Disk-guard check_unchanged (runs on every save) & Fingerprint::matches_path (runs on every open)
    let guard_us = median_us(5, || {
        check_unchanged(&legacy_path, &expected_fp).unwrap();
    });
    let guard_alloc = measure_allocs(|| {
        check_unchanged(&legacy_path, &expected_fp).unwrap();
    });

    let matches_us = median_us(5, || {
        assert!(Fingerprint::matches_path(&legacy_path, &expected_fp).unwrap());
    });
    let matches_alloc = measure_allocs(|| {
        assert!(Fingerprint::matches_path(&legacy_path, &expected_fp).unwrap());
    });

    println!(
        "  Legacy 100 MiB sniff+fp:  {:>8.2} ms | allocs={:<5} total_alloc={:>7.4} MiB peak_live={:>7.4} MiB",
        legacy_us / 1e3,
        legacy_alloc.allocs,
        legacy_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        legacy_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  Legacy 100 MiB sniff-only:{:>8.2} ms | allocs={:<5} total_alloc={:>7.4} MiB peak_live={:>7.4} MiB",
        legacy_sniff_us / 1e3,
        legacy_sniff_alloc.allocs,
        legacy_sniff_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        legacy_sniff_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  Unknown 100 MiB reject:   {:>8.2} ms | allocs={:<5} total_alloc={:>7.4} MiB peak_live={:>7.4} MiB",
        unknown_us / 1e3,
        unknown_alloc.allocs,
        unknown_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        unknown_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  Guard check_unchanged:    {:>8.2} ms | allocs={:<5} total_alloc={:>7.4} MiB peak_live={:>7.4} MiB",
        guard_us / 1e3,
        guard_alloc.allocs,
        guard_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        guard_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
    println!(
        "  Fingerprint::matches_path:{:>8.2} ms | allocs={:<5} total_alloc={:>7.4} MiB peak_live={:>7.4} MiB",
        matches_us / 1e3,
        matches_alloc.allocs,
        matches_alloc.total_bytes as f64 / (1024.0 * 1024.0),
        matches_alloc.peak_live_bytes as f64 / (1024.0 * 1024.0),
    );
}
