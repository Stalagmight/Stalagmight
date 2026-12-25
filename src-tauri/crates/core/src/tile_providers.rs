//! Tile provider registry and URL template expansion.
//!
//! One provider is built in: Mapbox Satellite, served by the Mapbox Static
//! Tiles API from the `mapbox/satellite-v9` style (imagery only, no labels).
//! Its access token is baked in at BUILD time from `MAPBOX_ACCESS_TOKEN` (see
//! `docs/map-providers.md`); a build without one still runs, with Mapbox listed
//! as unavailable. Everything else is a user-defined provider from
//! `map.custom_providers` (`crate::config::CustomTileProviderConfig`), so a
//! lookup always takes that list: [`resolve`].

use std::collections::HashMap;
use std::fmt::Write as _;
use std::sync::OnceLock;

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::config::{CustomTileProviderConfig, CUSTOM_PROVIDER_PREFIX};

/// Id of the built-in Mapbox Satellite provider.
pub const MAPBOX_PROVIDER: &str = "mapbox";

/// The provider a fresh config uses, and the one an unknown
/// `map.satellite_provider` falls back to.
pub const DEFAULT_PROVIDER: &str = MAPBOX_PROVIDER;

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
        }
    }
}

/// Mapbox's required credit for Mapbox Satellite: logo plus these links (see
/// <https://docs.mapbox.com/help/dive-deeper/attribution/>). The same four the
/// `mapbox.satellite` TileJSON carries; re-verify with
///   curl -s 'https://api.mapbox.com/v4/mapbox.satellite.json?access_token=...' | jq -r .attribution
fn mapbox_attribution_links() -> Vec<AttributionLink> {
    [
        ("© Mapbox", "https://www.mapbox.com/about/maps"),
        ("© OpenStreetMap", "https://www.openstreetmap.org/copyright"),
        ("Improve this map", "https://www.mapbox.com/contribute/"),
        ("© Maxar", "https://www.maxar.com/"),
    ]
    .into_iter()
    .map(|(label, url)| AttributionLink {
        label: label.to_string(),
        url: url.to_string(),
    })
    .collect()
}

/// Static registry of built-in providers, initialised once via `OnceLock`.
static REGISTRY: OnceLock<HashMap<String, TileProvider>> = OnceLock::new();

/// Build the built-in provider map (called once).
fn init_registry() -> HashMap<String, TileProvider> {
    let mut map = HashMap::new();
    let links = mapbox_attribution_links();
    let token = mapbox_access_token();
    map.insert(
        MAPBOX_PROVIDER.to_string(),
        TileProvider {
            name: MAPBOX_PROVIDER.to_string(),
            display_label: "Mapbox Satellite".to_string(),
            // The Static Tiles API at its default 512 px: a 512 tile covers the
            // same ground as a 256 one at the same z/x/y, so MapLibre asks for a
            // quarter of the requests (Mapbox bills per request and recommends
            // against 256). The Raster Tiles API (`/v4/mapbox.satellite`) serves
            // the same imagery but is not enabled on every account.
            url_template: format!(
                "https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/{{z}}/{{x}}/{{y}}?access_token={API_KEY_PLACEHOLDER}"
            ),
            api_key: token.map(str::to_string),
            attribution: links
                .iter()
                .map(|l| l.label.as_str())
                .collect::<Vec<_>>()
                .join(" "),
            attribution_links: links,
            attribution_logo: Some("mapbox".to_string()),
            attribution_notice: None,
            attribution_url: Some("https://www.mapbox.com/about/maps".to_string()),
            service_info_url: None,
            tile_size: 512,
            min_zoom: 0,
            // The Static Tiles API answers 422 past z22.
            max_zoom: 22,
            content_type_hint: "image/jpeg".to_string(),
            tilemap_url_template: None,
            custom: false,
            problem: if token.is_some() {
                None
            } else {
                Some("no_token")
            },
        },
    );
    map
}

/// Return a reference to the lazily-initialised built-in registry.
fn registry() -> &'static HashMap<String, TileProvider> {
    REGISTRY.get_or_init(init_registry)
}

/// Look up a BUILT-IN provider by name.
pub fn builtin(name: &str) -> Option<&'static TileProvider> {
    registry().get(name)
}

/// The provider definition for one custom config entry.
pub fn from_custom(entry: &CustomTileProviderConfig) -> TileProvider {
    let key = entry.api_key.trim();
    TileProvider {
        name: entry.id.clone(),
        display_label: entry.name.clone(),
        url_template: entry.url_template.clone(),
        api_key: (!key.is_empty()).then(|| key.to_string()),
        attribution: entry.attribution.clone(),
        attribution_links: Vec::new(),
        attribution_logo: None,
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
/// custom entry's current [`CustomTileProviderConfig::tile_namespace`].
pub fn known_cache_namespaces(custom: &[CustomTileProviderConfig]) -> Vec<String> {
    let mut names: Vec<String> = registry().keys().cloned().collect();
    names.sort();
    names.extend(custom.iter().map(CustomTileProviderConfig::tile_namespace));
    names
}

/// Info for every provider: built-ins first (sorted), then the custom ones in
/// the order the user added them.
pub fn get_all_provider_info(custom: &[CustomTileProviderConfig]) -> Vec<TileProviderInfo> {
    let mut builtins: Vec<&TileProvider> = registry().values().collect();
    builtins.sort_by(|a, b| a.name.cmp(&b.name));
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

    #[test]
    fn mapbox_is_the_only_built_in_and_the_default() {
        assert_eq!(DEFAULT_PROVIDER, MAPBOX_PROVIDER);
        let names = known_names(&[]);
        assert_eq!(names, vec!["mapbox".to_string()]);
        assert!(builtin("esri").is_none(), "Esri is no longer built in");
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
        assert!(!is_known("esri", &list));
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
        assert_eq!(infos[0].name, "mapbox");
        let info = &infos[1];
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
            vec!["mapbox".to_string(), entry.tile_namespace()]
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
