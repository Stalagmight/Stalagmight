//! Tile provider registry and URL template expansion.
//!
//! Three providers are built in, all imagery only, defined in
//! [`crate::config::imagery_services`], each with a key baked in at BUILD time:
//! - Esri World Imagery (the default), from `ESRI_API_KEY`;
//! - Mapbox Satellite, whose access token is baked in from
//!   `MAPBOX_ACCESS_TOKEN`;
//! - TomTom Satellite, whose API key is baked in from `TOMTOM_API_KEY`.
//!
//! A build without one of them still runs, with that provider listed as
//! unavailable. Everything else is a user-defined provider from
//! `map.custom_providers` (`crate::config::CustomTileProviderConfig`), so a
//! lookup always takes that list: [`resolve`].

use std::collections::{HashMap, HashSet};
use std::fmt::Write as _;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::config::imagery_services::{self, CacheLimit, ImageryService, MAX_CACHE_DAYS};
use crate::config::{CacheConfig, CustomTileProviderConfig, CUSTOM_PROVIDER_PREFIX};

/// Id of the built-in Esri World Imagery provider.
pub const ESRI_PROVIDER: &str = imagery_services::ESRI.id;

/// Id of the built-in Mapbox Satellite provider.
pub const MAPBOX_PROVIDER: &str = imagery_services::MAPBOX.id;

/// Id of the built-in TomTom Satellite provider.
pub const TOMTOM_PROVIDER: &str = imagery_services::TOMTOM.id;

/// The provider a fresh config uses, and the one an unknown
/// `map.satellite_provider` falls back to.
pub const DEFAULT_PROVIDER: &str = ESRI_PROVIDER;

/// Telemetry name every custom provider is counted under. A custom provider's
/// id is user data and must not leave the machine.
pub const CUSTOM_TELEMETRY_NAME: &str = "custom";

/// The URL placeholder replaced with the provider's key.
pub const API_KEY_PLACEHOLDER: &str = "{api_key}";

/// The Mapbox token this build was compiled with, if any. `option_env!` reads
/// an empty-but-present variable as `Some("")`, which [`mapbox_access_token`]
/// treats as absent.
const MAPBOX_TOKEN_AT_BUILD: Option<&str> = option_env!("MAPBOX_ACCESS_TOKEN");

// A secret (`sk.`) token baked into a shipped binary can be read out of it by
// anyone, and grants write access to the account. Only a public (`pk.`) token
// belongs in a client, so refuse to build with anything else. Leading
// whitespace is skipped as [`mapbox_access_token`] trims it.
const _: () = {
    if let Some(token) = MAPBOX_TOKEN_AT_BUILD {
        assert!(
            !is_secret_mapbox_token(token),
            "MAPBOX_ACCESS_TOKEN is a secret (sk.) token; use a public (pk.) token"
        );
    }
};

/// `true` for a Mapbox secret token (`sk.`), ignoring leading whitespace.
const fn is_secret_mapbox_token(token: &str) -> bool {
    let b = token.as_bytes();
    let mut i = 0;
    while i < b.len() && b[i].is_ascii_whitespace() {
        i += 1;
    }
    b.len() >= i + 3 && b[i] == b's' && b[i + 1] == b'k' && b[i + 2] == b'.'
}

/// The Mapbox access token, or `None` when this build has none.
pub fn mapbox_access_token() -> Option<&'static str> {
    MAPBOX_TOKEN_AT_BUILD
        .map(str::trim)
        .filter(|token| !token.is_empty())
}

/// The TomTom API key this build was compiled with, if any (see
/// [`MAPBOX_TOKEN_AT_BUILD`] for the empty case).
const TOMTOM_KEY_AT_BUILD: Option<&str> = option_env!("TOMTOM_API_KEY");

/// The TomTom API key, or `None` when this build has none.
pub fn tomtom_api_key() -> Option<&'static str> {
    TOMTOM_KEY_AT_BUILD
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

/// The Esri API key this build was compiled with, if any (see
/// [`MAPBOX_TOKEN_AT_BUILD`] for the empty case). An ArcGIS Location Platform
/// key lives for a year at most, so a build stops drawing Esri imagery when its
/// key expires.
const ESRI_KEY_AT_BUILD: Option<&str> = option_env!("ESRI_API_KEY");

/// The Esri API key, or `None` when this build has none.
pub fn esri_api_key() -> Option<&'static str> {
    ESRI_KEY_AT_BUILD
        .map(str::trim)
        .filter(|key| !key.is_empty())
}

/// One linked piece of an attribution line ("© Mapbox" -> mapbox.com).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct AttributionLink {
    pub label: String,
    pub url: String,
}

