//! The network half of the tile path: one HTTP round trip for a tile or an
//! ArcGIS tilemap, with retries, cache directives and validators read off the
//! response, and every error and log line redacted of the provider's key.
//!
//! Split out of `lib.rs` (#157). The protocol handler, the cache and overzoom
//! stay there and call in through `fetch_tile_from_network` / `fetch_tilemap`.

use std::time::Duration;

use crate::cache;
use crate::cache::tiles::CachePolicy;
use crate::{
    sanitize_content_type, tile_providers, tilemap_cache, FetchedTile, TileFetchError,
    TileFetchResponse, TileFetchStats, DEFAULT_CONTENT_TYPE,
};

/// HTTP request timeout for tile fetches
pub(crate) const TILE_FETCH_TIMEOUT: Duration = Duration::from_secs(10);

/// HTTP request timeout for tilemap API fetches
pub(crate) const TILEMAP_FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum retry attempts for transient network errors (total attempts = 1 + TILE_FETCH_MAX_RETRIES).
pub(crate) const TILE_FETCH_MAX_RETRIES: u32 = 2;
/// Backoff delays between retries.
pub(crate) const TILE_FETCH_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(200), Duration::from_millis(500)];

/// Read EVERY `Cache-Control` field line, joined the way RFC 9110 5.3 defines
/// repeated fields: sending them on separate lines means exactly the same thing
/// as one comma-joined value.
///
/// `HeaderMap::get` returns only the first, so
///
/// ```text
/// Cache-Control: max-age=86400
/// Cache-Control: no-store
/// ```
///
/// read as a plain grant and the `no-store` was never seen - the app would store
/// imagery it had been told not to keep, which is the one failure this cache is
/// built to avoid. Realistic rather than theoretical: it is what an origin and
/// an intermediary each appending a directive produces, and Esri sits behind
/// CloudFront. `parse_cache_control` already splits quote-aware, so the joined
/// form needs no parser change.
pub(crate) fn read_cache_policy(headers: &http::HeaderMap) -> CachePolicy {
    let joined = headers
        .get_all("cache-control")
        .iter()
        .filter_map(|value| value.to_str().ok())
        .collect::<Vec<_>>()
        .join(", ");
    if joined.is_empty() {
        return CachePolicy::default();
    }
    let mut policy = cache::tiles::parse_cache_control(&joined);
    // `Age` is single-valued; a repeat is malformed, so the first wins.
    policy.age_seconds = headers
        .get("age")
        .and_then(|value| value.to_str().ok())
        .and_then(cache::tiles::parse_age);
    policy
}

/// Split a `ureq` failure into "the provider answered" and "we could not reach
/// it", preserving the status code in the first case.
///
/// This is the same distinction `is_retryable_error` already drew; the result
/// used to be thrown away at the `Result<_, String>` boundary, which is what let
/// a 403/404 be served off the stale path as though the provider were down.
///
/// The message goes through `TileProvider::redact`: a transport error may quote
/// the request URL, and the URL carries the provider's key.
pub(crate) fn classify_fetch_error(
    err: &ureq::Error,
    provider: &tile_providers::TileProvider,
) -> TileFetchError {
    let message = provider.redact(&format!("Network error: {err}"));
    match err {
        ureq::Error::StatusCode(code) => TileFetchError::status(*code, message),
        _ => TileFetchError::transport(message),
    }
}

/// Returns true if the error is a transient transport error worth retrying.
/// HTTP 4xx/5xx are NOT retried since the server understood the request.
pub(crate) fn is_retryable_error(err: &ureq::Error) -> bool {
    match err {
        ureq::Error::StatusCode(_) => false, // Server responded - don't retry
        _ => true, // Transport errors (DNS, timeout, connection reset, etc.)
    }
}

/// The HTTP status an ArcGIS error body stands for, `None` for anything else.
///
/// ArcGIS services report errors as HTTP 200 with `{"error":{"code":498,...}}`.
/// Taken at face value, an expired key's answer would reach the map as an image
/// that does not decode, with nothing saying why. `498` (invalid or expired
/// token) and `499` (token required) are the service refusing the key: `401`.
fn arcgis_error_status(body: &[u8]) -> Option<u16> {
    #[derive(serde::Deserialize)]
    struct ErrorBody {
        error: ErrorDetail,
    }
    #[derive(serde::Deserialize)]
    struct ErrorDetail {
        code: u16,
    }
    // No image format starts with a brace, so a tile is never parsed.
    if body.first() != Some(&b'{') {
        return None;
    }
    let parsed: ErrorBody = serde_json::from_slice(body).ok()?;
    Some(match parsed.error.code {
        498 | 499 => 401,
        code @ 400..=599 => code,
        _ => 502,
    })
}

