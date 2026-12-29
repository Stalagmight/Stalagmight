//! Live data-source attribution for tile providers.
//!
//! The built-in Mapbox Satellite credit is fixed (Mapbox publishes it, with the
//! logo, as a requirement rather than a live value), so for it this module only
//! hands the compiled-in links and logo to the frontend. The live part below
//! exists for ArcGIS services a user adds (the Esri World Imagery template sets
//! `service_info_url`):
//!
//! Esri requires the *names of the sources* behind its imagery to stay visible
//! wherever that imagery is drawn, and tells integrators to read those names
//! from the service at runtime rather than hard-coding them, because the list
//! changes. See
//! <https://developers.arcgis.com/documentation/esri-and-data-attribution/interactive-maps/>.
//!
//! This module does exactly that: it GETs the provider's service-metadata
//! endpoint (`service_info_url`) and reads `copyrightText`. The result is cached
//! in memory with a long TTL - the string changes on the order of once a year,
//! so re-asking more often than daily is pure noise.
//!
//! **It never fails outward.** Offline, timed out, or malformed, the caller gets
//! the registry's own `attribution` string with `live: false`. Attribution that
//! degrades to a slightly stale-but-correct list beats attribution that
//! disappears when the network does, and this app is expected to run offline in
//! the field.
//!
//! The separate "Powered by Esri" notice is carried here too, but only so the
//! frontend can fetch both in one call - that one is allowed to live behind a
//! menu or button, and the app credits it in the About dialog.
//!
//! TomTom asks the same of its credit (terms cl. 17.3: read it from the
//! Copyright API), so for TomTom imagery the live text is the caption endpoint's
//! `copyrightsCaption`, read with the key in its header, plus the imagery
//! supplier's credit the caption leaves out (`ImageryService::caption_suffix`).

use std::collections::HashMap;
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::tile_providers::{same_origin, AttributionLink, TileProvider};

/// HTTP request timeout for the service-metadata fetch.
///
/// Deliberately short: this is decoration on a map that is already drawing, and
/// the fallback is a correct string. Blocking a worker thread for longer buys
/// nothing.
const ATTRIBUTION_FETCH_TIMEOUT: Duration = Duration::from_secs(5);

/// How long a fetched attribution string is trusted before it is re-fetched.
const ATTRIBUTION_TTL: Duration = Duration::from_hours(24);

/// How long a *failed* fetch suppresses further attempts.
///
/// Without this, a map panning offline re-attempts (and re-blocks for the
/// timeout) on every call. The fallback string is already being displayed, so
/// there is nothing to gain from retrying tightly.
const ATTRIBUTION_FAILURE_BACKOFF: Duration = Duration::from_mins(5);

/// Characters removed from a remote attribution before it is displayed.
///
/// `char::is_control` alone is Unicode category Cc only, which leaves the
/// format and separator characters that matter most for a credit line: U+202E
/// RIGHT-TO-LEFT OVERRIDE can reverse the rendered source names, and U+2028
/// breaks the layout. Neither is an injection - React escapes the string - but
/// both defeat the display integrity this module exists to provide.
fn is_display_hostile(c: char) -> bool {
    c.is_control()
        || matches!(c,
            '\u{200B}'..='\u{200F}'   // zero-width + LRM/RLM
            | '\u{202A}'..='\u{202E}' // bidi embedding/override
            | '\u{2060}'..='\u{206F}' // word joiner, invisible ops, bidi isolates
            | '\u{2028}' | '\u{2029}' // line / paragraph separator
            | '\u{FEFF}'               // BOM / zero-width no-break space
        )
}

/// Ceiling on the attribution string, in characters.
///
/// `copyrightText` is remote text that ends up in a DOM node and a `title=`
/// tooltip. React escapes it, so this is not an injection guard - it is a size
/// guard: a compromised or misconfigured endpoint should not be able to put
/// megabytes into the layout, or into the `split(',')` the collapsed chip runs
/// over it. Esri's own line is ~66 characters, so the cap is ~8x the real thing.
const MAX_ATTRIBUTION_CHARS: usize = 512;