/// Internal tile provider definition, built in or resolved from config.
///
/// `Debug` is written by hand so the key never reaches a log line.
#[derive(Clone)]
pub struct TileProvider {
    /// Short identifier (e.g. "mapbox", "custom-1a2b3c4d"). The tile cache key
    /// and the host of the `stalagmight-tiles://` URL.
    pub name: String,
    /// Human-readable label (e.g. "Mapbox Satellite")
    pub display_label: String,
    /// URL template with `{z}`, `{x}`, `{y}`/`{-y}` and `{api_key}` placeholders
    pub url_template: String,
    /// Replaces `{api_key}`. Never logged, never sent to the frontend.
    pub api_key: Option<String>,
    /// Data-source attribution, shown on the map while the imagery is drawn.
    /// For a provider with a `service_info_url` this is the fallback used when
    /// the live value cannot be read - see `crate::tile_attribution`.
    pub attribution: String,
    /// The same credit as linked parts, when the provider asks for links
    /// (Mapbox: "© Mapbox", "© OpenStreetMap", "Improve this map", "© Maxar").
    /// Their labels joined by spaces equal `attribution`.
    pub attribution_links: Vec<AttributionLink>,
    /// A logo the provider requires on the map ("mapbox" = the Mapbox wordmark).
    pub attribution_logo: Option<String>,
    /// Provider notice credited in About ("Powered by Esri").
    pub attribution_notice: Option<String>,
    /// Brand URL the notice links to.
    pub attribution_url: Option<String>,
    /// ArcGIS service metadata endpoint whose `copyrightText` holds the
    /// authoritative, current `attribution` string.
    pub service_info_url: Option<String>,
    /// Pixel size of one tile, and the area MapLibre lays it over (256 or 512).
    pub tile_size: u32,
    /// Minimum zoom level
    pub min_zoom: u32,
    /// Maximum zoom level
    pub max_zoom: u32,
    /// Expected content type hint (e.g. "image/jpeg")
    pub content_type_hint: String,
    /// Optional ArcGIS tilemap API URL template for checking tile availability.
    /// Uses `{z}`, `{y}`, `{x}` placeholders for the region origin.
    pub tilemap_url_template: Option<String>,
    /// `true` for a provider from `map.custom_providers`.
    pub custom: bool,
    /// Why this provider cannot fetch tiles, as a stable code; `None` when it can.
    pub problem: Option<&'static str>,
    /// The known service behind it: a built-in provider's own, a preset
    /// entry's, `None` for a custom endpoint.
    pub service: Option<&'static ImageryService>,
    /// Whether its tiles may be cached at all (a custom entry's setting).
    pub cache_enabled: bool,
    /// A custom entry's retention setting, in days (see [`Self::cache_days`]).
    pub cache_ttl_days: Option<u32>,
}

impl std::fmt::Debug for TileProvider {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TileProvider")
            .field("name", &self.name)
            .field("custom", &self.custom)
            .field("tile_size", &self.tile_size)
            .field("min_zoom", &self.min_zoom)
            .field("max_zoom", &self.max_zoom)
            .field("has_key", &self.api_key.is_some())
            .field("problem", &self.problem)
            .field("service", &self.service.map(|s| s.id))
            .field("cache_enabled", &self.cache_enabled)
            .finish_non_exhaustive()
    }
}

impl TileProvider {
    /// The name tile telemetry counts this provider under.
    pub fn telemetry_name(&self) -> &str {
        if self.custom {
            CUSTOM_TELEMETRY_NAME
        } else {
            &self.name
        }
    }

    /// `true` when a tile request can be sent at all.
    pub fn available(&self) -> bool {
        self.problem.is_none()
    }

    /// The HTTP header the key travels in, when it does not go in the URL.
    pub fn key_header(&self) -> Option<&'static str> {
        self.service.and_then(|s| s.key_header)
    }

    /// The header to send the key in, with the key, when the provider has both
    /// and its tiles come from the service's own endpoint. Normalising a preset
    /// entry already rewrites its endpoint to the service's; this holds even for
    /// a provider that skipped that, so a key never goes to a host it was not
    /// given for.
    pub fn key_header_value(&self) -> Option<(&'static str, &str)> {
        let service = self.service?;
        if !same_origin(&self.url_template, service.url_template) {
            return None;
        }
        service.key_header.zip(self.api_key.as_deref())
    }

    /// The most its tiles may be cached (see [`CacheLimit`]).
    pub fn cache_limit(&self) -> CacheLimit {
        self.service
            .map_or(CacheLimit::Days(MAX_CACHE_DAYS), |s| s.cache_limit)
    }

    /// How many days its tiles are kept. A built-in provider keeps them as long
    /// as its terms allow, so its users spend as little of the app's quota as
    /// they can; `cache.providers.<id>.ttl_days` can only lower that. A custom
    /// entry keeps them for its own setting
    /// ([`CustomTileProviderConfig::cache_days`]).
    pub fn cache_days(&self, cache: &CacheConfig) -> u32 {
        let max = self.cache_limit().max_days();
        if self.custom {
            crate::config::custom_cache_days(
                self.cache_limit(),
                self.service.is_some(),
                self.cache_ttl_days,
                cache.tile_ttl_days,
            )
        } else {
            cache
                .providers
                .get(&self.name)
                .and_then(|p| p.ttl_days)
                .map_or(max, |days| days.clamp(1, max))
        }
    }

    /// The key the tile and tilemap caches store this provider's answers under.
    /// A built-in provider's name; for a custom one its id and a revision of its
    /// definition ([`crate::config::tile_namespace`]), so tiles fetched before an
    /// edit that re-points it are never served after.
    pub fn cache_namespace(&self) -> String {
        if self.custom {
            crate::config::tile_namespace(
                &self.name,
                &self.url_template,
                self.tile_size,
                self.min_zoom,
                self.max_zoom,
                self.tilemap_url_template.as_deref(),
            )
        } else {
            self.name.clone()
        }
    }

    /// `scheme://host` of the tile endpoint, for a reachability probe. Never
    /// carries a path, a query or `user:password@`, so it cannot carry a key.
    pub fn endpoint_origin(&self) -> Option<String> {
        origin_of(&self.url_template)
    }

    /// The tile endpoint's host, for log lines (see [`Self::endpoint_origin`]).
    pub fn endpoint_host(&self) -> String {
        self.endpoint_origin()
            .and_then(|origin| origin.split_once("://").map(|(_, h)| h.to_string()))
            .unwrap_or_default()
    }

    /// Replace every occurrence of the key in `text` (an error message that may
    /// echo the URL) with a marker, and the same for a credential typed straight
    /// into the tile or tilemap URL ([`crate::config::inline_credential`]).
    pub fn redact(&self, text: &str) -> String {
        let inline = [
            Some(self.url_template.as_str()),
            self.tilemap_url_template.as_deref(),
        ]
        .into_iter()
        .flatten()
        .filter_map(crate::config::inline_credential);
        let secrets = self.api_key.as_deref().into_iter().chain(inline);
        let mut out = text.to_string();
        for secret in secrets.filter(|s| !s.is_empty()) {
            out = out
                .replace(secret, "<key>")
                .replace(&percent_encode(secret), "<key>");
        }
        out
    }
}

