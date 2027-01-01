//! The network half of the tile path: one HTTP round trip for a tile or an
//! ArcGIS tilemap, with retries, cache directives and validators read off the
//! response, and every error and log line redacted of the provider's key.
//!
//! Split out of `lib.rs` (#157). The protocol handler, the cache and overzoom
//! stay there and call in through `fetch_tile_from_network` / `fetch_tilemap`.
//!
//! Transport (#833): all tile, tilemap, attribution, and reachability requests
//! share two pooled `reqwest::Client` instances backed by one long-lived Tokio
//! runtime (`tile-http`). `reqwest` 0.13 with `rustls` uses
//! `rustls-platform-verifier` (OS certificate store), `hyper-util` Happy
//! Eyeballs (IPv6/IPv4 address racing), OS system proxy settings, and HTTP/2
//! multiplexing.

use std::sync::OnceLock;
use std::time::Duration;

use crate::cache;
use crate::cache::tiles::CachePolicy;
use crate::{
    sanitize_content_type, tile_providers, tilemap_cache, FetchedTile, TileFetchError,
    TileFetchResponse, TileFetchStats, DEFAULT_CONTENT_TYPE,
};

/// HTTP request timeout for tile fetches.
pub(crate) const TILE_FETCH_TIMEOUT: Duration = Duration::from_secs(10);

/// TCP + TLS connect timeout so a blackholed host fails fast instead of
/// burning the entire per-request budget on every retry attempt.
pub(crate) const TILE_CONNECT_TIMEOUT: Duration = Duration::from_secs(5);

/// HTTP request timeout for tilemap API fetches.
pub(crate) const TILEMAP_FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// Maximum retry attempts for transient network errors (total attempts = 1 + TILE_FETCH_MAX_RETRIES).
pub(crate) const TILE_FETCH_MAX_RETRIES: u32 = 2;
/// Backoff delays between retries.
pub(crate) const TILE_FETCH_RETRY_DELAYS: [Duration; 2] =
    [Duration::from_millis(200), Duration::from_millis(500)];

/// Maximum response body size for a single raster tile (10 MiB, matching the
/// previous `ureq` cap so a misbehaving proxy or endpoint cannot OOM the app).
pub(crate) const MAX_TILE_BODY_BYTES: usize = 10 * 1024 * 1024;

/// Maximum response body size for tilemap JSON (128x128 grid is ~33 KiB).
pub(crate) const MAX_TILEMAP_BODY_BYTES: usize = 1024 * 1024;

/// Maximum response body size for service-info / attribution JSON (a few KiB).
pub(crate) const MAX_ATTRIBUTION_BODY_BYTES: usize = 1024 * 1024;

/// Maximum redirects followed by unkeyed requests.
const MAX_UNKEYED_REDIRECTS: usize = 10;

/// Typed cause of a tile transport failure, emitted on `tile-transport-error`
/// so the UI can distinguish browser-offline from TLS/firewall/antivirus blocks.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
#[serde(rename_all = "snake_case")]
pub(crate) enum TileTransportCause {
    Timeout,
    Tls,
    Dns,
    Refused,
    Dropped,
    Unknown,
}

impl TileTransportCause {
    /// Non-zero discriminant stored in `TileFetchStats`'s atomic offline latch.
    pub(crate) const fn code(self) -> u8 {
        match self {
            Self::Timeout => 1,
            Self::Tls => 2,
            Self::Dns => 3,
            Self::Refused => 4,
            Self::Dropped => 5,
            Self::Unknown => 6,
        }
    }
}

/// Failure reading a bounded HTTP response body.
pub(crate) enum BodyReadError {
    Oversized { limit: usize },
    Transport(reqwest::Error),
}