/// Fetches a tile from the network based on provider.
///
/// If `stats` is provided, records in-flight / success / error metrics.
/// Retries up to `TILE_FETCH_MAX_RETRIES` times on transient transport errors
/// with exponential backoff (200ms, 500ms).
///
/// `if_none_match` turns this into a conditional request. Esri honours it: a
/// matching validator comes back `304` with no body, which over real imagery
/// saves ~20 KB per tile - and imagery changes on the order of yearly while
/// `max-age` expires daily, so past the first day nearly every revalidation is
/// a 304.
pub(crate) fn fetch_tile_from_network(
    tile_provider: &tile_providers::TileProvider,
    z: u32,
    y: u32,
    x: u32,
    stats: Option<&TileFetchStats>,
    if_none_match: Option<&str>,
) -> Result<TileFetchResponse, TileFetchError> {
    let provider = tile_provider.name.as_str();
    // A provider that cannot authenticate (a build without a Mapbox token, a
    // custom provider whose `{api_key}` is empty) would only collect a 401 per
    // tile. Answer as the provider would, without sending anything: a denial,
    // so the overzoom walk stops and a stored copy is not served over it.
    if let Some(problem) = tile_provider.problem {
        return Err(TileFetchError::status(
            401,
            format!("Provider not available: {problem}"),
        ));
    }
    // Carries the key: never log `url` itself, only the host.
    let url = tile_providers::expand_url(tile_provider, z, y, x);

    tracing::debug!(host = %tile_provider.endpoint_host(), provider = %provider, "Fetching tile from network");

    if let Some(s) = stats {
        s.record_start();
    }

    let start = std::time::Instant::now();
    let mut last_err: Option<TileFetchError> = None;

    for attempt in 0..=TILE_FETCH_MAX_RETRIES {
        if attempt > 0 {
            let delay = TILE_FETCH_RETRY_DELAYS
                .get((attempt - 1) as usize)
                .copied()
                .unwrap_or(TILE_FETCH_RETRY_DELAYS[TILE_FETCH_RETRY_DELAYS.len() - 1]);
            tracing::debug!(
                attempt = attempt + 1,
                delay_ms = delay.as_millis() as u64,
                provider = %provider,
                z = z,
                y = y,
                x = x,
                "Retrying tile fetch"
            );
            std::thread::sleep(delay);
        }

        // TomTom takes its key in a header, which keeps it out of the URL. A
        // header rides along on a redirect, though, to whatever host it names
        // (ureq strips only `Authorization` and `Cookie`), so a keyed request
        // follows none: the 3xx is refused below instead.
        let key_header = tile_provider.key_header_value();
        let agent = ureq::Agent::config_builder()
            .timeout_global(Some(TILE_FETCH_TIMEOUT))
            .max_redirects(if key_header.is_some() { 0 } else { 10 })
            .build()
            .new_agent();

        let mut request = agent.get(&url);
        if let Some((header, key)) = key_header {
            request = request.header(header, key);
        }
        if let Some(validator) = if_none_match {
            request = request.header("If-None-Match", validator);
        }

        match request.call() {
            Ok(response) => {
                let latency_ms = start.elapsed().as_millis() as u64;

                // 304 arrives here as an ordinary Ok response - ureq only turns
                // 4xx/5xx into errors, and its redirect handling leaves a
                // body-less 3xx alone (verified against the live service).
                if response.status() == 304 {
                    // A 304 carries `Cache-Control` and `Age` too, and it is the
                    // response that runs every day after the first - so both the
                    // multi-value read and the age subtraction matter most here.
                    let policy = read_cache_policy(response.headers());
                    if let Some(s) = stats {
                        s.record_success(latency_ms);
                    }
                    tracing::debug!(
                        provider = %provider,
                        z = z, y = y, x = x,
                        "Cached tile revalidated (304), no body transferred"
                    );
                    return Ok(TileFetchResponse::NotModified { policy });
                }

                // Only a keyed request sees one (see `max_redirects` above).
                if response.status().is_redirection() {
                    if let Some(s) = stats {
                        s.record_error();
                    }
                    return Err(TileFetchError::status(
                        response.status().as_u16(),
                        "Provider redirected a keyed tile request; not following it".to_string(),
                    ));
                }

                // Sanitize content type - only allow whitelisted image types
                let raw_content_type = response
                    .headers()
                    .get("content-type")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or(DEFAULT_CONTENT_TYPE);

                let content_type = sanitize_content_type(raw_content_type);

                // Read before `into_body` consumes the response.
                let policy = read_cache_policy(response.headers());
                let etag = response
                    .headers()
                    .get("etag")
                    .and_then(|v| v.to_str().ok())
                    .map(str::to_string);

                let body = response.into_body().read_to_vec().map_err(|e| {
                    if let Some(s) = stats {
                        s.record_error();
                    }
                    // The provider answered; the body just did not arrive
                    // intact. Treated as transport, because a truncated read is
                    // a connection problem rather than a decision by the origin.
                    TileFetchError::transport(format!("Failed to read response body: {e}"))
                })?;

                if let Some(status) = arcgis_error_status(&body) {
                    if let Some(s) = stats {
                        s.record_error();
                    }
                    // Logged by code only: the body is the service's text.
                    return Err(TileFetchError::status(
                        status,
                        format!("Provider answered with an ArcGIS error (as HTTP {status})"),
                    ));
                }

                if let Some(s) = stats {
                    s.record_success(latency_ms);
                }

                return Ok(TileFetchResponse::Fetched(FetchedTile {
                    data: body,
                    content_type,
                    policy,
                    etag,
                }));
            }
            Err(e) => {
                if attempt < TILE_FETCH_MAX_RETRIES && is_retryable_error(&e) {
                    // ureq's error text can echo the request URL, key included.
                    tracing::debug!(
                        error = %tile_provider.redact(&e.to_string()),
                        attempt = attempt + 1,
                        provider = %provider,
                        "Tile fetch failed, will retry"
                    );
                    last_err = Some(classify_fetch_error(&e, tile_provider));
                    continue;
                }

                // Final attempt or non-retryable error
                if let Some(s) = stats {
                    s.record_error();
                }
                return Err(classify_fetch_error(&e, tile_provider));
            }
        }
    }

    // Should not be reached, but just in case
    if let Some(s) = stats {
        s.record_error();
    }
    Err(last_err.unwrap_or_else(|| TileFetchError::transport("Tile fetch failed".to_string())))
}