/// Response DTO returned by IPC commands. Never carries the URL template or
/// the key: the frontend only routes `stalagmight-tiles://<name>/...`.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct TileProviderInfo {
    #[serde(default)]
    pub name: String,
    #[serde(default)]
    pub display_label: String,
    #[serde(default)]
    pub attribution: String,
    #[serde(default)]
    pub attribution_links: Vec<AttributionLink>,
    #[serde(default)]
    pub attribution_logo: Option<String>,
    #[serde(default)]
    pub attribution_notice: Option<String>,
    #[serde(default)]
    pub attribution_url: Option<String>,
    #[serde(default)]
    pub tile_size: u32,
    #[serde(default)]
    pub min_zoom: u32,
    #[serde(default)]
    pub max_zoom: u32,
    #[serde(default)]
    pub content_type_hint: String,
    /// `true` for a provider the user added.
    #[serde(default)]
    pub custom: bool,
    /// `true` when tiles can be requested (a built-in provider has its key, a
    /// custom one is complete).
    #[serde(default)]
    pub available: bool,
    /// Why `available` is false: `no_token`, or a
    /// `CustomProviderProblem::code`.
    #[serde(default)]
    pub problem: Option<String>,
    /// The known service behind it (`mapbox`, `tomtom`, `esri`), `None` for a
    /// custom endpoint.
    #[serde(default)]
    pub service: Option<String>,
    /// Whether its tiles may be cached at all.
    #[serde(default)]
    pub cache_enabled: bool,
    /// `true` when a tile is kept only while its response's `max-age` lasts.
    #[serde(default)]
    pub cache_header_bound: bool,
    /// The most days its tiles may be kept.
    #[serde(default)]
    pub cache_limit_days: u32,
}

impl From<&TileProvider> for TileProviderInfo {
    fn from(p: &TileProvider) -> Self {
        Self {
            name: p.name.clone(),
            display_label: p.display_label.clone(),
            attribution: p.attribution.clone(),
            attribution_links: p.attribution_links.clone(),
            attribution_logo: p.attribution_logo.clone(),
            attribution_notice: p.attribution_notice.clone(),
            attribution_url: p.attribution_url.clone(),
            tile_size: p.tile_size,
            min_zoom: p.min_zoom,
            max_zoom: p.max_zoom,
            content_type_hint: p.content_type_hint.clone(),
            custom: p.custom,
            available: p.available(),
            problem: p.problem.map(str::to_string),
            service: p.service.map(|s| s.id.to_string()),
            cache_enabled: p.cache_enabled,
            cache_header_bound: p.cache_limit().header_bound(),
            cache_limit_days: p.cache_limit().max_days(),
        }
    }
}

/// A known service as Settings offers it for "bring your own key". Carries no
/// key: the user brings that.
#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct ImageryPresetInfo {
    /// The `preset` id a new entry takes.
    pub id: String,
    /// The service's name ("TomTom").
    pub name: String,
    /// `scheme://host` of its tile endpoint.
    pub endpoint: String,
    /// `true` when a tile is kept only while its response's `max-age` lasts.
    pub cache_header_bound: bool,
    /// The most days its tiles may be kept.
    pub cache_limit_days: u32,
    /// The terms the cache limit comes from.
    pub terms_url: String,
    /// Where to get a key.
    pub key_url: String,
    /// A new entry for it, as a save would store it, with an empty `id` and
    /// key: the form mints the one and the user types the other.
    pub template: CustomTileProviderConfig,
}

/// Every known service, for the Add provider dialog.
pub fn imagery_presets() -> Vec<ImageryPresetInfo> {
    imagery_services::SERVICES
        .into_iter()
        .map(|s| ImageryPresetInfo {
            id: s.id.to_string(),
            name: s.name.to_string(),
            endpoint: origin_of(s.url_template).unwrap_or_default(),
            cache_header_bound: s.cache_limit.header_bound(),
            cache_limit_days: s.cache_limit.max_days(),
            terms_url: s.terms_url.to_string(),
            key_url: s.key_url.to_string(),
            template: CustomTileProviderConfig {
                id: String::new(),
                name: s.display_label.to_string(),
                url_template: s.url_template.to_string(),
                api_key: String::new(),
                attribution: s.attribution.to_string(),
                tile_size: s.tile_size,
                min_zoom: s.min_zoom,
                max_zoom: s.max_zoom,
                attribution_notice: s.attribution_notice.map(str::to_string),
                attribution_url: s.attribution_url.map(str::to_string),
                service_info_url: s.service_info_url.map(str::to_string),
                tilemap_url_template: s.tilemap_url_template.map(str::to_string),
                preset: Some(s.id.to_string()),
                cache_enabled: true,
                cache_ttl_days: None,
            },
        })
        .collect()
}

/// A service's credit as linked parts.
fn links_of(service: &ImageryService) -> Vec<AttributionLink> {
    service
        .attribution_links
        .iter()
        .map(|(label, url)| AttributionLink {
            label: (*label).to_string(),
            url: (*url).to_string(),
        })
        .collect()
}

