//! Linux-only WebKit memory-pressure configuration ([`WebkitMemoryConfig`]),
//! split out of `types.rs` for the file-size ratchet (#157). The runtime
//! consumer is `crate::webkit_memory`, which exports the corresponding
//! environment variables at startup.

use serde::{Deserialize, Serialize};

/// Linux-only WebKit memory-pressure tuning.
///
/// On Linux (webkitgtk) the WebKit web process never returns freed memory to the
/// OS without a pressure signal, so its RSS drifts far above live memory. These
/// settings give the web process a soft memory budget so WebKit's own
/// `MemoryPressureHandler` reclaims memory (GC-style pauses), with no kernel
/// cgroup throttling. Applied via the patched `wry` fork
/// (<https://github.com/Stalagmight/wry>), which reads the
/// `STALAGMIGHT_WEBKIT_MEM_*` environment variables that `lib.rs` `run()` sets
/// from this config at startup.
///
/// Backend-only: the `Config` field is `#[ts(skip)]`, so this never reaches the
/// frontend. Tune it in `config.toml` or via the environment variables directly.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct WebkitMemoryConfig {
    /// Master switch. When `false`, no pressure settings are applied and wry
    /// behaves exactly like upstream.
    pub enabled: bool,
    /// Soft memory budget for the web process, in MB. The thresholds below are
    /// fractions of this. `0` disables the feature (same as `enabled = false`).
    pub memory_limit_mb: u32,
    /// Fraction of the limit at which WebKit starts a gentle cache release.
    pub conservative_threshold: f64,
    /// Fraction of the limit at which WebKit runs an aggressive, synchronous
    /// release.
    pub strict_threshold: f64,
    /// Fraction of the limit at which the web process is killed. `0.0` = never.
    pub kill_threshold: f64,
    /// Poll interval in seconds for the pressure handler.
    pub poll_interval_seconds: f64,
    /// Tell JavaScriptCore to size its heap for a machine with this much RAM,
    /// in MB (exported as `JSC_forceRAMSize`, in bytes, to the web process; JSC
    /// reads the variable directly, no wry patch involved). Yields much more
    /// aggressive GC thresholds; measured ~800 MB RSS reduction on a 75k-shot
    /// project with negligible interactivity cost. `0` = off (the variable is
    /// not set).
    pub jsc_force_ram_size_mb: u32,
}

#[derive(Deserialize)]
struct RawWebkitMemoryConfig {
    enabled: Option<bool>,
    memory_limit_mb: Option<u32>,
    conservative_threshold: Option<f64>,
    strict_threshold: Option<f64>,
    kill_threshold: Option<f64>,
    poll_interval_seconds: Option<f64>,
    jsc_force_ram_size_mb: Option<u32>,
}

impl<'de> Deserialize<'de> for WebkitMemoryConfig {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        let raw = RawWebkitMemoryConfig::deserialize(deserializer)?;
        let default_cons = default_webkit_mem_conservative();
        let default_strict = default_webkit_mem_strict();

        let kill_threshold = raw.kill_threshold.unwrap_or(0.0);
        let valid_pos_kill = raw
            .kill_threshold
            .filter(|&k| is_valid_fraction(k) && k > 0.0);
        let valid_cons = raw.conservative_threshold.filter(|&c| is_valid_fraction(c));

        // When a user sets only a subset of the pressure thresholds, choose a
        // compatible default for any omitted neighbor so `normalize()` does not
        // clobber their explicit override. Fully explicit inverted configs are
        // kept verbatim so `normalize()` resets them identically as before.
        let strict_threshold = raw.strict_threshold.unwrap_or_else(|| {
            let mut s = default_strict;
            if let Some(k) = valid_pos_kill {
                if s > k {
                    s = (k * 0.8).min(default_strict);
                }
                if let Some(c) = valid_cons.filter(|&c| c <= k && s < c) {
                    s = c;
                }
            } else if let Some(c) = valid_cons.filter(|&c| c > s) {
                s = ((c + 1.0) * 0.5).max(default_strict);
            }
            s
        });