/// Attribution for one tile provider, as handed to the frontend.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TileAttribution {
    /// Provider this describes (e.g. "esri").
    pub provider: String,
    /// Data-source names. MUST be displayed wherever the imagery is drawn.
    pub text: String,
    /// Provider notice ("Powered by Esri"), which may live behind a button.
    pub notice: Option<String>,
    /// Brand URL for `notice`.
    pub notice_url: Option<String>,
    /// `text` as linked parts, when the provider requires links (Mapbox). Empty
    /// for a provider whose credit is plain text.
    #[serde(default)]
    pub links: Vec<AttributionLink>,
    /// A logo the provider requires on the map (`"mapbox"`), if any.
    #[serde(default)]
    pub logo: Option<String>,
    /// `true` when `text` came from the provider's live service metadata,
    /// `false` when it is the compiled-in fallback.
    pub live: bool,
}

/// Service-metadata response. ArcGIS returns a large document; the only field
/// that matters here is the copyright line. A TomTom caption carries it as
/// `copyrightsCaption`.
#[derive(Deserialize)]
struct ServiceInfo {
    #[serde(rename = "copyrightText")]
    copyright_text: Option<String>,
    #[serde(rename = "copyrightsCaption")]
    copyrights_caption: Option<String>,
}

/// What the cache remembers about one provider.
enum CacheEntry {
    /// A live string, good until `fetched_at + ATTRIBUTION_TTL`.
    Live { text: String, fetched_at: Instant },
    /// A failed attempt; do not retry until `failed_at + ATTRIBUTION_FAILURE_BACKOFF`.
    Failed { failed_at: Instant },
}

static CACHE: OnceLock<Mutex<HashMap<String, CacheEntry>>> = OnceLock::new();

fn cache() -> &'static Mutex<HashMap<String, CacheEntry>> {
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Read the credit from a provider's service-metadata or caption endpoint,
/// sending `key_header` (name, key) with the request when given.
fn fetch_copyright_text(url: &str, key_header: Option<(&str, &str)>) -> Result<String, String> {
    let host = reqwest::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_string))
        .unwrap_or_default();
    tracing::debug!(host = %host, "Fetching tile attribution");

    // A key in a header rides along on a redirect, to whatever host it names
    // (reqwest strips only `Authorization` and `Cookie`), so a keyed request
    // uses the no-redirect client and refuses 3xx responses below.
    let runtime = crate::tile_network::tile_http_runtime()?;
    let client = crate::tile_network::tile_http_client(key_header.is_none())?;

    let body = runtime.block_on(async {
        let mut request = client.get(url).timeout(ATTRIBUTION_FETCH_TIMEOUT);
        if let Some((header, key)) = key_header {
            request = request.header(header, key);
        }
        let response = request
            .send()
            .await
            .map_err(|e| format!("Attribution network error: {}", e.without_url()))?;
        if response.status().is_redirection() {
            return Err(format!(
                "Attribution endpoint redirected ({}); not following it with the key",
                response.status().as_u16()
            ));
        }
        if !response.status().is_success() {
            return Err(format!(
                "Attribution network error: http status: {}",
                response.status().as_u16()
            ));
        }

        crate::tile_network::read_body_limited(
            response,
            crate::tile_network::MAX_ATTRIBUTION_BODY_BYTES,
        )
        .await
        .map_err(|e| match e {
            crate::tile_network::BodyReadError::Oversized { limit } => {
                format!("Attribution response exceeded maximum size ({limit} bytes)")
            }
            crate::tile_network::BodyReadError::Transport(err) => {
                format!("Failed to read attribution response: {}", err.without_url())
            }
        })
    })?;

    parse_copyright_text(&body)
}