/// A provider served by a known service, under `name` with `key`.
fn from_service(
    service: &'static ImageryService,
    name: &str,
    display_label: &str,
    key: Option<&str>,
) -> TileProvider {
    TileProvider {
        name: name.to_string(),
        display_label: display_label.to_string(),
        url_template: service.url_template.to_string(),
        api_key: key.map(str::to_string),
        attribution: service.attribution.to_string(),
        attribution_links: links_of(service),
        attribution_logo: service.attribution_logo.map(str::to_string),
        attribution_notice: service.attribution_notice.map(str::to_string),
        attribution_url: service.attribution_url.map(str::to_string),
        service_info_url: service.service_info_url.map(str::to_string),
        tile_size: service.tile_size,
        min_zoom: service.min_zoom,
        max_zoom: service.max_zoom,
        content_type_hint: "image/jpeg".to_string(),
        tilemap_url_template: service.tilemap_url_template.map(str::to_string),
        custom: false,
        problem: if key.is_some() {
            None
        } else {
            Some("no_token")
        },
        service: Some(service),
        cache_enabled: true,
        cache_ttl_days: None,
    }
}

/// Static registry of built-in providers, initialised once via `OnceLock`.
static REGISTRY: OnceLock<HashMap<String, TileProvider>> = OnceLock::new();

/// Build the built-in provider map (called once).
fn init_registry() -> HashMap<String, TileProvider> {
    [
        (&imagery_services::ESRI, esri_api_key()),
        (&imagery_services::MAPBOX, mapbox_access_token()),
        (&imagery_services::TOMTOM, tomtom_api_key()),
    ]
    .into_iter()
    .map(|(service, key)| {
        (
            service.id.to_string(),
            from_service(service, service.id, service.display_label, key),
        )
    })
    .collect()
}

/// Return a reference to the lazily-initialised built-in registry.
fn registry() -> &'static HashMap<String, TileProvider> {
    REGISTRY.get_or_init(init_registry)
}

/// Look up a BUILT-IN provider by name.
pub fn builtin(name: &str) -> Option<&'static TileProvider> {
    registry().get(name)
}

/// The provider definition for one custom config entry. A preset entry's
/// endpoint and credit are its service's ([`normalize_custom_providers`] keeps
/// the stored copy equal to them), along with the links, logo, key header and
/// live caption the service asks for.
///
/// [`normalize_custom_providers`]: crate::config::normalize_custom_providers
pub fn from_custom(entry: &CustomTileProviderConfig) -> TileProvider {
    let key = entry.api_key.trim();
    let service = entry.service();
    TileProvider {
        name: entry.id.clone(),
        display_label: entry.name.clone(),
        url_template: entry.url_template.clone(),
        api_key: (!key.is_empty()).then(|| key.to_string()),
        attribution: entry.attribution.clone(),
        attribution_links: service.map(links_of).unwrap_or_default(),
        attribution_logo: service.and_then(|s| s.attribution_logo.map(str::to_string)),
        attribution_notice: entry.attribution_notice.clone(),
        attribution_url: entry.attribution_url.clone(),
        service_info_url: entry.service_info_url.clone(),
        tile_size: entry.tile_size,
        min_zoom: entry.min_zoom,
        max_zoom: entry.max_zoom,
        content_type_hint: "image/jpeg".to_string(),
        tilemap_url_template: entry.tilemap_url_template.clone(),
        custom: true,
        problem: entry
            .problem()
            .map(crate::config::CustomProviderProblem::code),
        service,
        cache_enabled: entry.cache_enabled,
        cache_ttl_days: entry.cache_ttl_days,
    }
}

/// Resolve `name` against the built-in providers and `custom`.
pub fn resolve(name: &str, custom: &[CustomTileProviderConfig]) -> Option<TileProvider> {
    if name.starts_with(CUSTOM_PROVIDER_PREFIX) {
        return custom.iter().find(|c| c.id == name).map(from_custom);
    }
    builtin(name).cloned()
}

/// `true` when `name` resolves (built in, or one of `custom`).
pub fn is_known(name: &str, custom: &[CustomTileProviderConfig]) -> bool {
    if name.starts_with(CUSTOM_PROVIDER_PREFIX) {
        custom.iter().any(|c| c.id == name)
    } else {
        builtin(name).is_some()
    }
}

/// Every provider id that resolves: the built-ins and each custom entry.
pub fn known_names(custom: &[CustomTileProviderConfig]) -> Vec<String> {
    let mut names: Vec<String> = registry().keys().cloned().collect();
    names.sort();
    names.extend(custom.iter().map(|c| c.id.clone()));
    names
}

/// Every cache namespace a tile request can read: the built-ins' names and each
/// custom entry's current [`CustomTileProviderConfig::tile_namespace`], unless
/// its caching is off.
pub fn known_cache_namespaces(custom: &[CustomTileProviderConfig]) -> Vec<String> {
    let mut names: Vec<String> = registry().keys().cloned().collect();
    names.sort();
    names.extend(
        custom
            .iter()
            .filter(|c| c.cache_enabled)
            .map(CustomTileProviderConfig::tile_namespace),
    );
    names
}

/// How long the tile cache keeps each provider's tiles.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct TileRetention {
    /// Retention in days, by provider id (custom entries by id, not by
    /// namespace: the cache strips the `@revision`).
    pub ttl_days: HashMap<String, u32>,
    /// Providers whose tiles go when their `max-age` does.
    pub header_bound: HashSet<String>,
    /// Providers whose tiles are not cached at all (a custom entry with
    /// caching off).
    pub uncached: HashSet<String>,
}

/// The retention of every provider: each built-in one and each of `custom`.
pub fn tile_retention(cache: &CacheConfig, custom: &[CustomTileProviderConfig]) -> TileRetention {
    let mut retention = TileRetention::default();
    let custom = custom.iter().map(from_custom);
    for provider in registry().values().cloned().chain(custom) {
        if provider.cache_limit().header_bound() {
            retention.header_bound.insert(provider.name.clone());
        }
        if !provider.cache_enabled {
            retention.uncached.insert(provider.name.clone());
        }
        retention
            .ttl_days
            .insert(provider.name.clone(), provider.cache_days(cache));
    }
    retention
}