/// Stream a `reqwest::Response` body up to `max_bytes`, rejecting oversized
/// responses upfront via `Content-Length` and while reading chunks.
pub(crate) async fn read_body_limited(
    mut response: reqwest::Response,
    max_bytes: usize,
) -> Result<Vec<u8>, BodyReadError> {
    if let Some(len) = response.content_length() {
        if len > max_bytes as u64 {
            return Err(BodyReadError::Oversized { limit: max_bytes });
        }
    }

    let initial_cap = response
        .content_length()
        .and_then(|n| usize::try_from(n).ok())
        .map_or(0, |n| n.min(max_bytes));
    let mut buf = Vec::with_capacity(initial_cap);
    while let Some(chunk) = response.chunk().await.map_err(BodyReadError::Transport)? {
        if buf.len().saturating_add(chunk.len()) > max_bytes {
            return Err(BodyReadError::Oversized { limit: max_bytes });
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(buf)
}

/// Event payload emitted on `tile-transport-error`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub(crate) struct TileTransportErrorPayload {
    pub(crate) cause: TileTransportCause,
}

/// Long-lived Tokio runtime shared by all tile HTTP clients so pooled
/// connections and HTTP/2 drivers always live on one runtime.
pub(crate) fn tile_http_runtime() -> Result<&'static tokio::runtime::Runtime, String> {
    static RUNTIME: OnceLock<Result<tokio::runtime::Runtime, String>> = OnceLock::new();
    RUNTIME
        .get_or_init(|| {
            tokio::runtime::Builder::new_multi_thread()
                .worker_threads(2)
                .thread_name("tile-http")
                .enable_all()
                .build()
                .map_err(|e| format!("Could not initialize tile HTTP runtime: {e}"))
        })
        .as_ref()
        .map_err(Clone::clone)
}

fn is_https_downgrade(previous_scheme: &str, next_scheme: &str) -> bool {
    previous_scheme.eq_ignore_ascii_case("https") && next_scheme.eq_ignore_ascii_case("http")
}

fn unkeyed_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= MAX_UNKEYED_REDIRECTS {
            return attempt.error("too many redirects");
        }
        if attempt
            .previous()
            .last()
            .is_some_and(|prev| is_https_downgrade(prev.scheme(), attempt.url().scheme()))
        {
            return attempt.error("refusing https to http redirect downgrade");
        }
        attempt.follow()
    })
}

fn build_tile_http_client(follow_redirects: bool) -> Result<reqwest::Client, String> {
    let redirect = if follow_redirects {
        unkeyed_redirect_policy()
    } else {
        reqwest::redirect::Policy::none()
    };
    reqwest::Client::builder()
        .no_gzip()
        .redirect(redirect)
        .retry(reqwest::retry::never())
        .connect_timeout(TILE_CONNECT_TIMEOUT)
        .pool_idle_timeout(Some(Duration::from_mins(1)))
        .pool_max_idle_per_host(6)
        .user_agent(format!("Stalagmight/{}", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| format!("Could not initialize tile HTTP client: {e}"))
}

/// Shared pooled `reqwest::Client` for tile, tilemap, attribution, and
/// reachability requests.
///
/// Two clients exist because redirect policy is per-client:
/// - `follow_redirects = true`: unkeyed requests (Esri, public endpoints);
///   follows up to 10 hops while refusing `https -> http` downgrades.
/// - `follow_redirects = false`: header-keyed requests (e.g. TomTom), because
///   `reqwest` strips only `Authorization` and `Cookie` across redirects.
///
/// Note: OS system-proxy configuration and root CAs are snapshotted when the
/// client is first initialized (standard trade-off for connection pooling);
/// system proxy or CA changes take effect on next app launch.
pub(crate) fn tile_http_client(follow_redirects: bool) -> Result<&'static reqwest::Client, String> {
    static UNKEYED: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();
    static KEYED: OnceLock<Result<reqwest::Client, String>> = OnceLock::new();

    let cell = if follow_redirects { &UNKEYED } else { &KEYED };
    cell.get_or_init(|| build_tile_http_client(follow_redirects))
        .as_ref()
        .map_err(Clone::clone)
}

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