/// Parse `copyrightText` out of a service-metadata body.
///
/// Split from the network call so the parse is testable without a server.
fn parse_copyright_text(body: &[u8]) -> Result<String, String> {
    let info: ServiceInfo = serde_json::from_slice(body)
        .map_err(|e| format!("Failed to parse attribution JSON: {e}"))?;

    // Hostile characters are REPLACED with a space, not deleted. Deleting them
    // merges the names either side: a plausible multi-line `copyrightText` of
    // "Source: Esri\nVantor" became "Source: EsriVantor", i.e. a fabricated
    // source name in a credit that is supposed to be exact - and it is the name
    // `primarySourceName` then puts on the collapsed chip.
    let cleaned: String = info
        .copyright_text
        .filter(|text| !text.trim().is_empty())
        .or(info.copyrights_caption)
        .unwrap_or_default()
        .chars()
        .map(|c| if is_display_hostile(c) { ' ' } else { c })
        .collect();

    // Collapse the runs that replacement can create, then bound the length.
    let mut text: String = cleaned.split_whitespace().collect::<Vec<_>>().join(" ");

    if text.chars().count() > MAX_ATTRIBUTION_CHARS {
        // Marked, not silently clipped: a truncated credit displayed as though
        // complete is worse than one that says it was cut.
        text = text
            .chars()
            .take(MAX_ATTRIBUTION_CHARS - 1)
            .collect::<String>()
            .trim_end()
            .to_string();
        text.push('\u{2026}');
    }

    if text.is_empty() {
        // An empty copyright line is not an attribution - fall back rather than
        // display nothing where names are required.
        return Err("Service metadata carried no copyrightText".to_string());
    }

    Ok(text)
}

/// The attribution for an unknown provider: nothing to credit, but a
/// well-formed answer rather than an error to render around.
pub fn unknown_provider_attribution(provider_name: &str) -> TileAttribution {
    TileAttribution {
        provider: provider_name.to_string(),
        text: String::new(),
        notice: None,
        notice_url: None,
        links: Vec::new(),
        logo: None,
        live: false,
    }
}