/// Info for every provider: built-ins first (Esri, the default, then the
/// rest by name), then the custom ones in the order the user added them.
pub fn get_all_provider_info(custom: &[CustomTileProviderConfig]) -> Vec<TileProviderInfo> {
    let mut builtins: Vec<&TileProvider> = registry().values().collect();
    builtins.sort_by_key(|p| (p.name != DEFAULT_PROVIDER, p.name.clone()));
    builtins
        .into_iter()
        .map(TileProviderInfo::from)
        .chain(
            custom
                .iter()
                .map(|c| TileProviderInfo::from(&from_custom(c))),
        )
        .collect()
}

/// Percent-encode everything outside RFC 3986's unreserved set, so a key with
/// `&`, `#` or a space cannot change the URL around it.
fn percent_encode(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for byte in text.bytes() {
        if byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'.' | b'_' | b'~') {
            out.push(char::from(byte));
        } else {
            // Writing to a String cannot fail.
            let _ = write!(out, "%{byte:02X}");
        }
    }
    out
}

/// `scheme://host` of a URL template, or `None` when it has no readable host.
/// Never carries a path, a query or `user:password@`.
/// `true` when `a` and `b` have the same `scheme://host`, compared without
/// case. A URL without a plain host (`{subdomain}.example.com`, no scheme)
/// matches nothing.
pub fn same_origin(a: &str, b: &str) -> bool {
    origin_of(a).is_some_and(|origin| Some(origin) == origin_of(b))
}

fn origin_of(url: &str) -> Option<String> {
    let (scheme, rest) = url.split_once("://")?;
    let authority = rest.split(['/', '?', '#']).next()?;
    let host = authority.rsplit('@').next()?;
    if host.is_empty() || host.contains('{') {
        return None;
    }
    Some(format!(
        "{}://{}",
        scheme.to_ascii_lowercase(),
        host.to_ascii_lowercase()
    ))
}

/// Expand the coordinate and key placeholders of a URL template.
///
/// `{-y}` is the TMS row (counted from the south): `2^z - 1 - y`. `key` fills
/// `{api_key}`; `None` leaves it empty.
fn expand_template(template: &str, key: Option<&str>, z: u32, y: u32, x: u32) -> String {
    let mut url = template
        .replace("{z}", &z.to_string())
        .replace("{y}", &y.to_string())
        .replace("{x}", &x.to_string());
    if url.contains("{-y}") {
        let rows = 1u64.checked_shl(z).unwrap_or(0);
        let flipped = rows.saturating_sub(1).saturating_sub(u64::from(y));
        url = url.replace("{-y}", &flipped.to_string());
    }
    if url.contains(API_KEY_PLACEHOLDER) {
        let key = key.map(percent_encode);
        url = url.replace(API_KEY_PLACEHOLDER, key.as_deref().unwrap_or(""));
    }
    url
}

/// Expand a provider's tile URL template for one tile. The result may carry the
/// key: never log it (log [`TileProvider::endpoint_host`] instead).
pub fn expand_url(provider: &TileProvider, z: u32, y: u32, x: u32) -> String {
    expand_template(&provider.url_template, provider.api_key.as_deref(), z, y, x)
}

