//! Cache management IPC commands.
//!
//! Provides frontend access to tile cache statistics and management operations.

use std::collections::HashMap;
use std::time::Duration;

use serde::Serialize;
use tauri::{Manager, State};
use ts_rs::TS;

use crate::core::AppState;

/// Statistics for a single tile provider
#[derive(Debug, Clone, Serialize, TS)]
pub struct ProviderStats {
    /// Number of tiles from this provider
    pub tiles: u64,
    /// Total size in bytes for this provider
    pub bytes: u64,
    /// When its newest tile was fetched (Unix seconds)
    #[ts(type = "number")]
    pub newest_fetched_at: i64,
    /// The longest lifetime, in seconds, among the tiles fetched in the hour up
    /// to its newest; `null` when none of them had an expiry
    #[ts(type = "number | null")]
    pub recent_lifetime_secs: Option<i64>,
}

/// Cache statistics returned by the get_cache_stats command.
///
/// Matches the spec-defined CacheStats struct with per-provider breakdown.
#[derive(Debug, Clone, Serialize, TS)]
pub struct CacheStats {
    /// Total number of tiles across all providers
    pub total_tiles: u64,
    /// Total size in bytes across all providers
    pub total_bytes: u64,
    /// Per-provider statistics
    pub providers: HashMap<String, ProviderStats>,
}

/// Get cache statistics.
///
/// Returns overall cache stats plus per-provider breakdown.
/// Returns an error if the cache lock is poisoned.
/// If the cache is disabled, returns zero stats (not an error).
#[tauri::command]
pub fn get_cache_stats(state: State<AppState>) -> Result<CacheStats, String> {
    get_cache_stats_impl(state.inner())
}

pub(crate) fn get_cache_stats_impl(state: &AppState) -> Result<CacheStats, String> {
    let tile_cache = state.tile_cache();

    let guard = tile_cache
        .lock()
        .map_err(|_| "Failed to acquire tile cache lock".to_string())?;

    let Some(cache) = guard.as_ref() else {
        // Cache is disabled - return zero stats (this is not an error condition)
        return Ok(CacheStats {
            total_tiles: 0,
            total_bytes: 0,
            providers: HashMap::new(),
        });
    };

    // Get per-provider stats and derive totals from them for consistency
    let provider_stats = cache.get_provider_stats();

    // Derive totals from provider map to ensure internal consistency
    let (total_tiles, total_bytes) = provider_stats
        .values()
        .fold((0u64, 0u64), |(tiles, bytes), held| {
            (tiles + held.tiles, bytes + held.bytes)
        });

    Ok(CacheStats {
        total_tiles,
        total_bytes,
        providers: provider_stats
            .into_iter()
            .map(|(provider, held)| {
                (
                    provider,
                    ProviderStats {
                        tiles: held.tiles,
                        bytes: held.bytes,
                        newest_fetched_at: held.newest_fetched_at,
                        recent_lifetime_secs: held.recent_lifetime_secs,
                    },
                )
            })
            .collect(),
    })
}

/// Clear the tile cache.
///
/// If `provider` is specified, only clears tiles from that provider.
/// If `provider` is None, clears all tiles.
#[tauri::command]
pub fn clear_tile_cache(state: State<AppState>, provider: Option<String>) -> Result<(), String> {
    clear_tile_cache_impl(state.inner(), provider)
}

pub(crate) fn clear_tile_cache_impl(
    state: &AppState,
    provider: Option<String>,
) -> Result<(), String> {
    let tile_cache = state.tile_cache();

    let mut guard = tile_cache
        .lock()
        .map_err(|_| "Failed to acquire tile cache lock".to_string())?;

    let Some(cache) = guard.as_mut() else {
        // Cache is disabled - nothing to clear
        return Ok(());
    };

    if let Some(p) = provider {
        tracing::info!(
            provider = %p,
            purpose = "refresh cached map tiles",
            "Clearing tile cache for provider"
        );
        cache.clear_provider(&p).map_err(|e| e.to_string())
    } else {
        tracing::info!(
            purpose = "free disk space or refresh cached tiles",
            "Clearing all tile cache"
        );
        cache.clear_all().map_err(|e| e.to_string())
    }
}