fn any_in_tree(
    error: &(dyn std::error::Error + 'static),
    test: impl Fn(&(dyn std::error::Error + 'static)) -> bool,
) -> bool {
    let mut pending = vec![error];
    while let Some(link) = pending.pop() {
        if test(link) {
            return true;
        }
        if let Some(wrapped) = link
            .downcast_ref::<std::io::Error>()
            .and_then(std::io::Error::get_ref)
        {
            pending.push(wrapped);
        } else {
            pending.extend(link.source());
        }
    }
    false
}

fn io_kind(link: &(dyn std::error::Error + 'static)) -> Option<std::io::ErrorKind> {
    link.downcast_ref::<std::io::Error>()
        .map(std::io::Error::kind)
}

fn is_tls_failure(error: &(dyn std::error::Error + 'static)) -> bool {
    any_in_tree(error, <dyn std::error::Error>::is::<rustls::Error>)
}

fn is_dropped_link(link: &(dyn std::error::Error + 'static)) -> bool {
    if let Some(hyper) = link.downcast_ref::<hyper::Error>() {
        if hyper.is_incomplete_message()
            || hyper.is_canceled()
            || hyper.is_closed()
            || hyper.is_body_write_aborted()
        {
            return true;
        }
    }
    matches!(
        io_kind(link),
        Some(
            std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::BrokenPipe
                | std::io::ErrorKind::NotConnected
                | std::io::ErrorKind::UnexpectedEof
                | std::io::ErrorKind::ConnectionRefused
                | std::io::ErrorKind::NetworkUnreachable
                | std::io::ErrorKind::HostUnreachable
        )
    )
}

#[derive(Debug, Clone, Copy, Default)]
struct TransportFlags {
    timeout: bool,
    dns: bool,
    connect: bool,
}

/// Classify a `reqwest::Error` by walking its typed error tree rather than
/// matching error text (mirrors `stalagmight-speleodb`'s classifier).
pub(crate) fn transport_cause(error: &reqwest::Error) -> TileTransportCause {
    cause_of_tree(
        error,
        TransportFlags {
            timeout: error.is_timeout(),
            dns: error.is_dns(),
            connect: error.is_connect(),
        },
    )
}

fn cause_of_tree(
    error: &(dyn std::error::Error + 'static),
    flags: TransportFlags,
) -> TileTransportCause {
    if flags.timeout
        || any_in_tree(error, |link| {
            io_kind(link) == Some(std::io::ErrorKind::TimedOut)
        })
    {
        TileTransportCause::Timeout
    } else if flags.dns {
        TileTransportCause::Dns
    } else if is_tls_failure(error) {
        TileTransportCause::Tls
    } else if flags.connect {
        TileTransportCause::Refused
    } else if any_in_tree(error, is_dropped_link) {
        TileTransportCause::Dropped
    } else {
        TileTransportCause::Unknown
    }
}

/// Whether a transport failure is worth retrying.
///
/// TLS handshake / certificate errors will not self-heal on a 200ms retry, so
/// failing fast surfaces the exact cause without tripling latency.
pub(crate) fn is_retryable_cause(cause: TileTransportCause) -> bool {
    !matches!(cause, TileTransportCause::Tls)
}

fn classify_reqwest_error(
    err: reqwest::Error,
    provider: &tile_providers::TileProvider,
) -> TileFetchError {
    let cause = transport_cause(&err);
    // Redirect loops / downgrade refusals and builder errors are deterministic
    // and must not trigger retry amplification.
    let retryable = !err.is_redirect() && !err.is_builder() && is_retryable_cause(cause);
    let message = provider.redact(&format!("Network error: {}", err.without_url()));
    TileFetchError::transport_with_cause_retryable(cause, retryable, message)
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
/// (excluding TLS/certificate failures) with exponential backoff (200ms, 500ms).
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

    let key_header = tile_provider.key_header_value();
    let runtime = tile_http_runtime()
        .map_err(|e| TileFetchError::transport_with_cause(TileTransportCause::Unknown, e))?;
    let client = tile_http_client(key_header.is_none())
        .map_err(|e| TileFetchError::transport_with_cause(TileTransportCause::Unknown, e))?;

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

        let attempt_result = runtime.block_on(async {
            let mut request = client.get(&url).timeout(TILE_FETCH_TIMEOUT);
            if let Some((header, key)) = key_header {
                request = request.header(header, key);
            }
            if let Some(validator) = if_none_match {
                request = request.header("If-None-Match", validator);
            }

            let response = request
                .send()
                .await
                .map_err(|e| classify_reqwest_error(e, tile_provider))?;

            let status = response.status();
            let headers = response.headers().clone();

            if status == http::StatusCode::NOT_MODIFIED {
                let policy = read_cache_policy(&headers);
                return Ok(TileFetchResponse::NotModified { policy });
            }

            // Only a keyed request sees a 3xx (see `Policy::none()` above).
            if status.is_redirection() {
                return Err(TileFetchError::status(
                    status.as_u16(),
                    "Provider redirected a keyed tile request; not following it".to_string(),
                ));
            }

            if !status.is_success() {
                return Err(TileFetchError::status(
                    status.as_u16(),
                    format!("Network error: http status: {}", status.as_u16()),
                ));
            }

            let raw_content_type = headers
                .get("content-type")
                .and_then(|v| v.to_str().ok())
                .unwrap_or(DEFAULT_CONTENT_TYPE);
            let content_type = sanitize_content_type(raw_content_type);
            let policy = read_cache_policy(&headers);
            let etag = headers
                .get("etag")
                .and_then(|v| v.to_str().ok())
                .map(str::to_string);

            let body = read_body_limited(response, MAX_TILE_BODY_BYTES)
                .await
                .map_err(|e| match e {
                    BodyReadError::Oversized { limit } => TileFetchError::status(
                        502,
                        format!("Tile response exceeded maximum size ({limit} bytes)"),
                    ),
                    BodyReadError::Transport(err) => classify_reqwest_error(err, tile_provider),
                })?;

            if let Some(err_status) = arcgis_error_status(&body) {
                // Logged by code only: the body is the service's text.
                return Err(TileFetchError::status(
                    err_status,
                    format!("Provider answered with an ArcGIS error (as HTTP {err_status})"),
                ));
            }

            Ok(TileFetchResponse::Fetched(FetchedTile {
                data: body,
                content_type,
                policy,
                etag,
            }))
        });

        match attempt_result {
            Ok(TileFetchResponse::NotModified { policy }) => {
                let latency_ms = start.elapsed().as_millis() as u64;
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
            Ok(TileFetchResponse::Fetched(fetched)) => {
                let latency_ms = start.elapsed().as_millis() as u64;
                if let Some(s) = stats {
                    s.record_success(latency_ms);
                }
                return Ok(TileFetchResponse::Fetched(fetched));
            }
            Err(err) => {
                if attempt < TILE_FETCH_MAX_RETRIES && err.is_retryable() {
                    tracing::debug!(
                        error = %err,
                        cause = ?err.transport_cause(),
                        attempt = attempt + 1,
                        provider = %provider,
                        "Tile fetch failed, will retry"
                    );
                    last_err = Some(err);
                    continue;
                }

                // Final attempt or non-retryable error (HTTP status or TLS failure).
                if let Some(s) = stats {
                    s.record_error();
                }
                return Err(err);
            }
        }
    }

    // Should not be reached, but just in case.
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
/// The vector contains TILEMAP_GRID_SIZE * TILEMAP_GRID_SIZE (16,384) entries.
pub(crate) fn fetch_tilemap(
    provider: &tile_providers::TileProvider,
    z: u32,
    base_y: u32,
    base_x: u32,
) -> Result<Vec<bool>, String> {
    let url = tile_providers::expand_tilemap_url(provider, z, base_y, base_x)
        .ok_or_else(|| "Provider has no tilemap URL configured".to_string())?;

    tracing::debug!(host = %provider.endpoint_host(), provider = %provider.name, z = z, base_y = base_y, base_x = base_x, "Fetching tilemap");

    let runtime = tile_http_runtime()?;
    let client = tile_http_client(true)?;

    let body = runtime.block_on(async {
        let response = client
            .get(&url)
            .timeout(TILEMAP_FETCH_TIMEOUT)
            .send()
            .await
            .map_err(|e| provider.redact(&format!("Tilemap network error: {}", e.without_url())))?;

        if !response.status().is_success() {
            return Err(format!(
                "Tilemap network error: http status: {}",
                response.status().as_u16()
            ));
        }

        read_body_limited(response, MAX_TILEMAP_BODY_BYTES)
            .await
            .map_err(|e| match e {
                BodyReadError::Oversized { limit } => {
                    format!("Tilemap response exceeded maximum size ({limit} bytes)")
                }
                BodyReadError::Transport(err) => provider.redact(&format!(
                    "Failed to read tilemap response: {}",
                    err.without_url()
                )),
            })
    })?;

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
    use std::io::{Read, Write};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Arc;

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

    fn unkeyed_provider(origin: &str) -> tile_providers::TileProvider {
        tile_providers::from_custom(&crate::config::CustomTileProviderConfig {
            preset: None,
            cache_enabled: true,
            cache_ttl_days: None,
            id: "custom-unkeyed".to_string(),
            name: "Unkeyed".to_string(),
            url_template: format!("{origin}/tile/{{z}}/{{x}}/{{y}}"),
            api_key: String::new(),
            attribution: "Test".to_string(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 19,
            attribution_notice: None,
            attribution_url: None,
            service_info_url: None,
            tilemap_url_template: None,
        })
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
            &Arc::default(),
            &Arc::default(),
            &Arc::default(),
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

    #[test]
    fn unkeyed_tile_request_follows_redirect() {
        let target = LoopbackServer::start(ok("image/png", b"\x89PNG-target"));
        let origin = LoopbackServer::start(redirect_to(&format!("{}/moved", target.url())));
        let provider = unkeyed_provider(&origin.url());

        let resp = fetch_tile_from_network(&provider, 1, 0, 0, None, None).unwrap();
        assert!(matches!(resp, TileFetchResponse::Fetched(_)));
        if let TileFetchResponse::Fetched(tile) = resp {
            assert_eq!(tile.data, b"\x89PNG-target");
            assert_eq!(tile.content_type, "image/png");
        }
        assert_eq!(target.requests().len(), 1);
    }

    #[test]
    fn not_modified_304_returns_refreshed_policy() {
        let resp_bytes = b"HTTP/1.1 304 Not Modified\r\nCache-Control: max-age=3600\r\nConnection: close\r\n\r\n".to_vec();
        let origin = LoopbackServer::start(resp_bytes);
        let provider = unkeyed_provider(&origin.url());

        let resp = fetch_tile_from_network(&provider, 1, 0, 0, None, Some("\"etag-1\"")).unwrap();
        assert!(matches!(resp, TileFetchResponse::NotModified { .. }));
        if let TileFetchResponse::NotModified { policy } = resp {
            assert_eq!(policy.max_age_seconds, Some(3600));
        }
        let reqs = origin.requests();
        assert_eq!(reqs.len(), 1);
        assert!(reqs[0].contains("if-none-match: \"etag-1\""));
    }

    #[test]
    fn http_error_statuses_are_not_retried() {
        for (status_line, expected_code) in [
            ("404 Not Found", 404u16),
            ("500 Internal Server Error", 500u16),
        ] {
            let resp =
                format!("HTTP/1.1 {status_line}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n")
                    .into_bytes();
            let origin = LoopbackServer::start(resp);
            let provider = unkeyed_provider(&origin.url());

            let err = fetch_tile_from_network(&provider, 1, 0, 0, None, None).unwrap_err();
            assert_eq!(err.status_code(), Some(expected_code));
            assert_eq!(err.transport_cause(), None);
            assert_eq!(
                origin.requests().len(),
                1,
                "HTTP {expected_code} must not be retried"
            );
        }
    }

    #[test]
    fn shared_client_reuses_keep_alive_tcp_connection() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_bg = Arc::clone(&accepts);

        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            accepts_bg.fetch_add(1, Ordering::SeqCst);
            let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
            for _ in 0..2 {
                let mut head = Vec::new();
                let mut byte = [0u8; 1];
                while !head.ends_with(b"\r\n\r\n") {
                    if stream.read(&mut byte).unwrap_or(0) == 0 {
                        return;
                    }
                    head.push(byte[0]);
                }
                let body = b"\x89PNG";
                let reply = format!(
                    "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: keep-alive\r\n\r\n",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes());
                let _ = stream.write_all(body);
                let _ = stream.flush();
            }
        });

        let provider = unkeyed_provider(&format!("http://{addr}"));
        assert!(fetch_tile_from_network(&provider, 1, 0, 0, None, None).is_ok());
        assert!(fetch_tile_from_network(&provider, 1, 0, 1, None, None).is_ok());
        handle.join().unwrap();

        assert_eq!(
            accepts.load(Ordering::SeqCst),
            1,
            "two sequential fetches to the same host must reuse the pooled TCP connection"
        );
    }

    #[test]
    fn tls_handshake_failure_is_classified_as_tls_and_not_retried() {
        // An HTTPS request to a peer that answers immediately in plaintext fails
        // inside rustls without waiting for any timeout.
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let addr = listener.local_addr().unwrap();
        let accepts = Arc::new(AtomicUsize::new(0));
        let accepts_bg = Arc::clone(&accepts);

        let handle = std::thread::spawn(move || {
            let _ = listener.set_nonblocking(false);
            if let Ok((mut stream, _)) = listener.accept() {
                accepts_bg.fetch_add(1, Ordering::SeqCst);
                let mut buf = [0u8; 256];
                let _ = stream.set_read_timeout(Some(Duration::from_secs(2)));
                let _ = stream.read(&mut buf);
                let _ = stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 0\r\n\r\n");
                let _ = stream.flush();
            }
        });

        let provider = unkeyed_provider(&format!("https://{addr}"));
        let err = fetch_tile_from_network(&provider, 1, 0, 0, None, None).unwrap_err();
        handle.join().unwrap();

        assert_eq!(err.status_code(), None);
        assert_eq!(err.transport_cause(), Some(TileTransportCause::Tls));
        assert_eq!(
            accepts.load(Ordering::SeqCst),
            1,
            "TLS failure must not be retried"
        );
    }

    #[test]
    fn cause_of_tree_classifies_every_transport_failure_kind() {
        let timeout_io = std::io::Error::new(std::io::ErrorKind::TimedOut, "timed out");
        assert_eq!(
            cause_of_tree(&timeout_io, TransportFlags::default()),
            TileTransportCause::Timeout
        );

        let other_io = std::io::Error::other("other");
        assert_eq!(
            cause_of_tree(
                &other_io,
                TransportFlags {
                    timeout: true,
                    dns: true,
                    connect: true,
                }
            ),
            TileTransportCause::Timeout
        );
        assert_eq!(
            cause_of_tree(
                &other_io,
                TransportFlags {
                    dns: true,
                    ..TransportFlags::default()
                }
            ),
            TileTransportCause::Dns
        );

        let tls_wrapped = std::io::Error::other(rustls::Error::General("bad cert".to_string()));
        assert_eq!(
            cause_of_tree(
                &tls_wrapped,
                TransportFlags {
                    connect: true,
                    ..TransportFlags::default()
                }
            ),
            TileTransportCause::Tls
        );
        assert!(!is_retryable_cause(TileTransportCause::Tls));
        assert!(is_retryable_cause(TileTransportCause::Timeout));
        assert!(is_retryable_cause(TileTransportCause::Refused));

        assert_eq!(
            cause_of_tree(
                &other_io,
                TransportFlags {
                    connect: true,
                    ..TransportFlags::default()
                }
            ),
            TileTransportCause::Refused
        );

        let reset_io = std::io::Error::new(std::io::ErrorKind::ConnectionReset, "reset");
        assert_eq!(
            cause_of_tree(&reset_io, TransportFlags::default()),
            TileTransportCause::Dropped
        );

        assert_eq!(
            cause_of_tree(&other_io, TransportFlags::default()),
            TileTransportCause::Unknown
        );
    }

    #[test]
    fn https_downgrade_redirect_predicate_blocks_only_https_to_http() {
        assert!(is_https_downgrade("https", "http"));
        assert!(is_https_downgrade("HTTPS", "HTTP"));
        assert!(!is_https_downgrade("https", "https"));
        assert!(!is_https_downgrade("http", "http"));
        assert!(!is_https_downgrade("http", "https"));
    }

    #[test]
    fn redirect_loop_is_not_retried() {
        let server = LoopbackServer::start(
            b"HTTP/1.1 302 Found\r\nLocation: /loop\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                .to_vec(),
        );
        let provider = unkeyed_provider(&server.url());
        let result = fetch_tile_from_network(&provider, 1, 0, 0, None, None);
        assert!(result.is_err());
        let seen = server.requests();
        // 1 initial + up to MAX_UNKEYED_REDIRECTS hops = 11 max; retrying would
        // amplify to 33 requests.
        assert!(
            seen.len() <= MAX_UNKEYED_REDIRECTS + 1,
            "redirect loop should not be retried, got {} requests",
            seen.len()
        );
    }

    #[test]
    fn oversized_tile_response_is_rejected_without_retries() {
        // Test Content-Length upfront rejection (without having to send 10 MiB over loopback).
        let cl_resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            MAX_TILE_BODY_BYTES + 1
        )
        .into_bytes();
        let cl_server = LoopbackServer::start(cl_resp);
        let cl_provider = unkeyed_provider(&cl_server.url());
        let cl_res = fetch_tile_from_network(&cl_provider, 1, 0, 0, None, None);
        assert!(matches!(cl_res, Err(ref e) if e.to_string().contains("maximum size")));
        assert_eq!(cl_server.requests().len(), 1);

        // Also verify streaming rejection when Content-Length is omitted (EOF-delimited body).
        let runtime = tile_http_runtime().unwrap();
        let client = tile_http_client(true).unwrap();
        let stream_server = LoopbackServer::start(
            b"HTTP/1.1 200 OK\r\nContent-Type: image/png\r\nConnection: close\r\n\r\n0123456789abcdef"
                .to_vec(),
        );
        let res = runtime.block_on(async {
            let resp = client
                .get(format!("{}/stream", stream_server.url()))
                .send()
                .await
                .unwrap();
            read_body_limited(resp, 8).await
        });
        assert!(matches!(res, Err(BodyReadError::Oversized { limit: 8 })));
    }
}