        let conservative_threshold = raw.conservative_threshold.unwrap_or_else(|| {
            if is_valid_fraction(strict_threshold) && default_cons > strict_threshold {
                (strict_threshold * 0.5).min(default_cons)
            } else {
                default_cons
            }
        });

        Ok(Self {
            enabled: raw.enabled.unwrap_or(true),
            memory_limit_mb: raw
                .memory_limit_mb
                .unwrap_or_else(default_webkit_mem_limit_mb),
            conservative_threshold,
            strict_threshold,
            kill_threshold,
            poll_interval_seconds: raw
                .poll_interval_seconds
                .unwrap_or_else(default_webkit_mem_poll),
            jsc_force_ram_size_mb: raw
                .jsc_force_ram_size_mb
                .unwrap_or_else(default_webkit_jsc_force_ram_size_mb),
        })
    }
}

impl Default for WebkitMemoryConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            memory_limit_mb: default_webkit_mem_limit_mb(),
            conservative_threshold: default_webkit_mem_conservative(),
            strict_threshold: default_webkit_mem_strict(),
            kill_threshold: 0.0,
            poll_interval_seconds: default_webkit_mem_poll(),
            jsc_force_ram_size_mb: default_webkit_jsc_force_ram_size_mb(),
        }
    }
}

impl WebkitMemoryConfig {
    /// Clamp thresholds to finite, sane ranges so a corrupt or hand-edited
    /// `config.toml` can't feed garbage into the wry env vars. Every threshold is
    /// a fraction of the memory limit and lives in `[0, 1]`; a non-finite or
    /// out-of-range value falls back to its default. Called from
    /// `Config::normalize()` on load.
    pub fn normalize(&mut self) {
        clamp_fraction(
            &mut self.conservative_threshold,
            default_webkit_mem_conservative(),
        );
        clamp_fraction(&mut self.strict_threshold, default_webkit_mem_strict());
        // kill_threshold defaults to 0.0 (never kill); still bound it to [0, 1].
        if !is_valid_fraction(self.kill_threshold) {
            self.kill_threshold = 0.0;
        }
        if !self.poll_interval_seconds.is_finite() || self.poll_interval_seconds <= 0.0 {
            self.poll_interval_seconds = default_webkit_mem_poll();
        }
        // Keep the pressure ladder monotonic: conservative release before strict.
        // An inverted pair is meaningless, so reset both to their defaults.
        if self.conservative_threshold > self.strict_threshold {
            self.conservative_threshold = default_webkit_mem_conservative();
            self.strict_threshold = default_webkit_mem_strict();
        }
        // A nonzero kill threshold BELOW strict would terminate the web process
        // before the pressure ladder ever runs (killing the UI at a fraction of
        // the limit instead of recovering memory). Zero stays the documented
        // "never kill" sentinel; a misordered nonzero value fails safe back to 0.
        if self.kill_threshold != 0.0 && self.kill_threshold < self.strict_threshold {
            self.kill_threshold = 0.0;
        }
    }
}

fn is_valid_fraction(value: f64) -> bool {
    value.is_finite() && (0.0..=1.0).contains(&value)
}

/// Reset `value` to `fallback` unless it is a finite fraction in `[0, 1]`.
fn clamp_fraction(value: &mut f64, fallback: f64) {
    if !is_valid_fraction(*value) {
        *value = fallback;
    }
}

/// Linux WebKitGTK soft memory budget defaults.
///
/// WebKitGTK checks thresholds against total process RSS (~250 MB blank WebGL,
/// ~400 MB empty home). A 220 MB / 1 s strict tier fired `Critical::Yes` every
/// second, discarding JIT code at 1 Hz and hitting a compositor Skia GL-lock
/// deadlock when promise images were in flight. These defaults set conservative
/// at ~1014 MB, strict at ~2028 MB, poll at 10 s, and keep JSC at 700 MB.
pub fn default_webkit_mem_limit_mb() -> u32 {
    3072
}

pub fn default_webkit_mem_conservative() -> f64 {
    0.33
}

pub fn default_webkit_mem_strict() -> f64 {
    0.66
}

pub fn default_webkit_mem_poll() -> f64 {
    10.0
}

pub fn default_webkit_jsc_force_ram_size_mb() -> u32 {
    700
}