/// Fetch a map tile, using cache when available.
///
/// This is the IPC command for fetching tiles from the frontend.
/// It checks the cache first, fetches from network on miss, and caches the result.
/// Returns the raw tile bytes on success.
#[tauri::command]
pub async fn fetch_tile(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
    provider: String,
    z: u32,
    y: u32,
    x: u32,
) -> Result<Vec<u8>, String> {
    fetch_tile_impl(Some(&app), state.inner(), provider, z, y, x).await
}

/// `app` carries the telemetry collector, and is `None` only where there is no
/// app to carry it (tests). Android reaches tiles exclusively through this
/// command - MapLibre's native protocol handler is bypassed there because it
/// serialises every request onto one WebView IO thread - so this is the only
/// place the #31 consumption events can be emitted for that platform.
pub(crate) async fn fetch_tile_impl(
    app: Option<&tauri::AppHandle>,
    state: &AppState,
    provider: String,
    z: u32,
    y: u32,
    x: u32,
) -> Result<Vec<u8>, String> {
    use crate::tile_fetch_impl;

    let tile_cache = state.tile_cache();
    let tilemap_cache = state.tilemap_cache();
    let tile_fetch_stats = state.tile_fetch_stats();
    let current_config = state.get_config();
    let cache_config = current_config.cache;
    let tile_provider =
        crate::resolve_tile_provider(&provider, &current_config.map.custom_providers)?;

    // A custom provider is counted as `custom`: its id is the user's.
    let provider_for_telemetry = tile_provider.telemetry_name().to_string();

    // Run blocking I/O in a separate thread
    let result = tauri::async_runtime::spawn_blocking(move || {
        tile_fetch_impl(
            &tile_provider,
            z,
            y,
            x,
            &tile_cache,
            &tilemap_cache,
            &tile_fetch_stats,
            &cache_config,
        )
    })
    .await
    .map_err(|e| format!("Tile fetch task failed: {e}"))?;

    let (data, serve_source) = result?;

    // One event per SERVED tile, tagged by where its bytes came from - the same
    // three buckets the desktop protocol handler emits. Errors are not counted,
    // so the two paths stay directly comparable.
    if let Some(app) = app {
        let event = format!(
            "tile.{}.{provider_for_telemetry}",
            serve_source.telemetry_kind()
        );
        app.state::<crate::telemetry::TelemetryCollector>()
            .track(&event);
    }

    Ok(data)
}

/// Every tile provider the map can use: the built-in ones, then the user's
/// `map.custom_providers`, each with an `available` flag (and the `problem`
/// when it is not). Never carries a URL template or a key.
#[tauri::command]
pub fn get_tile_providers(state: State<AppState>) -> Vec<crate::tile_providers::TileProviderInfo> {
    crate::tile_providers::get_all_provider_info(&state.get_config().map.custom_providers)
}

/// The known imagery services a user can add with their own key (Settings >
/// Map > Add provider). Never carries a key.
#[tauri::command]
pub fn get_imagery_presets() -> Vec<crate::tile_providers::ImageryPresetInfo> {
    crate::tile_providers::imagery_presets()
}

/// Get the attribution a tile provider's imagery must be displayed with.
///
/// Reads the provider's live `copyrightText` (cached, see
/// `crate::tile_attribution`) so the source names stay current, and falls back
/// to the compiled-in list offline. Returns `Ok` in every reachable case: a
/// caller that cannot render attribution must not be the reason imagery is drawn
/// without any, so there is no error path for the UI to fumble.
#[tauri::command]
pub async fn get_tile_attribution(
    state: State<'_, AppState>,
    provider: String,
) -> Result<crate::tile_attribution::TileAttribution, String> {
    let custom = state.get_config().map.custom_providers;
    let Some(resolved) = crate::tile_providers::resolve(&provider, &custom) else {
        return Ok(crate::tile_attribution::unknown_provider_attribution(
            &provider,
        ));
    };
    tauri::async_runtime::spawn_blocking(move || {
        crate::tile_attribution::get_attribution(&resolved)
    })
    .await
    .map_err(|e| format!("Attribution task failed: {e}"))
}