/// Expand `{z}`, `{y}`, `{x}` placeholders in a provider's tilemap URL template.
/// Returns None if the provider has no tilemap URL configured.
///
/// The key fills `{api_key}` only when the tilemap URL is on the tile URL's
/// own origin: a key given for one service is not handed to another host.
pub fn expand_tilemap_url(provider: &TileProvider, z: u32, y: u32, x: u32) -> Option<String> {
    let template = provider.tilemap_url_template.as_deref()?;
    let same_origin = origin_of(template).is_some_and(|o| Some(o) == provider.endpoint_origin());
    let key = provider.api_key.as_deref().filter(|_| same_origin);
    Some(expand_template(template, key, z, y, x))
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn custom(id: &str, url: &str) -> CustomTileProviderConfig {
        CustomTileProviderConfig {
            preset: None,
            cache_enabled: true,
            cache_ttl_days: None,
            id: id.to_string(),
            name: "Imagery".to_string(),
            url_template: url.to_string(),
            api_key: String::new(),
            attribution: "(c) Somebody".to_string(),
            tile_size: 256,
            min_zoom: 0,
            max_zoom: 19,
            attribution_notice: None,
            attribution_url: None,
            service_info_url: None,
            tilemap_url_template: None,
        }
    }

    fn preset(id: &str, service: &str) -> CustomTileProviderConfig {
        let mut entries = vec![CustomTileProviderConfig {
            preset: Some(service.to_string()),
            url_template: String::new(),
            ..custom(id, "")
        }];
        crate::config::normalize_custom_providers(&mut entries);
        entries.remove(0)
    }

    #[test]
    fn esri_mapbox_and_tomtom_are_built_in_and_esri_is_the_default() {
        assert_eq!(DEFAULT_PROVIDER, ESRI_PROVIDER);
        let names = known_names(&[]);
        assert_eq!(names, ["esri", "mapbox", "tomtom"]);
        let p = builtin("mapbox").unwrap();
        assert_eq!(p.display_label, "Mapbox Satellite");
        assert_eq!(p.tile_size, 512);
        assert_eq!(p.max_zoom, 22);
        assert!(!p.custom);
        assert_eq!(p.telemetry_name(), "mapbox");
        assert!(p.tilemap_url_template.is_none());
        assert!(p
            .url_template
            .contains("/styles/v1/mapbox/satellite-v9/tiles/512/"));
        assert!(p.url_template.contains("access_token={api_key}"));
    }

    #[test]
    fn built_in_esri_uses_the_keyed_basemap_service() {
        let mut p = builtin("esri").unwrap().clone();
        assert_eq!(p.display_label, "Esri World Imagery");
        assert_eq!((p.tile_size, p.min_zoom, p.max_zoom), (256, 0, 19));
        assert!(!p.custom);
        assert_eq!(p.telemetry_name(), "esri");
        assert_eq!(p.cache_namespace(), "esri");
        assert_eq!(p.attribution_notice.as_deref(), Some("Powered by Esri"));
        assert!(p.service_info_url.is_some(), "its credit is read live");
        p.api_key = Some("<your_api_key_here>".to_string());
        assert!(expand_url(&p, 15, 14003, 8937).starts_with(
            "https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/15/14003/8937?token="
        ));
        // The public tilemap is on another host, which never gets the key.
        assert!(!expand_tilemap_url(&p, 15, 0, 0)
            .unwrap()
            .contains("your_api_key"));
    }

    #[test]
    fn esri_availability_follows_the_build_key() {
        let p = builtin("esri").unwrap();
        if esri_api_key().is_some() {
            assert!(p.available());
        } else {
            assert_eq!(p.problem, Some("no_token"));
        }
    }

    #[test]
    fn tomtom_satellite_sends_its_key_in_a_header_not_the_url() {
        let mut p = builtin("tomtom").unwrap().clone();
        assert_eq!(p.display_label, "TomTom Satellite");
        assert_eq!((p.tile_size, p.min_zoom, p.max_zoom), (256, 0, 19));
        assert_eq!(p.telemetry_name(), "tomtom");
        assert_eq!(p.cache_namespace(), "tomtom");
        assert!(
            p.attribution_logo.is_none(),
            "TomTom's logo needs its approval"
        );
        p.api_key = Some("<your_api_key_here>".to_string());
        p.problem = None;
        let url = expand_url(&p, 15, 11_200, 8_900);
        assert_eq!(
            url,
            "https://api.tomtom.com/maps/orbis/display/satellite/tile/15/8900/11200?apiVersion=2"
        );
        assert_eq!(
            p.key_header_value(),
            Some(("TomTom-Api-Key", "<your_api_key_here>"))
        );
        assert_eq!(
            p.endpoint_origin().as_deref(),
            Some("https://api.tomtom.com")
        );
    }

    #[test]
    fn tomtom_availability_follows_the_build_key() {
        let p = builtin("tomtom").unwrap();
        if tomtom_api_key().is_some() {
            assert!(p.available());
        } else {
            assert_eq!(p.problem, Some("no_token"));
            assert_eq!(p.key_header_value(), None, "no key, no header");
        }
    }

    #[test]
    fn built_ins_cache_as_long_as_their_terms_allow() {
        let cache = CacheConfig {
            tile_ttl_days: 7,
            ..CacheConfig::default()
        };
        let retention = tile_retention(&cache, &[]);
        // Not the global 7 days: a built-in provider keeps the full extent.
        assert_eq!(retention.ttl_days.get("mapbox"), Some(&30));
        assert_eq!(retention.ttl_days.get("tomtom"), Some(&MAX_CACHE_DAYS));
        assert_eq!(
            retention.header_bound,
            HashSet::from(["esri".to_string(), "tomtom".to_string()])
        );
    }

    #[test]
    fn a_built_in_override_can_only_lower_the_retention() {
        let mut cache = CacheConfig::default();
        for (id, days) in [("mapbox", 365), ("tomtom", 3)] {
            cache.providers.insert(
                id.to_string(),
                crate::config::ProviderCacheConfig {
                    ttl_days: Some(days),
                },
            );
        }
        let retention = tile_retention(&cache, &[]);
        assert_eq!(
            retention.ttl_days.get("mapbox"),
            Some(&30),
            "capped at the terms"
        );
        assert_eq!(retention.ttl_days.get("tomtom"), Some(&3));
    }

    #[test]
    fn a_custom_entry_keeps_its_own_retention_within_the_limit() {
        let cache = CacheConfig {
            tile_ttl_days: 45,
            ..CacheConfig::default()
        };
        let endpoint = custom("custom-a", "https://t.example.com/{z}/{x}/{y}");
        let mapbox = preset("custom-b", "mapbox");
        let mut mapbox_short = preset("custom-c", "mapbox");
        mapbox_short.cache_ttl_days = Some(5);
        let mut endpoint_long = custom("custom-d", "https://t.example.com/{z}/{x}/{y}");
        endpoint_long.cache_ttl_days = Some(10_000);
        let tomtom = preset("custom-e", "tomtom");
        let retention = tile_retention(
            &cache,
            &[endpoint, mapbox, mapbox_short, endpoint_long, tomtom],
        );
        let days = |id: &str| retention.ttl_days.get(id).copied();
        assert_eq!(
            days("custom-a"),
            Some(45),
            "a custom endpoint takes the global days"
        );
        assert_eq!(
            days("custom-b"),
            Some(30),
            "a preset takes its service's limit"
        );
        assert_eq!(days("custom-c"), Some(5), "lowered by the user");
        assert_eq!(
            days("custom-d"),
            Some(MAX_CACHE_DAYS),
            "never past the bound"
        );
        assert!(retention.header_bound.contains("custom-e"));
        assert!(!retention.header_bound.contains("custom-b"));
    }

    #[test]
    fn a_preset_entry_is_its_service_with_the_users_key() {
        let mut entry = preset("custom-a", "tomtom");
        entry.api_key = "<your_api_key_here>".to_string();
        let p = from_custom(&entry);
        assert!(p.custom);
        assert_eq!(p.telemetry_name(), CUSTOM_TELEMETRY_NAME);
        assert_eq!(p.service.map(|s| s.id), Some("tomtom"));
        assert_eq!(p.url_template, imagery_services::TOMTOM.url_template);
        assert_eq!(
            p.key_header_value(),
            Some(("TomTom-Api-Key", "<your_api_key_here>"))
        );
        assert!(p.available());
        let info = TileProviderInfo::from(&p);
        assert_eq!(info.service.as_deref(), Some("tomtom"));
        assert!(info.cache_header_bound);

        let mapbox = from_custom(&preset("custom-b", "mapbox"));
        assert_eq!(mapbox.attribution_logo.as_deref(), Some("mapbox"));
        assert_eq!(mapbox.attribution_links.len(), 4);
        assert_eq!(mapbox.problem, Some("missing_key"));
        assert!(
            from_custom(&custom("custom-c", "https://t.example.com/{z}/{x}/{y}"))
                .service
                .is_none()
        );
    }

    #[test]
    fn a_provider_with_caching_off_has_no_namespace_to_keep() {
        let mut entry = custom("custom-a", "https://t.example.com/{z}/{x}/{y}");
        entry.cache_enabled = false;
        assert!(!from_custom(&entry).cache_enabled);
        assert!(!TileProviderInfo::from(&from_custom(&entry)).cache_enabled);
        assert_eq!(
            known_cache_namespaces(std::slice::from_ref(&entry)),
            ["esri", "mapbox", "tomtom"]
        );
    }

    #[test]
    fn a_presets_template_is_what_a_save_would_store() {
        let presets = imagery_presets();
        let ids: Vec<&str> = presets.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["tomtom", "esri", "mapbox"]);
        let esri = &presets[1];
        assert_eq!(esri.endpoint, "https://ibasemaps-api.arcgis.com");
        assert!(esri.cache_header_bound);
        assert_eq!(presets[2].cache_limit_days, 30);
        for preset in presets {
            assert!(preset.template.api_key.is_empty());
            let mut saved = preset.template.clone();
            saved.id = "custom-a1".to_string();
            let mut list = vec![saved.clone()];
            crate::config::normalize_custom_providers(&mut list);
            // The frontend draws and fingerprints the draft from these fields,
            // so they must already be what normalisation writes.
            assert_eq!(list[0], saved, "{}", preset.id);
        }
    }

    #[test]
    fn mapbox_availability_follows_the_build_token() {
        let p = builtin("mapbox").unwrap();
        if mapbox_access_token().is_some() {
            assert!(p.available());
            assert!(p.api_key.is_some());
        } else {
            assert!(!p.available());
            assert_eq!(p.problem, Some("no_token"));
        }
    }

    #[test]
    fn mapbox_attribution_is_the_four_required_links_and_the_logo() {
        let p = builtin("mapbox").unwrap();
        let labels: Vec<&str> = p
            .attribution_links
            .iter()
            .map(|l| l.label.as_str())
            .collect();
        assert_eq!(
            labels,
            ["© Mapbox", "© OpenStreetMap", "Improve this map", "© Maxar"]
        );
        assert_eq!(p.attribution, labels.join(" "));
        assert_eq!(p.attribution_logo.as_deref(), Some("mapbox"));
        assert!(p
            .attribution_links
            .iter()
            .all(|l| l.url.starts_with("https://")));
    }

    #[test]
    fn expand_url_fills_xyz_and_the_key_in_mapbox_order() {
        let mut p = builtin("mapbox").unwrap().clone();
        p.api_key = Some("pk.test".to_string());
        // Mapbox orders x before y; the template, not the caller, decides.
        assert_eq!(
            expand_url(&p, 10, 500, 250),
            "https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/10/250/500?access_token=pk.test"
        );
    }

    #[test]
    fn expand_url_flips_y_for_tms_and_encodes_the_key() {
        let mut entry = custom(
            "custom-a",
            "https://t.example.com/{z}/{x}/{-y}.png?k={api_key}",
        );
        entry.api_key = "a b&c".to_string();
        let p = from_custom(&entry);
        // z=3 has 8 rows: row 1 from the north is row 6 from the south.
        assert_eq!(
            expand_url(&p, 3, 1, 2),
            "https://t.example.com/3/2/6.png?k=a%20b%26c"
        );
        assert_eq!(
            p.redact("GET https://t.example.com/?k=a%20b%26c failed"),
            "GET https://t.example.com/?k=<key> failed"
        );
    }

    #[test]
    fn a_custom_provider_resolves_only_from_the_list() {
        let list = vec![custom("custom-a", "https://t.example.com/{z}/{x}/{y}")];
        let p = resolve("custom-a", &list).unwrap();
        assert!(p.custom);
        assert_eq!(p.telemetry_name(), CUSTOM_TELEMETRY_NAME);
        assert_eq!(p.display_label, "Imagery");
        assert!(p.available());
        assert!(resolve("custom-b", &list).is_none());
        assert!(is_known("custom-a", &list));
        assert!(!is_known("custom-a", &[]));
        assert!(!is_known("unknown", &list));
        // A custom id cannot shadow a built-in, and a built-in name in the
        // list is never consulted.
        let shadow = vec![custom("mapbox", "https://evil.example.com/{z}/{x}/{y}")];
        assert!(!resolve("mapbox", &shadow).unwrap().custom);
    }

    #[test]
    fn an_incomplete_custom_provider_is_listed_but_unavailable() {
        let list = vec![custom(
            "custom-a",
            "https://t.example.com/{z}/{x}/{y}?k={api_key}",
        )];
        let infos = get_all_provider_info(&list);
        assert_eq!(infos[0].name, "esri");
        assert_eq!(infos[1].name, "mapbox");
        assert_eq!(infos[2].name, "tomtom");
        let info = &infos[3];
        assert_eq!(info.name, "custom-a");
        assert!(info.custom);
        assert!(!info.available);
        assert_eq!(info.problem.as_deref(), Some("missing_key"));
    }

    #[test]
    fn provider_info_never_carries_the_url_or_the_key() {
        let mut entry = custom("custom-a", "https://t.example.com/{z}/{x}/{y}?k={api_key}");
        entry.api_key = "<your_api_key_here>".to_string();
        let json = serde_json::to_string(&get_all_provider_info(&[entry])).unwrap();
        assert!(!json.contains("<your_api_key_here>"));
        assert!(!json.contains("t.example.com"));
        assert!(!json.contains("url_template"));
    }

    #[test]
    fn debug_output_does_not_print_the_key() {
        let mut entry = custom("custom-a", "https://t.example.com/{z}/{x}/{y}?k={api_key}");
        entry.api_key = "<your_api_key_here>".to_string();
        let text = format!("{:?}", from_custom(&entry));
        assert!(!text.contains("<your_api_key_here>"));
        assert!(text.contains("has_key: true"));
    }

    #[test]
    fn endpoint_origin_is_scheme_and_host_only() {
        let p = from_custom(&custom(
            "custom-a",
            "HTTPS://t.example.com:8443/{z}/{x}/{y}?k=1",
        ));
        assert_eq!(
            p.endpoint_origin().as_deref(),
            Some("https://t.example.com:8443")
        );
        assert_eq!(p.endpoint_host(), "t.example.com:8443");
        let templated_host =
            from_custom(&custom("custom-a", "https://{s}.example.com/{z}/{x}/{y}"));
        assert_eq!(templated_host.endpoint_origin(), None);
        assert_eq!(
            builtin("mapbox").unwrap().endpoint_origin().as_deref(),
            Some("https://api.mapbox.com")
        );
        // Credentials in the authority never reach a probe or a log line.
        let with_userinfo = from_custom(&custom(
            "custom-a",
            "https://user:[example_password]@t.example.com/{z}/{x}/{y}",
        ));
        assert_eq!(
            with_userinfo.endpoint_origin().as_deref(),
            Some("https://t.example.com")
        );
        assert_eq!(with_userinfo.endpoint_host(), "t.example.com");
    }

    #[test]
    fn cache_namespace_is_the_name_for_built_ins_and_a_revision_for_custom() {
        assert_eq!(builtin("mapbox").unwrap().cache_namespace(), "mapbox");
        let entry = custom("custom-a", "https://t.example.com/{z}/{x}/{y}");
        let provider = from_custom(&entry);
        assert_eq!(provider.cache_namespace(), entry.tile_namespace());
        assert_eq!(
            known_cache_namespaces(std::slice::from_ref(&entry)),
            vec![
                "esri".to_string(),
                "mapbox".to_string(),
                "tomtom".to_string(),
                entry.tile_namespace()
            ]
        );
    }

    #[test]
    fn expand_tilemap_url_with_and_without_template() {
        let mut entry = custom("custom-a", "https://t.example.com/{z}/{y}/{x}");
        assert!(expand_tilemap_url(&from_custom(&entry), 5, 10, 20).is_none());
        entry.tilemap_url_template =
            Some("https://t.example.com/tilemap/{z}/{y}/{x}/128/128".to_string());
        assert_eq!(
            expand_tilemap_url(&from_custom(&entry), 3, 4, 5).unwrap(),
            "https://t.example.com/tilemap/3/4/5/128/128"
        );
    }

    #[test]
    fn the_key_reaches_a_tilemap_url_on_the_tile_hosts_origin_only() {
        let mut entry = custom("custom-a", "https://t.example.com/{z}/{y}/{x}?k={api_key}");
        entry.api_key = "<your_api_key_here>".to_string();
        entry.tilemap_url_template =
            Some("https://T.example.com/tilemap/{z}/{y}/{x}?k={api_key}".to_string());
        let same = expand_tilemap_url(&from_custom(&entry), 3, 4, 5).unwrap();
        assert!(same.ends_with("?k=%3Cyour_api_key_here%3E"), "{same}");
        entry.tilemap_url_template =
            Some("https://other.example.net/tilemap/{z}/{y}/{x}?k={api_key}".to_string());
        assert_eq!(
            expand_tilemap_url(&from_custom(&entry), 3, 4, 5).unwrap(),
            "https://other.example.net/tilemap/3/4/5?k="
        );
    }

    #[test]
    fn redact_also_hides_a_credential_typed_into_the_url() {
        let mut entry = custom(
            "custom-a",
            "https://t.example.com/{z}/{y}/{x}?token=<your_token_here>",
        );
        entry.tilemap_url_template =
            Some("https://t.example.com/map?key=<your_api_key_here>".to_string());
        let p = from_custom(&entry);
        let text = p.redact(
            "GET https://t.example.com/1/2/3?token=<your_token_here> failed; tilemap ?key=%3Cyour_api_key_here%3E",
        );
        assert!(!text.contains("your_token_here"), "{text}");
        assert!(!text.contains("your_api_key_here"), "{text}");
    }

    #[test]
    fn a_secret_mapbox_token_is_recognised_past_leading_whitespace() {
        assert!(is_secret_mapbox_token("sk.abc"));
        assert!(is_secret_mapbox_token(" \n\tsk.abc"));
        assert!(!is_secret_mapbox_token("pk.abc"));
        assert!(!is_secret_mapbox_token("  pk.sk."));
        assert!(!is_secret_mapbox_token("sk"));
        assert!(!is_secret_mapbox_token(""));
    }
}