/// Resolve the attribution for one provider.
///
/// Blocking: run it off the UI thread. Returns the compiled-in fallback for an
/// offline machine, or a provider with no metadata endpoint - never an error.
pub fn get_attribution(provider: &TileProvider) -> TileAttribution {
    let fallback = |live_text: Option<String>| TileAttribution {
        provider: provider.name.clone(),
        live: live_text.is_some(),
        // A live string replaces the plain text, so the links (which spell the
        // compiled-in text) only travel with the compiled-in text.
        links: if live_text.is_some() {
            Vec::new()
        } else {
            provider.attribution_links.clone()
        },
        text: live_text.unwrap_or_else(|| provider.attribution.clone()),
        notice: provider.attribution_notice.clone(),
        notice_url: provider.attribution_url.clone(),
        logo: provider.attribution_logo.clone(),
    };

    // A provider that cannot draw imagery needs no credit refreshed, and a
    // keyed caption request without the key would only be refused.
    if !provider.available() {
        return fallback(None);
    }
    let caption = provider.service.and_then(|s| s.caption_url);
    let Some(url) = caption.or(provider.service_info_url.as_deref()) else {
        return fallback(None);
    };
    // The caption is read with the tile key, and only from the tile endpoint's
    // own origin: a key given for one host is not handed to another.
    let key_header = provider
        .key_header_value()
        .filter(|_| caption.is_some() && same_origin(url, &provider.url_template));
    let suffix = caption
        .and(provider.service.and_then(|s| s.caption_suffix))
        .unwrap_or_default();
    let fallback = |live_text: Option<String>| fallback(live_text.map(|text| text + suffix));

    // Keyed by provider AND endpoint: a custom provider keeps its id while the
    // user edits it, and the old endpoint's answer must not outlive the edit.
    // And by the key a caption is read with, so correcting a wrong one does not
    // wait out the failure it got (a hash: this map is in memory only, but it
    // need not hold the key itself).
    let key_revision = key_header.map_or(0, |(_, key)| {
        use std::hash::{Hash, Hasher};
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        key.hash(&mut hasher);
        hasher.finish()
    });
    let cache_key = format!("{}\n{url}\n{key_revision:016x}", provider.name);

    // Cache hit, or a recent failure we agreed not to retry yet.
    {
        // A poisoned lock means some other thread panicked mid-update. The cache
        // holds nothing that cannot be re-fetched, so treat it as a miss rather
        // than propagating the panic into every future call.
        if let Ok(guard) = cache().lock() {
            match guard.get(&cache_key) {
                Some(CacheEntry::Live { text, fetched_at })
                    if fetched_at.elapsed() < ATTRIBUTION_TTL =>
                {
                    return fallback(Some(text.clone()));
                }
                Some(CacheEntry::Failed { failed_at })
                    if failed_at.elapsed() < ATTRIBUTION_FAILURE_BACKOFF =>
                {
                    return fallback(None);
                }
                _ => {}
            }
        }
    }

    match fetch_copyright_text(url, key_header) {
        Ok(text) => {
            if let Ok(mut guard) = cache().lock() {
                guard.insert(
                    cache_key,
                    CacheEntry::Live {
                        text: text.clone(),
                        fetched_at: Instant::now(),
                    },
                );
            }
            tracing::debug!(provider = %provider.name, attribution = %text, "Live tile attribution");
            fallback(Some(text))
        }
        Err(e) => {
            if let Ok(mut guard) = cache().lock() {
                guard.insert(
                    cache_key,
                    CacheEntry::Failed {
                        failed_at: Instant::now(),
                    },
                );
            }
            tracing::debug!(
                provider = %provider.name,
                error = %e,
                "Tile attribution fetch failed; using compiled-in source names"
            );
            fallback(None)
        }
    }
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    #[test]
    fn a_keyed_caption_request_does_not_follow_a_redirect() {
        use crate::test_http::{ok, redirect_to, LoopbackServer};
        let elsewhere = LoopbackServer::start(ok(
            "application/json",
            br#"{"copyrightsCaption":"(c) Elsewhere"}"#,
        ));
        let origin = LoopbackServer::start(redirect_to(&format!("{}/caption", elsewhere.url())));
        let result = fetch_copyright_text(
            &format!("{}/caption", origin.url()),
            Some(("TomTom-Api-Key", "<your_api_key_here>")),
        );
        assert!(result.unwrap_err().contains("302"));
        assert!(origin.requests()[0].contains("tomtom-api-key"));
        assert!(elsewhere.requests().is_empty());

        // Without a key there is nothing to leak, and a redirect is followed.
        let followed = fetch_copyright_text(&format!("{}/caption", origin.url()), None);
        assert_eq!(followed.unwrap(), "(c) Elsewhere");
        assert!(elsewhere
            .requests()
            .iter()
            .all(|head| !head.contains("tomtom-api-key")));
    }

    #[test]
    fn an_empty_copyright_text_does_not_hide_a_caption() {
        let body = br#"{"copyrightText":" ","copyrightsCaption":"(c) TomTom"}"#;
        assert_eq!(parse_copyright_text(body).unwrap(), "(c) TomTom");
    }

    #[test]
    fn parses_a_tomtom_caption() {
        let body =
            br#"{"formatVersion":"0.0.1","copyrightsCaption":"\u00a9TomTom, \u00a9OpenStreetMap"}"#;
        assert_eq!(
            parse_copyright_text(body).unwrap(),
            "\u{a9}TomTom, \u{a9}OpenStreetMap"
        );
    }

    #[test]
    fn same_origin_compares_scheme_and_host_only() {
        assert!(same_origin(
            "https://api.tomtom.com/maps/orbis/copyrights/caption?apiVersion=2",
            "https://API.tomtom.com/maps/orbis/display/satellite/tile/{z}/{x}/{y}"
        ));
        assert!(!same_origin(
            "https://api.tomtom.com/caption",
            "http://api.tomtom.com/tile"
        ));
        assert!(!same_origin(
            "https://caption.example.com/",
            "https://api.tomtom.com/tile"
        ));
        assert!(!same_origin("not a url", "not a url"));
        // The host is what follows any `user@`: that cannot pass for another.
        assert!(!same_origin(
            "https://api.tomtom.com@evil.example/caption",
            "https://api.tomtom.com/tile"
        ));
    }

    #[test]
    fn parses_copyright_text() {
        let body = br#"{"currentVersion":11.4,"copyrightText":"Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community","serviceDescription":"..."}"#;
        assert_eq!(
            parse_copyright_text(body).unwrap(),
            "Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community"
        );
    }

    #[test]
    fn trims_surrounding_whitespace() {
        let body = br#"{"copyrightText":"  Source: Esri  "}"#;
        assert_eq!(parse_copyright_text(body).unwrap(), "Source: Esri");
    }

    #[test]
    fn rejects_missing_copyright_text() {
        // Well-formed metadata that simply carries no copyright line must fall
        // back, not display an empty attribution.
        let body = br#"{"currentVersion":11.4}"#;
        assert!(parse_copyright_text(body).is_err());
    }

    #[test]
    fn rejects_empty_copyright_text() {
        let body = br#"{"copyrightText":"   "}"#;
        assert!(parse_copyright_text(body).is_err());
    }

    #[test]
    fn rejects_malformed_json() {
        assert!(parse_copyright_text(b"not json at all").is_err());
    }

    #[test]
    fn unknown_provider_yields_empty_attribution_not_an_error() {
        let attribution = unknown_provider_attribution("no_such_provider_12345");
        assert_eq!(attribution.provider, "no_such_provider_12345");
        assert!(attribution.text.is_empty());
        assert!(attribution.notice.is_none());
        assert!(!attribution.live);
    }

    /// Mapbox's credit is the fixed one it publishes: no network call, the
    /// four links and the logo, every time.
    #[test]
    fn mapbox_attribution_is_compiled_in_with_links_and_logo() {
        let provider =
            crate::tile_providers::builtin(crate::tile_providers::MAPBOX_PROVIDER).unwrap();
        let attribution = get_attribution(provider);
        assert!(!attribution.live);
        assert_eq!(attribution.text, provider.attribution);
        assert_eq!(attribution.links.len(), 4);
        assert_eq!(attribution.logo.as_deref(), Some("mapbox"));
        assert!(attribution.notice.is_none());
    }

    /// A custom provider with no metadata endpoint is credited with exactly
    /// what the user typed, as plain text.
    #[test]
    fn a_custom_provider_is_credited_with_its_own_text() {
        let provider =
            crate::tile_providers::from_custom(&crate::config::CustomTileProviderConfig {
                preset: None,
                cache_enabled: true,
                cache_ttl_days: None,
                id: "custom-a".to_string(),
                name: "Imagery".to_string(),
                url_template: "https://t.example.com/{z}/{x}/{y}".to_string(),
                api_key: String::new(),
                attribution: "(c) Somebody".to_string(),
                tile_size: 256,
                min_zoom: 0,
                max_zoom: 19,
                attribution_notice: Some("Powered by Somebody".to_string()),
                attribution_url: Some("https://somebody.example.com".to_string()),
                service_info_url: None,
                tilemap_url_template: None,
            });
        let attribution = get_attribution(&provider);
        assert_eq!(attribution.provider, "custom-a");
        assert_eq!(attribution.text, "(c) Somebody");
        assert!(attribution.links.is_empty());
        assert!(attribution.logo.is_none());
        assert_eq!(attribution.notice.as_deref(), Some("Powered by Somebody"));
    }

    #[test]
    fn attribution_serializes_with_every_field_the_ui_reads() {
        let attribution = TileAttribution {
            provider: "esri".to_string(),
            text: "Source: Esri".to_string(),
            notice: Some("Powered by Esri".to_string()),
            notice_url: Some("https://www.esri.com".to_string()),
            links: Vec::new(),
            logo: None,
            live: true,
        };
        let json = serde_json::to_value(&attribution).unwrap();
        assert_eq!(json["provider"], "esri");
        assert_eq!(json["text"], "Source: Esri");
        assert_eq!(json["notice"], "Powered by Esri");
        assert_eq!(json["notice_url"], "https://www.esri.com");
        assert_eq!(json["live"], true);
    }

    #[test]
    fn a_huge_copyright_line_is_capped_before_it_reaches_the_ui() {
        // Remote text that ends up in a DOM node and a title tooltip. React
        // escapes it, so this is a size guard, not an injection one.
        let huge = "A".repeat(100_000);
        let body = format!(r#"{{"copyrightText":"{huge}"}}"#);
        let text = parse_copyright_text(body.as_bytes()).unwrap();
        assert_eq!(text.chars().count(), MAX_ATTRIBUTION_CHARS);
    }

    #[test]
    fn control_characters_are_neutralised_without_fusing_the_names() {
        let body = "{\"copyrightText\":\"Source: Esri\\u0000\\u0007Vantor\"}";
        let text = parse_copyright_text(body.as_bytes()).unwrap();
        assert!(!text.chars().any(char::is_control));
        // Replaced with a separator, not deleted - deleting would have produced
        // the single fabricated source name "EsriVantor".
        assert_eq!(text, "Source: Esri Vantor");
    }

    #[test]
    fn a_line_of_only_control_characters_is_not_an_attribution() {
        // Stripping must not turn junk into an empty string we then display.
        let body = "{\"copyrightText\":\"\\u0000\\u0001\\u0002\"}";
        assert!(parse_copyright_text(body.as_bytes()).is_err());
    }

    #[test]
    fn a_bidi_override_cannot_reverse_the_rendered_source_names() {
        // U+202E survives `char::is_control` (category Cc only) and would flip
        // the display order of a legally required credit.
        let body = "{\"copyrightText\":\"Source: Esri\\u202E rotnaV\"}";
        let text = parse_copyright_text(body.as_bytes()).unwrap();
        assert!(!text.contains('\u{202E}'), "got: {text:?}");
        assert!(text.contains("Esri"));
    }

    #[test]
    fn a_multi_line_credit_does_not_fuse_two_source_names() {
        // Deleting control characters merged the names either side of them:
        // "Source: Esri\nVantor" became "EsriVantor", inventing a source.
        let body = "{\"copyrightText\":\"Source: Esri\\nVantor\\tEarthstar\"}";
        assert_eq!(
            parse_copyright_text(body.as_bytes()).unwrap(),
            "Source: Esri Vantor Earthstar"
        );
    }

    #[test]
    fn an_over_long_credit_says_it_was_cut_rather_than_reading_as_complete() {
        let huge = format!("Source: {}", "Somebody, ".repeat(2_000));
        let body = format!(r#"{{"copyrightText":"{huge}"}}"#);
        let text = parse_copyright_text(body.as_bytes()).unwrap();
        assert_eq!(text.chars().count(), MAX_ATTRIBUTION_CHARS);
        assert!(
            text.ends_with('\u{2026}'),
            "a clipped credit must not present itself as the whole list"
        );
    }

    #[test]
    fn an_oversized_attribution_response_is_rejected() {
        let resp = format!(
            "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            crate::tile_network::MAX_ATTRIBUTION_BODY_BYTES + 1
        )
        .into_bytes();
        let server = crate::test_http::LoopbackServer::start(resp);
        let err = fetch_copyright_text(&format!("{}/info?f=json", server.url()), None).unwrap_err();
        assert!(err.contains("maximum size"), "unexpected error: {err}");
    }
}