/// Tile fetch statistics returned by the get_tile_fetch_stats command.
#[derive(Debug, Clone, Serialize, TS)]
pub struct TileFetchStatsResponse {
    /// Number of tile requests currently in flight
    pub in_flight: u64,
    /// Average latency of completed tile fetches in ms
    pub avg_latency_ms: u64,
    /// Last tile fetch latency in ms
    pub last_latency_ms: u64,
    /// Total tiles successfully fetched
    pub total_fetched: u64,
    /// Total fetch errors (after retries exhausted)
    pub total_errors: u64,
}

/// Get current tile fetch statistics.
///
/// Returns real-time metrics from the native tile protocol handler including
/// in-flight count, latency, and error counts.
#[tauri::command]
pub fn get_tile_fetch_stats(state: State<AppState>) -> TileFetchStatsResponse {
    get_tile_fetch_stats_impl(state.inner())
}

pub(crate) fn get_tile_fetch_stats_impl(state: &AppState) -> TileFetchStatsResponse {
    let stats = state.tile_fetch_stats();
    let snap = stats.snapshot();
    let avg_latency_ms = if snap.total_fetched > 0 {
        snap.total_latency_ms / snap.total_fetched
    } else {
        0
    };
    TileFetchStatsResponse {
        in_flight: snap.in_flight,
        avg_latency_ms,
        last_latency_ms: snap.last_latency_ms,
        total_fetched: snap.total_fetched,
        total_errors: snap.total_errors,
    }
}

/// Check network connectivity status.
///
/// Performs a lightweight connectivity check by attempting to reach the
/// selected imagery provider's host. Returns true if the network is reachable
/// (regardless of HTTP status code), false only for transport errors (DNS
/// failure, connection refused, timeout).
///
/// Note: This is a blocking operation with a short timeout. It's designed for
/// periodic status checks, not high-frequency polling.
#[tauri::command]
pub async fn get_network_status(state: State<'_, AppState>) -> Result<bool, String> {
    let map = state.get_config().map;
    let origin = match network_probe_origin(&map.satellite_provider, &map.custom_providers) {
        Ok(origin) => origin,
        Err(answer) => return Ok(answer),
    };
    // Run blocking HTTP check off the main thread
    Ok(
        tauri::async_runtime::spawn_blocking(move || get_network_status_impl(&origin))
            .await
            .unwrap_or(false),
    )
}

/// The host the connectivity check asks: the selected provider's, so the
/// indicator says whether THAT imagery can load. Only `scheme://host`, so no
/// key ever travels with the probe. An id that does not resolve stands for the
/// default provider, as loading the config makes it (`MapConfig::normalize`).
///
/// `Err` is the answer to give without asking anyone, as no other host stands
/// in for the selected one:
/// - `Err(true)` when the provider cannot fetch tiles at all (no Mapbox token
///   in this build, a missing key): there is nothing to wait for, and no tile
///   request will fail to put the app back offline.
/// - `Err(false)` when its host cannot be read off the template: its tiles
///   fail, so the app stays offline until one loads.
pub(crate) fn network_probe_origin(
    selected: &str,
    custom: &[crate::config::CustomTileProviderConfig],
) -> Result<String, bool> {
    let provider = crate::tile_providers::resolve(selected, custom)
        .or_else(|| {
            crate::tile_providers::builtin(crate::tile_providers::DEFAULT_PROVIDER).cloned()
        })
        .ok_or(true)?;
    if !provider.available() {
        return Err(true);
    }
    provider.endpoint_origin().ok_or(false)
}

pub(crate) fn get_network_status_impl(check_url: &str) -> bool {
    const TIMEOUT: Duration = Duration::from_secs(5);

    let Ok(runtime) = crate::tile_network::tile_http_runtime() else {
        return false;
    };
    let Ok(client) = crate::tile_network::tile_http_client(true) else {
        return false;
    };

    // HEAD request is lightweight - we only care about reachability
    match runtime.block_on(client.head(check_url).timeout(TIMEOUT).send()) {
        Ok(resp) => {
            if !resp.status().is_success() {
                // HTTP error (4xx, 5xx) - network IS reachable, server responded
                tracing::debug!(
                    status = resp.status().as_u16(),
                    purpose = "check tile provider availability",
                    "Network reachable but tile server returned error status"
                );
            }
            true
        }
        Err(e) => {
            // Transport error (DNS, connection, TLS, timeout) - network is NOT reachable
            let cause = crate::tile_network::transport_cause(&e);
            tracing::debug!(
                error = %e.without_url(),
                cause = ?cause,
                purpose = "check tile provider availability",
                "Network status check failed due to transport error"
            );
            false
        }
    }
}