/// Response from the ArcGIS tilemap API.
#[derive(serde::Deserialize)]
pub(crate) struct TilemapResponse {
    /// Availability data: 0 = no data, 1 = real imagery.
    data: Vec<u8>,
}

/// Fetch tilemap data from the provider's tilemap API.
///
/// Returns a Vec<bool> where true = tile available, false = no data.
/// The vector contains TILEMAP_GRID_SIZE × TILEMAP_GRID_SIZE (16,384) entries.
pub(crate) fn fetch_tilemap(
    provider: &tile_providers::TileProvider,
    z: u32,
    base_y: u32,
    base_x: u32,
) -> Result<Vec<bool>, String> {
    let url = tile_providers::expand_tilemap_url(provider, z, base_y, base_x)
        .ok_or_else(|| "Provider has no tilemap URL configured".to_string())?;

    tracing::debug!(host = %provider.endpoint_host(), provider = %provider.name, z = z, base_y = base_y, base_x = base_x, "Fetching tilemap");

    let agent = ureq::Agent::config_builder()
        .timeout_global(Some(TILEMAP_FETCH_TIMEOUT))
        .build()
        .new_agent();

    let response = agent
        .get(&url)
        .call()
        .map_err(|e| provider.redact(&format!("Tilemap network error: {e}")))?;

    let body = response
        .into_body()
        .read_to_vec()
        .map_err(|e| format!("Failed to read tilemap response: {e}"))?;

    let tilemap_response: TilemapResponse =
        serde_json::from_slice(&body).map_err(|e| format!("Failed to parse tilemap JSON: {e}"))?;

    // Convert u8 (0/1) to bool
    let data: Vec<bool> = tilemap_response.data.into_iter().map(|v| v != 0).collect();

    let expected_len =
        (tilemap_cache::TILEMAP_GRID_SIZE * tilemap_cache::TILEMAP_GRID_SIZE) as usize;
    if data.len() != expected_len {
        return Err(format!(
            "Unexpected tilemap data length: got {}, expected {}",
            data.len(),
            expected_len
        ));
    }

    Ok(data)
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;
    use crate::config::imagery_services::{ImageryService, TOMTOM};
    use crate::test_http::{ok, redirect_to, LoopbackServer};

    /// A TomTom-like provider (key in a header) whose tiles come from `origin`.
    fn header_keyed_provider(origin: &str) -> tile_providers::TileProvider {
        let template: &'static str =
            Box::leak(format!("{origin}/tile/{{z}}/{{x}}/{{y}}").into_boxed_str());
        let service: &'static ImageryService = Box::leak(Box::new(ImageryService {
            url_template: template,
            ..TOMTOM
        }));
        let mut provider = tile_providers::from_custom(&crate::config::CustomTileProviderConfig {
            preset: None,
            cache_enabled: true,
            cache_ttl_days: None,
            id: "custom-0a1b2c3d".to_string(),
            name: "Keyed".to_string(),
            url_template: template.to_string(),
            api_key: "<your_api_key_here>".to_string(),
            attribution: "Test".to_string(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 19,
            attribution_notice: None,
            attribution_url: None,
            service_info_url: None,
            tilemap_url_template: None,
        });
        provider.service = Some(service);
        provider
    }

    /// Esri's answer to an expired key, as the live service sends it.
    #[test]
    fn an_arcgis_error_in_a_200_is_a_refusal_not_a_tile() {
        let body = br#"{"error":{"code":498,"message":"Token Invalid.","details":[]}}"#;
        let origin = LoopbackServer::start(ok("application/json", body));
        let provider = header_keyed_provider(&origin.url());
        let (_, _, contact) = crate::handle_tile_request(
            &provider,
            1,
            0,
            0,
            &std::sync::Arc::default(),
            &std::sync::Arc::default(),
            &std::sync::Arc::default(),
            &crate::config::CacheConfig::default(),
        );
        assert_eq!(contact, crate::TileContact::Refused);
        let result = fetch_tile_from_network(&provider, 1, 0, 0, None, None);
        assert_eq!(result.err().and_then(|e| e.status_code()), Some(401));
    }

    #[test]
    fn only_an_arcgis_error_body_reads_as_one() {
        let status =
            |code: u32| arcgis_error_status(format!(r#"{{"error":{{"code":{code}}}}}"#).as_bytes());
        assert_eq!(status(499), Some(401));
        assert_eq!(status(403), Some(403));
        assert_eq!(status(500), Some(500));
        assert_eq!(status(1), Some(502));
        assert_eq!(arcgis_error_status(b"\x89PNG"), None);
        assert_eq!(arcgis_error_status(b"{\"data\":[1]}"), None);
        assert_eq!(arcgis_error_status(b""), None);
    }

    #[test]
    fn a_key_in_a_header_does_not_follow_a_redirect_to_another_host() {
        let elsewhere = LoopbackServer::start(ok("image/png", b"\x89PNG"));
        let origin = LoopbackServer::start(redirect_to(&format!("{}/stolen", elsewhere.url())));
        let provider = header_keyed_provider(&origin.url());

        let result = fetch_tile_from_network(&provider, 1, 0, 0, None, None);

        assert_eq!(result.err().and_then(|e| e.status_code()), Some(302));
        let asked = origin.requests();
        assert_eq!(asked.len(), 1, "one request, no retry of a redirect");
        assert!(
            asked[0].contains("tomtom-api-key: <your_api_key_here>"),
            "the key goes to its own host"
        );
        assert!(
            elsewhere.requests().is_empty(),
            "and never on to the one the redirect names"
        );
    }

    #[test]
    fn a_key_in_a_header_goes_only_to_the_services_own_host() {
        let origin = LoopbackServer::start(ok("image/png", b"\x89PNG"));
        let mut provider = header_keyed_provider(&origin.url());
        // An entry pointed somewhere else than its service's endpoint.
        provider.url_template = format!(
            "http://localhost:{}/tile/{{z}}/{{x}}/{{y}}",
            origin.addr.port()
        );
        assert!(provider.key_header_value().is_none());
        let _ = fetch_tile_from_network(&provider, 1, 0, 0, None, None);
        let asked = origin.requests();
        assert!(!asked.is_empty());
        assert!(asked.iter().all(|head| !head.contains("tomtom-api-key")));
    }
}