/// What a provider test (Settings > Map providers > Test) found.
#[derive(Debug, Clone, Serialize, TS)]
pub struct TileProviderTestResult {
    /// `true` when a PNG or JPEG tile came back.
    pub ok: bool,
    /// Stable code for the UI's message: `ok`, a `CustomProviderProblem` code,
    /// `denied` (401/403), `not_found` (404), `rate_limited` (429),
    /// `http_error`, `unreachable` or `not_image`.
    pub code: String,
    /// The HTTP status, when the server answered with one.
    pub status: Option<u16>,
    /// The tile that was asked for, so the UI can say where it looked.
    pub z: u32,
    pub x: u32,
    pub y: u32,
    /// The tile's bytes when `ok`, for the preview.
    pub image: Option<Vec<u8>>,
    /// Content type of `image`.
    pub content_type: Option<String>,
}

/// The XYZ tile covering a WGS84 point at zoom `z` (Web Mercator).
pub(crate) fn tile_for_point(latitude: f64, longitude: f64, z: u32) -> (u32, u32) {
    let lat = if latitude.is_finite() {
        latitude.clamp(-85.0511, 85.0511)
    } else {
        0.0
    };
    let lon = if longitude.is_finite() {
        longitude.clamp(-180.0, 179.9999)
    } else {
        0.0
    };
    let n = f64::from(1u32 << z.min(30));
    let x = ((lon + 180.0) / 360.0 * n).floor();
    let lat_rad = lat.to_radians();
    let y = ((1.0 - (lat_rad.tan() + 1.0 / lat_rad.cos()).ln() / std::f64::consts::PI) / 2.0 * n)
        .floor();
    let max = n - 1.0;
    (x.clamp(0.0, max) as u32, y.clamp(0.0, max) as u32)
}

/// Zoom a provider test asks for: close enough to show real detail, inside the
/// range the provider says it serves.
const TEST_TILE_ZOOM: u32 = 15;

/// Fetch one tile from a provider definition that has NOT been saved yet, so
/// the Add/Edit form can say whether the URL and key work before the user
/// switches the map to it. Nothing is cached and the tile counters are not
/// touched: this is a check, not imagery use.
#[tauri::command]
pub async fn test_tile_provider(
    provider: crate::config::CustomTileProviderConfig,
    latitude: f64,
    longitude: f64,
) -> Result<TileProviderTestResult, String> {
    tauri::async_runtime::spawn_blocking(move || {
        test_tile_provider_with_fetcher(&provider, latitude, longitude, |p, z, y, x| {
            crate::fetch_tile_from_network(p, z, y, x, None, None)
        })
    })
    .await
    .map_err(|e| format!("Provider test task failed: {e}"))
}

pub(crate) fn test_tile_provider_with_fetcher<F>(
    entry: &crate::config::CustomTileProviderConfig,
    latitude: f64,
    longitude: f64,
    fetch: F,
) -> TileProviderTestResult
where
    F: FnOnce(
        &crate::tile_providers::TileProvider,
        u32,
        u32,
        u32,
    ) -> Result<crate::TileFetchResponse, crate::TileFetchError>,
{
    // The same cleaning a save applies, so the test checks what would be saved.
    let mut cleaned = vec![entry.clone()];
    crate::config::normalize_custom_providers(&mut cleaned);
    let provider = cleaned.first().map_or_else(
        || crate::tile_providers::from_custom(entry),
        crate::tile_providers::from_custom,
    );
    let z = TEST_TILE_ZOOM.clamp(provider.min_zoom, provider.max_zoom.max(provider.min_zoom));
    let (x, y) = tile_for_point(latitude, longitude, z);
    let result = |ok: bool, code: &str, status: Option<u16>| TileProviderTestResult {
        ok,
        code: code.to_string(),
        status,
        z,
        x,
        y,
        image: None,
        content_type: None,
    };
    if let Some(problem) = provider.problem {
        return result(false, problem, None);
    }
    match fetch(&provider, z, y, x) {
        Ok(crate::TileFetchResponse::Fetched(tile)) => {
            // A 200 can still be an HTML or JSON error page, and the tile path
            // only handles PNG and JPEG: decode it, as the overzoom path would.
            if image::load_from_memory(&tile.data).is_err() {
                return result(false, "not_image", Some(200));
            }
            TileProviderTestResult {
                image: Some(tile.data),
                content_type: Some(tile.content_type),
                ..result(true, "ok", Some(200))
            }
        }
        // Only reachable with a validator, which a test never sends.
        Ok(crate::TileFetchResponse::NotModified { .. }) => result(false, "http_error", Some(304)),
        Err(e) => match e.status_code() {
            None => result(false, "unreachable", None),
            Some(401 | 403) => result(false, "denied", e.status_code()),
            Some(404) => result(false, "not_found", e.status_code()),
            Some(429) => result(false, "rate_limited", e.status_code()),
            Some(_) => result(false, "http_error", e.status_code()),
        },
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn test_provider_stats_serializes() {
        let stats = ProviderStats {
            tiles: 100,
            bytes: 1024 * 1024,
            newest_fetched_at: 1_700_000_000,
            recent_lifetime_secs: Some(86_400),
        };
        let json = serde_json::to_string(&stats).unwrap();
        assert!(json.contains("\"tiles\":100"));
        assert!(json.contains("\"bytes\":1048576"));
        assert!(json.contains("\"newest_fetched_at\":1700000000"));
        assert!(json.contains("\"recent_lifetime_secs\":86400"));
    }

    #[test]
    fn test_cache_stats_serializes() {
        let mut providers = HashMap::new();
        providers.insert(
            "esri".to_string(),
            ProviderStats {
                tiles: 50,
                bytes: 512 * 1024,
                newest_fetched_at: 1_700_000_000,
                recent_lifetime_secs: None,
            },
        );

        let stats = CacheStats {
            total_tiles: 50,
            total_bytes: 512 * 1024,
            providers,
        };

        let json = serde_json::to_string(&stats).unwrap();
        assert!(json.contains("\"total_tiles\":50"));
        assert!(json.contains("\"total_bytes\":524288"));
        assert!(json.contains("\"esri\""));
    }

    // Note: Integration tests for get_cache_stats and clear_tile_cache
    // require AppState which needs more complex setup. Those are covered
    // in the Playwright and agent-harness tiers.

    #[test]
    fn the_network_probe_asks_the_selected_providers_host_only() {
        let custom = vec![crate::config::CustomTileProviderConfig {
            preset: None,
            cache_enabled: true,
            cache_ttl_days: None,
            id: "custom-a".to_string(),
            name: "Imagery".to_string(),
            url_template: "https://tiles.example.com/{z}/{x}/{y}?k={api_key}".to_string(),
            api_key: "<your_api_key_here>".to_string(),
            attribution: String::new(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 19,
            attribution_notice: None,
            attribution_url: None,
            service_info_url: None,
            tilemap_url_template: None,
        }];
        assert_eq!(
            network_probe_origin("custom-a", &custom),
            Ok("https://tiles.example.com".to_string())
        );
        // Mapbox is asked only by a build that can fetch from it: a build
        // without a token sends nothing there.
        let mapbox = if crate::tile_providers::mapbox_access_token().is_some() {
            Ok("https://api.mapbox.com".to_string())
        } else {
            Err(true)
        };
        assert_eq!(network_probe_origin("mapbox", &custom), mapbox);
        // Esri is the default, which an id that does not resolve stands for.
        let esri = if crate::tile_providers::esri_api_key().is_some() {
            Ok("https://ibasemaps-api.arcgis.com".to_string())
        } else {
            Err(true)
        };
        assert_eq!(network_probe_origin("esri", &[]), esri);
        assert_eq!(network_probe_origin("custom-gone", &[]), esri);

        let mut needs_key = custom.clone();
        needs_key[0].api_key = String::new();
        assert_eq!(network_probe_origin("custom-a", &needs_key), Err(true));
        let mut templated_host = custom;
        templated_host[0].url_template =
            "https://{s}.tiles.example.com/{z}/{x}/{y}?k={api_key}".to_string();
        assert_eq!(
            network_probe_origin("custom-a", &templated_host),
            Err(false)
        );
    }

    #[test]
    fn tile_for_point_matches_the_slippy_map_formula() {
        // Key West at z15 (the default GPS origin).
        assert_eq!(tile_for_point(24.55, -81.78, 15), (8940, 14077));
        assert_eq!(tile_for_point(0.0, 0.0, 1), (1, 1));
        assert_eq!(tile_for_point(90.0, -180.0, 2), (0, 0));
        assert_eq!(tile_for_point(-90.0, 180.0, 2), (3, 3));
        assert_eq!(tile_for_point(f64::NAN, f64::INFINITY, 3), (4, 4));
    }

    fn test_entry(url: &str) -> crate::config::CustomTileProviderConfig {
        crate::config::CustomTileProviderConfig {
            preset: None,
            cache_enabled: true,
            cache_ttl_days: None,
            id: "custom-t".to_string(),
            name: "Test".to_string(),
            url_template: url.to_string(),
            api_key: String::new(),
            attribution: String::new(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 12,
            attribution_notice: None,
            attribution_url: None,
            service_info_url: None,
            tilemap_url_template: None,
        }
    }

    fn png_bytes() -> Vec<u8> {
        let img = image::RgbImage::from_pixel(4, 4, image::Rgb([10, 20, 30]));
        let mut out = std::io::Cursor::new(Vec::new());
        image::DynamicImage::ImageRgb8(img)
            .write_to(&mut out, image::ImageFormat::Png)
            .unwrap();
        out.into_inner()
    }

    #[test]
    fn a_provider_test_reports_an_incomplete_entry_without_fetching() {
        let entry = test_entry("https://t.example.com/{z}/{x}");
        let fetched = std::cell::Cell::new(false);
        let result = test_tile_provider_with_fetcher(&entry, 0.0, 0.0, |_, _, _, _| {
            fetched.set(true);
            Err(crate::TileFetchError::for_test(Some(500)))
        });
        assert!(!fetched.get(), "an incomplete entry must not be fetched");
        assert!(!result.ok);
        assert_eq!(result.code, "missing_placeholders");
    }

    #[test]
    fn a_provider_test_returns_the_tile_and_clamps_the_zoom() {
        let entry = test_entry("https://t.example.com/{z}/{x}/{y}.png");
        let bytes = png_bytes();
        let served = bytes.clone();
        let result = test_tile_provider_with_fetcher(&entry, 24.55, -81.78, move |_, z, _, _| {
            assert_eq!(z, 12, "15 is past this provider's max_zoom");
            Ok(crate::TileFetchResponse::Fetched(
                crate::FetchedTile::for_test(served, "image/png"),
            ))
        });
        assert!(result.ok);
        assert_eq!(result.code, "ok");
        assert_eq!(result.z, 12);
        assert_eq!(result.image.as_deref(), Some(bytes.as_slice()));
    }

    #[test]
    fn a_provider_test_names_what_went_wrong() {
        let entry = test_entry("https://t.example.com/{z}/{x}/{y}.png");
        let html = test_tile_provider_with_fetcher(&entry, 0.0, 0.0, |_, _, _, _| {
            Ok(crate::TileFetchResponse::Fetched(
                crate::FetchedTile::for_test(b"<html>sign in</html>".to_vec(), "image/jpeg"),
            ))
        });
        assert_eq!(html.code, "not_image");
        for (status, code) in [
            (Some(401), "denied"),
            (Some(403), "denied"),
            (Some(404), "not_found"),
            (Some(429), "rate_limited"),
            (Some(500), "http_error"),
            (None, "unreachable"),
        ] {
            let result = test_tile_provider_with_fetcher(&entry, 0.0, 0.0, |_, _, _, _| {
                Err(crate::TileFetchError::for_test(status))
            });
            assert!(!result.ok);
            assert_eq!(result.code, code, "{status:?}");
            assert_eq!(result.status, status);
        }
    }
}
