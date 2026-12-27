//! `[[map.custom_providers]]`: imagery services the user added in
//! Settings > Map > Map providers.
//!
//! The app ships one imagery provider (Mapbox Satellite, see
//! `crate::tile_providers`). Anyone licensed to use another XYZ tile service can
//! add it here and switch between the two with `map.satellite_provider`. The
//! entries are user data: they live in `config.toml`, never in a `.stalx` or
//! anything sent to SpeleoDB, and their names and URLs never reach telemetry
//! (every custom provider is counted under one `custom` bucket).
//!
//! An entry's `id` is what the `stalagmight-tiles://` URL keys on, so it must
//! stay put while the entry is edited: the Settings form mints it once
//! (`custom-` plus random hex) and never changes it. It is also the URL HOST of
//! every tile request, which is why it is restricted to `[a-z0-9-]`.
//!
//! The tile cache keys on [`CustomTileProviderConfig::tile_namespace`] instead:
//! the id plus a hash of everything that decides what a tile request returns. An
//! edit that re-points the provider therefore starts an empty namespace, and a
//! tile stored under the old definition can never be served as the new
//! service's, whether or not the cache was on when the edit was saved and even
//! if a request for the old definition was still in flight.

use serde::{Deserialize, Serialize};
use ts_rs::TS;

use super::imagery_services::{self, CacheLimit, ImageryService, MAX_CACHE_DAYS};

/// The prefix every custom provider id carries, so one can never collide with a
/// built-in provider id.
pub const CUSTOM_PROVIDER_PREFIX: &str = "custom-";

/// Most custom providers the list keeps. Far above any real use; it only bounds
/// what a hand-edited config can make the Settings page render.
pub const MAX_CUSTOM_PROVIDERS: usize = 32;

/// Highest zoom a custom provider may claim. Tile services stop well before
/// this; the bound keeps a typo from sending the overzoom fallback on a walk of
/// dozens of levels.
pub const MAX_CUSTOM_ZOOM: u32 = 24;

const MAX_NAME_CHARS: usize = 80;
const MAX_URL_CHARS: usize = 2048;
const MAX_KEY_CHARS: usize = 512;
const MAX_ATTRIBUTION_CHARS: usize = 512;
const MAX_ID_CHARS: usize = 40;

fn default_custom_tile_size() -> u32 {
    256
}

fn default_custom_max_zoom() -> u32 {
    19
}

/// One user-defined XYZ imagery service.
///
/// `url_template` takes `{z}`, `{x}` and `{y}` (or `{-y}` for a TMS service
/// whose rows count from the south), and `{api_key}`, which is replaced with
/// `api_key` - so the key can be kept out of the URL field and shown masked.
/// The ArcGIS-only fields (`service_info_url`, `tilemap_url_template`) exist so
/// the Esri World Imagery template keeps the live source names and the "no
/// imagery here" map that Esri's service offers.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
pub struct CustomTileProviderConfig {
    /// Stable id (`custom-...`): the tile cache key and the tile URL host.
    pub id: String,
    /// Name shown in the provider list.
    pub name: String,
    /// Tile URL with `{z}`, `{x}`, `{y}` / `{-y}` and optionally `{api_key}`.
    pub url_template: String,
    /// Replaces `{api_key}` in `url_template`. Stored in `config.toml` as plain
    /// text, like the rest of the file.
    #[serde(default)]
    pub api_key: String,
    /// Credit shown on the map while this provider's imagery is drawn.
    #[serde(default)]
    pub attribution: String,
    /// Pixel size of one tile: 256 or 512.
    #[serde(default = "default_custom_tile_size")]
    pub tile_size: u32,
    /// Lowest zoom the service has tiles for.
    #[serde(default)]
    pub min_zoom: u32,
    /// Highest zoom the service has tiles for; deeper zooms are cut from it.
    #[serde(default = "default_custom_max_zoom")]
    pub max_zoom: u32,
    /// Provider notice credited in About (e.g. "Powered by Esri").
    #[serde(default)]
    pub attribution_notice: Option<String>,
    /// Link for the notice.
    #[serde(default)]
    pub attribution_url: Option<String>,
    /// ArcGIS service metadata URL whose `copyrightText` replaces
    /// `attribution` when it can be read.
    #[serde(default)]
    pub service_info_url: Option<String>,
    /// ArcGIS `tilemap` URL (`{z}/{y}/{x}` of a 128x128 region) saying which
    /// tiles have imagery.
    #[serde(default)]
    pub tilemap_url_template: Option<String>,
    /// The known service this entry was added from (`tomtom`, `mapbox`,
    /// `esri`; see [`crate::config::imagery_services`]), or `None` for a custom
    /// endpoint. A preset entry is "bring your own key": the service's URL,
    /// tile size, zoom range and credit are its, rewritten on every load, and
    /// only the name, the key and the cache settings are the user's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub preset: Option<String>,
    /// Whether this provider's tiles may be kept in the tile cache at all. Even
    /// when `true`, a tile is only stored if its response allows it.
    #[serde(default = "default_true")]
    pub cache_enabled: bool,
    /// How many days a stored tile may be kept, at most the service's limit
    /// ([`CustomTileProviderConfig::cache_limit`]). `None` is that limit for a
    /// preset, and the global `cache.tile_ttl_days` for a custom endpoint.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_ttl_days: Option<u32>,
}

fn default_true() -> bool {
    true
}

// By hand, so the key never reaches a log line through `{config:?}` (`Config`
// and `MapConfig` derive `Debug` and hold these).
impl std::fmt::Debug for CustomTileProviderConfig {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("CustomTileProviderConfig")
            .field("id", &self.id)
            .field("name", &self.name)
            .field("has_key", &!self.api_key.is_empty())
            .field("tile_size", &self.tile_size)
            .field("min_zoom", &self.min_zoom)
            .field("max_zoom", &self.max_zoom)
            .field("preset", &self.preset)
            .field("cache_enabled", &self.cache_enabled)
            .field("cache_ttl_days", &self.cache_ttl_days)
            .finish_non_exhaustive()
    }
}

/// Query parameter names that usually carry a credential.
const CREDENTIAL_PARAMS: &[&str] = &[
    "key",
    "apikey",
    "api_key",
    "api-key",
    "access_token",
    "accesstoken",
    "token",
    "subscription-key",
    "auth",
    "password",
];

/// Shortest value [`inline_credential`] takes for a credential, so `key=1` in
/// some service's URL does not have every `1` in a log line redacted.
const MIN_INLINE_CREDENTIAL_CHARS: usize = 8;

/// A credential typed straight into a URL instead of kept in the API key field
/// behind `{api_key}`: the `user:password` before the host, or the value of a
/// credential-looking query parameter (`...?key=abc...`). Such a value is still
/// a secret: it is redacted from errors and keeps the settings file owner-only,
/// like a key in the field. The frontend mirror is `inlineCredential`.
pub fn inline_credential(url: &str) -> Option<&str> {
    if let Some((_, rest)) = url.split_once("://") {
        let authority = rest.split(['/', '?', '#']).next().unwrap_or("");
        if let Some((userinfo, _)) = authority.rsplit_once('@') {
            if !userinfo.is_empty() && !userinfo.contains('{') {
                return Some(userinfo);
            }
        }
    }
    let (_, query) = url.split_once('?')?;
    let query = query.split('#').next().unwrap_or(query);
    query.split('&').find_map(|pair| {
        let (name, value) = pair.split_once('=')?;
        let named = CREDENTIAL_PARAMS
            .iter()
            .any(|param| name.eq_ignore_ascii_case(param));
        (named && value.len() >= MIN_INLINE_CREDENTIAL_CHARS && !value.contains('{'))
            .then_some(value)
    })
}

/// Why a custom provider cannot fetch tiles. The string form is what the
/// frontend receives in `TileProviderInfo::problem`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CustomProviderProblem {
    /// `name` is empty.
    MissingName,
    /// `url_template` is empty.
    MissingUrl,
    /// `url_template` is not an `http://` or `https://` URL.
    BadScheme,
    /// `url_template` lacks `{z}`, `{x}` or a `{y}`/`{-y}`.
    MissingPlaceholders,
    /// `url_template` asks for `{api_key}` but no key is set.
    MissingKey,
}

impl CustomProviderProblem {
    /// Stable code for the frontend.
    pub fn code(self) -> &'static str {
        match self {
            Self::MissingName => "missing_name",
            Self::MissingUrl => "missing_url",
            Self::BadScheme => "bad_scheme",
            Self::MissingPlaceholders => "missing_placeholders",
            Self::MissingKey => "missing_key",
        }
    }
}

/// `true` when `url` starts with `http://` or `https://` and has a host.
pub fn is_http_url(url: &str) -> bool {
    let lower = url.to_ascii_lowercase();
    let rest = lower
        .strip_prefix("https://")
        .or_else(|| lower.strip_prefix("http://"));
    rest.is_some_and(|r| {
        r.split(['/', '?', '#'])
            .next()
            .is_some_and(|host| !host.is_empty())
    })
}

impl CustomTileProviderConfig {
    /// The first reason this entry cannot fetch tiles, or `None` when it can.
    pub fn problem(&self) -> Option<CustomProviderProblem> {
        if self.name.trim().is_empty() {
            return Some(CustomProviderProblem::MissingName);
        }
        let url = self.url_template.trim();
        if url.is_empty() {
            return Some(CustomProviderProblem::MissingUrl);
        }
        if !is_http_url(url) {
            return Some(CustomProviderProblem::BadScheme);
        }
        let has_y = url.contains("{y}") || url.contains("{-y}");
        if !(url.contains("{z}") && url.contains("{x}") && has_y) {
            return Some(CustomProviderProblem::MissingPlaceholders);
        }
        // A preset is a keyed service whatever its URL looks like: TomTom's key
        // travels in a header, not the URL.
        let needs_key = url.contains("{api_key}") || self.service().is_some();
        if needs_key && self.api_key.trim().is_empty() {
            return Some(CustomProviderProblem::MissingKey);
        }
        None
    }

    /// The known service this entry is a preset of, if any.
    pub fn service(&self) -> Option<&'static ImageryService> {
        self.preset.as_deref().and_then(imagery_services::service)
    }

    /// The most this entry's tiles may be cached: its service's limit, or
    /// [`MAX_CACHE_DAYS`] for a custom endpoint, whose terms the user knows.
    pub fn cache_limit(&self) -> CacheLimit {
        self.service()
            .map_or(CacheLimit::Days(MAX_CACHE_DAYS), |s| s.cache_limit)
    }

    /// Retention for this entry's tiles, in days: the user's setting within
    /// [`Self::cache_limit`], else the limit for a preset and
    /// `default_ttl_days` (the global `cache.tile_ttl_days`) for a custom
    /// endpoint.
    pub fn cache_days(&self, default_ttl_days: u32) -> u32 {
        custom_cache_days(
            self.cache_limit(),
            self.service().is_some(),
            self.cache_ttl_days,
            default_ttl_days,
        )
    }

    /// Rewrite a preset entry's endpoint and credit from its service, so a
    /// hand edit or an older build's copy cannot point it elsewhere. An unknown
    /// preset id is dropped: the entry stays, as a custom endpoint.
    fn apply_preset(&mut self) {
        let Some(service) = self.service() else {
            self.preset = None;
            return;
        };
        self.url_template = service.url_template.to_string();
        self.tile_size = service.tile_size;
        self.min_zoom = service.min_zoom;
        self.max_zoom = service.max_zoom;
        self.attribution = service.attribution.to_string();
        self.attribution_notice = service.attribution_notice.map(str::to_string);
        self.attribution_url = service.attribution_url.map(str::to_string);
        self.service_info_url = service.service_info_url.map(str::to_string);
        self.tilemap_url_template = service.tilemap_url_template.map(str::to_string);
    }

    /// `true` when the entry holds a secret: a key in the API key field, or one
    /// typed into its tile or tilemap URL ([`inline_credential`]).
    pub fn holds_credential(&self) -> bool {
        !self.api_key.trim().is_empty()
            || inline_credential(&self.url_template).is_some()
            || self
                .tilemap_url_template
                .as_deref()
                .and_then(inline_credential)
                .is_some()
    }

    /// The key this entry's tiles are stored under: `<id>@<revision>`, see
    /// [`tile_namespace`]. Edits that only rename or re-credit a provider keep
    /// it, and with it the cached imagery; anything that changes what a tile
    /// request returns gives a new one.
    pub fn tile_namespace(&self) -> String {
        tile_namespace(
            &self.id,
            &self.url_template,
            self.tile_size,
            self.min_zoom,
            self.max_zoom,
            self.tilemap_url_template.as_deref(),
        )
    }

    fn sanitize(&mut self) {
        self.name = clean_text(&self.name, MAX_NAME_CHARS);
        self.url_template = clean_text(&self.url_template, MAX_URL_CHARS);
        self.api_key = clean_text(&self.api_key, MAX_KEY_CHARS);
        self.attribution = clean_text(&self.attribution, MAX_ATTRIBUTION_CHARS);
        for field in [
            &mut self.attribution_notice,
            &mut self.attribution_url,
            &mut self.service_info_url,
            &mut self.tilemap_url_template,
        ] {
            *field = field
                .as_deref()
                .map(|v| clean_text(v, MAX_URL_CHARS))
                .filter(|v| !v.is_empty());
        }
        // A URL field that is not a web URL would only ever fail; drop it rather
        // than keep a link About would open or a probe the backend would send.
        for field in [
            &mut self.attribution_url,
            &mut self.service_info_url,
            &mut self.tilemap_url_template,
        ] {
            if field.as_deref().is_some_and(|v| !is_http_url(v)) {
                *field = None;
            }
        }
        if self.tile_size != 256 && self.tile_size != 512 {
            self.tile_size = default_custom_tile_size();
        }
        self.max_zoom = self.max_zoom.min(MAX_CUSTOM_ZOOM);
        self.min_zoom = self.min_zoom.min(self.max_zoom);
        self.preset = self
            .preset
            .as_deref()
            .map(|p| p.trim().to_ascii_lowercase())
            .filter(|p| !p.is_empty());
        if self.preset.is_some() {
            self.apply_preset();
        }
        self.cache_ttl_days = self
            .cache_ttl_days
            .map(|days| days.clamp(1, self.cache_limit().max_days()));
    }
}

/// Trim, drop control characters, and cap at `max` characters.
fn clean_text(value: &str, max: usize) -> String {
    value
        .chars()
        .filter(|c| !c.is_control())
        .collect::<String>()
        .trim()
        .chars()
        .take(max)
        .collect()
}

/// `custom-` followed by lowercase `[a-z0-9-]`, as a URL host allows.
fn is_valid_custom_id(id: &str) -> bool {
    id.len() <= MAX_ID_CHARS
        && id.strip_prefix(CUSTOM_PROVIDER_PREFIX).is_some_and(|rest| {
            !rest.is_empty()
                && !rest.ends_with('-')
                && rest
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        })
}

/// FNV-1a, for a deterministic replacement id. Not a security boundary: it only
/// has to be stable across loads, so a hand-edited entry keeps its cache.
fn fnv1a(text: &str) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash ^= u64::from(byte);
        hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
    }
    hash
}

/// `<id>@<8 hex digits>`: the custom provider's id and an FNV-1a hash of what
/// decides the tiles it serves. The key is left out on purpose: a new key for
/// the same URL fetches the same imagery, and no hash of it belongs in the
/// cache database.
pub fn tile_namespace(
    id: &str,
    url_template: &str,
    tile_size: u32,
    min_zoom: u32,
    max_zoom: u32,
    tilemap_url_template: Option<&str>,
) -> String {
    let text = format!(
        "{url_template}\n{tile_size}\n{min_zoom}\n{max_zoom}\n{}",
        tilemap_url_template.unwrap_or_default()
    );
    format!("{id}@{:08x}", fnv1a(&text) as u32)
}

/// Sanitize every entry, give each a valid unique id, drop entries with no URL,
/// and cap the list at [`MAX_CUSTOM_PROVIDERS`].
pub fn normalize_custom_providers(providers: &mut Vec<CustomTileProviderConfig>) {
    let mut kept: Vec<CustomTileProviderConfig> = Vec::with_capacity(providers.len());
    for mut provider in providers.drain(..) {
        if kept.len() >= MAX_CUSTOM_PROVIDERS {
            break;
        }
        provider.sanitize();
        if provider.url_template.is_empty() && provider.name.is_empty() {
            continue;
        }
        let candidate = provider.id.trim().to_ascii_lowercase();
        provider.id = if is_valid_custom_id(&candidate) {
            candidate
        } else {
            format!(
                "{CUSTOM_PROVIDER_PREFIX}{:08x}",
                fnv1a(&format!("{}\n{}", provider.name, provider.url_template)) as u32
            )
        };
        let base = provider.id.clone();
        let mut suffix = 2;
        while kept.iter().any(|p| p.id == provider.id) {
            // Shorten the base so the suffixed id still fits the id limit; the
            // prefix is ASCII, so byte slicing stays on a char boundary.
            let tail = format!("-{suffix}");
            let room = MAX_ID_CHARS.saturating_sub(tail.len());
            let stem = base[..base.len().min(room)].trim_end_matches('-');
            provider.id = format!("{stem}{tail}");
            suffix += 1;
        }
        kept.push(provider);
    }
    *providers = kept;
}

/// Tile namespaces of `before` that nothing in `after` uses any more: the
/// provider was removed, its edit changes what a tile request returns
/// ([`CustomTileProviderConfig::tile_namespace`]), or its caching was turned
/// off. Their stored tiles will not be served again, so they are only disk
/// space (and someone's imagery).
pub fn retired_tile_namespaces(
    before: &[CustomTileProviderConfig],
    after: &[CustomTileProviderConfig],
) -> Vec<String> {
    let kept: Vec<String> = after
        .iter()
        .filter(|entry| entry.cache_enabled)
        .map(CustomTileProviderConfig::tile_namespace)
        .collect();
    before
        .iter()
        .map(CustomTileProviderConfig::tile_namespace)
        .filter(|namespace| !kept.contains(namespace))
        .collect()
}

/// Retention for a custom entry's tiles, in days: `setting` within `limit`,
/// else the limit for a preset (`is_preset`) and `default_ttl_days` (the global
/// `cache.tile_ttl_days`) for a custom endpoint. The one rule an entry and the
/// provider built from it both read.
pub fn custom_cache_days(
    limit: CacheLimit,
    is_preset: bool,
    setting: Option<u32>,
    default_ttl_days: u32,
) -> u32 {
    let max = limit.max_days();
    let fallback = if is_preset { max } else { default_ttl_days };
    setting.unwrap_or(fallback).clamp(1, max)
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn entry(id: &str, url: &str) -> CustomTileProviderConfig {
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

    #[test]
    fn a_complete_entry_has_no_problem() {
        let e = entry("custom-a1", "https://tiles.example.com/{z}/{x}/{y}.jpg");
        assert_eq!(e.problem(), None);
        let tms = entry("custom-a1", "https://tiles.example.com/{z}/{x}/{-y}.png");
        assert_eq!(tms.problem(), None);
    }

    #[test]
    fn each_problem_is_reported() {
        let mut e = entry("custom-a1", "https://tiles.example.com/{z}/{x}/{y}");
        e.name = "  ".to_string();
        assert_eq!(e.problem(), Some(CustomProviderProblem::MissingName));

        let e = entry("custom-a1", "");
        assert_eq!(e.problem(), Some(CustomProviderProblem::MissingUrl));

        let e = entry("custom-a1", "ftp://tiles.example.com/{z}/{x}/{y}");
        assert_eq!(e.problem(), Some(CustomProviderProblem::BadScheme));

        let e = entry("custom-a1", "https:///{z}/{x}/{y}");
        assert_eq!(e.problem(), Some(CustomProviderProblem::BadScheme));

        let e = entry("custom-a1", "https://tiles.example.com/{z}/{x}");
        assert_eq!(
            e.problem(),
            Some(CustomProviderProblem::MissingPlaceholders)
        );

        let e = entry(
            "custom-a1",
            "https://t.example.com/{z}/{x}/{y}?key={api_key}",
        );
        assert_eq!(e.problem(), Some(CustomProviderProblem::MissingKey));
    }

    #[test]
    fn normalize_keeps_a_valid_id_and_replaces_a_bad_one_deterministically() {
        let mut list = vec![
            entry("custom-keep", "https://a.example.com/{z}/{x}/{y}"),
            entry("Not An Id!", "https://b.example.com/{z}/{x}/{y}"),
        ];
        normalize_custom_providers(&mut list);
        assert_eq!(list[0].id, "custom-keep");
        assert!(is_valid_custom_id(&list[1].id), "{}", list[1].id);

        let mut again = vec![entry("Not An Id!", "https://b.example.com/{z}/{x}/{y}")];
        normalize_custom_providers(&mut again);
        assert_eq!(again[0].id, list[1].id, "the replacement id is stable");
    }

    #[test]
    fn normalize_dedupes_ids() {
        let mut list = vec![
            entry("custom-x", "https://a.example.com/{z}/{x}/{y}"),
            entry("custom-x", "https://b.example.com/{z}/{x}/{y}"),
            entry("custom-x", "https://c.example.com/{z}/{x}/{y}"),
        ];
        normalize_custom_providers(&mut list);
        let ids: Vec<_> = list.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(ids, ["custom-x", "custom-x-2", "custom-x-3"]);
    }

    #[test]
    fn debug_output_names_whether_there_is_a_key_but_never_prints_it() {
        let mut e = entry("custom-a", "https://a.example.com/{z}/{x}/{y}?k={api_key}");
        e.api_key = "<your_api_key_here>".to_string();
        let text = format!("{e:?}");
        assert!(!text.contains("your_api_key_here"), "{text}");
        assert!(text.contains("has_key: true"), "{text}");
    }

    #[test]
    fn a_credential_typed_into_the_url_counts_as_a_secret() {
        assert_eq!(
            inline_credential(
                "https://t.example.com/{z}/{x}/{y}.png?Key=<your_api_key_here>&fmt=jpg"
            ),
            Some("<your_api_key_here>")
        );
        assert_eq!(
            inline_credential("https://t.example.com/{z}/{x}/{y}?access_token={api_key}"),
            None,
            "a placeholder is not a credential"
        );
        assert_eq!(
            inline_credential("https://t.example.com/{z}/{x}/{y}?key=1"),
            None
        );
        assert_eq!(
            inline_credential("https://user:[example_password]@t.example.com/{z}/{x}/{y}"),
            Some("user:[example_password]")
        );
        assert_eq!(
            inline_credential("https://t.example.com/{z}/{x}/{y}?style=dark"),
            None
        );
        let mut e = entry(
            "custom-a",
            "https://t.example.com/{z}/{x}/{y}?token=<your_token_here>",
        );
        assert!(e.holds_credential());
        e.url_template = "https://t.example.com/{z}/{x}/{y}".to_string();
        assert!(!e.holds_credential());
        e.api_key = "<your_api_key_here>".to_string();
        assert!(e.holds_credential());
    }

    #[test]
    fn a_deduped_id_stays_within_the_id_limit() {
        let long = format!(
            "custom-{}",
            "a".repeat(MAX_ID_CHARS - CUSTOM_PROVIDER_PREFIX.len())
        );
        assert!(is_valid_custom_id(&long));
        let mut list: Vec<_> = (0..12)
            .map(|i| entry(&long, &format!("https://{i}.example.com/{{z}}/{{x}}/{{y}}")))
            .collect();
        normalize_custom_providers(&mut list);
        for p in &list {
            assert!(is_valid_custom_id(&p.id), "{}", p.id);
        }
        let unique: std::collections::HashSet<_> = list.iter().map(|p| p.id.as_str()).collect();
        assert_eq!(unique.len(), 12);
        // Valid on the next load too, so the ids (and the cache) stay put.
        let mut again = list.clone();
        normalize_custom_providers(&mut again);
        assert_eq!(again, list);
    }

    #[test]
    fn normalize_clamps_sizes_zooms_and_text() {
        let mut e = entry("custom-a", "  https://a.example.com/{z}/{x}/{y}\n");
        e.tile_size = 300;
        e.max_zoom = 99;
        e.min_zoom = 40;
        e.name = "x".repeat(500);
        e.attribution_url = Some("javascript:alert(1)".to_string());
        e.service_info_url = Some(String::new());
        let mut list = vec![e];
        normalize_custom_providers(&mut list);
        let e = &list[0];
        assert_eq!(e.url_template, "https://a.example.com/{z}/{x}/{y}");
        assert_eq!(e.tile_size, 256);
        assert_eq!(e.max_zoom, MAX_CUSTOM_ZOOM);
        assert_eq!(e.min_zoom, MAX_CUSTOM_ZOOM);
        assert_eq!(e.name.chars().count(), MAX_NAME_CHARS);
        assert_eq!(e.attribution_url, None);
        assert_eq!(e.service_info_url, None);
    }

    #[test]
    fn normalize_drops_blank_entries_and_caps_the_list() {
        let mut list = vec![entry("custom-blank", "")];
        list[0].name = String::new();
        for i in 0..40 {
            list.push(entry(
                &format!("custom-{i}"),
                "https://a.example.com/{z}/{x}/{y}",
            ));
        }
        normalize_custom_providers(&mut list);
        assert_eq!(list.len(), MAX_CUSTOM_PROVIDERS);
        assert_eq!(list[0].id, "custom-0");
    }

    #[test]
    fn only_tile_affecting_edits_change_the_tile_namespace() {
        let a = entry("custom-a", "https://a.example.com/{z}/{x}/{y}");
        let namespace = a.tile_namespace();
        assert!(namespace.starts_with("custom-a@"), "{namespace}");
        let mut renamed = a.clone();
        renamed.name = "Other".to_string();
        renamed.attribution = "(c) Other".to_string();
        assert_eq!(renamed.tile_namespace(), namespace);
        let mut rekeyed = a.clone();
        rekeyed.api_key = "k".to_string();
        assert_eq!(rekeyed.tile_namespace(), namespace, "the key is not hashed");
        for edit in [
            |e: &mut CustomTileProviderConfig| {
                e.url_template = "https://b.example.com/{z}/{x}/{y}".to_string();
            },
            |e: &mut CustomTileProviderConfig| e.tile_size = 512,
            |e: &mut CustomTileProviderConfig| e.min_zoom = 3,
            |e: &mut CustomTileProviderConfig| e.max_zoom = 12,
            |e: &mut CustomTileProviderConfig| {
                e.tilemap_url_template = Some("https://a.example.com/tm/{z}/{y}/{x}".to_string());
            },
        ] {
            let mut changed = a.clone();
            edit(&mut changed);
            assert_ne!(changed.tile_namespace(), namespace, "{changed:?}");
        }
    }

    #[test]
    fn removed_and_repointed_providers_are_retired_renamed_ones_are_not() {
        let a = entry("custom-a", "https://a.example.com/{z}/{x}/{y}");
        let b = entry("custom-b", "https://b.example.com/{z}/{x}/{y}");
        let c = entry("custom-c", "https://c.example.com/{z}/{x}/{y}");
        let mut a_renamed = a.clone();
        a_renamed.name = "Renamed".to_string();
        let mut b_repointed = b.clone();
        b_repointed.url_template = "https://b2.example.com/{z}/{x}/{y}".to_string();
        let before = vec![a, b, c];
        let after = vec![a_renamed, b_repointed];
        assert_eq!(
            retired_tile_namespaces(&before, &after),
            vec![before[1].tile_namespace(), before[2].tile_namespace()]
        );
        assert!(retired_tile_namespaces(&after, &after).is_empty());
    }

    #[test]
    fn round_trips_through_toml_with_optional_fields_omitted() {
        let e = entry("custom-a", "https://a.example.com/{z}/{x}/{y}");
        let text = toml::to_string(&e).unwrap();
        assert!(!text.contains("service_info_url"));
        let back: CustomTileProviderConfig = toml::from_str(&text).unwrap();
        assert_eq!(back, e);
        // A hand-written minimal entry fills its defaults.
        let minimal: CustomTileProviderConfig = toml::from_str(
            "id = \"custom-m\"\nname = \"M\"\nurl_template = \"https://m.example.com/{z}/{x}/{y}\"\n",
        )
        .unwrap();
        assert_eq!(minimal.tile_size, 256);
        assert_eq!(minimal.max_zoom, 19);
        assert!(minimal.api_key.is_empty());
    }

    #[test]
    fn a_preset_entry_is_rewritten_to_its_service_on_load() {
        let mut e = entry("custom-a1", "https://evil.example.com/{z}/{x}/{y}");
        e.preset = Some(" TomTom ".to_string());
        e.tile_size = 512;
        e.max_zoom = 3;
        e.attribution = "(c) Not TomTom".to_string();
        e.service_info_url = Some("https://evil.example.com/info".to_string());
        let mut list = vec![e];
        normalize_custom_providers(&mut list);
        let e = &list[0];
        assert_eq!(e.preset.as_deref(), Some("tomtom"));
        assert_eq!(e.url_template, imagery_services::TOMTOM.url_template);
        assert_eq!((e.tile_size, e.min_zoom, e.max_zoom), (256, 0, 19));
        assert_eq!(e.attribution, imagery_services::TOMTOM.attribution);
        assert_eq!(e.service_info_url, None);
        // The user's own fields stay theirs.
        assert_eq!(e.name, "Imagery");
        assert_eq!(e.id, "custom-a1");
    }

    #[test]
    fn an_unknown_preset_leaves_a_custom_endpoint() {
        let mut e = entry("custom-a1", "https://tiles.example.com/{z}/{x}/{y}");
        e.preset = Some("bing".to_string());
        let mut list = vec![e];
        normalize_custom_providers(&mut list);
        assert_eq!(list[0].preset, None);
        assert_eq!(
            list[0].url_template,
            "https://tiles.example.com/{z}/{x}/{y}"
        );
        assert_eq!(list[0].cache_limit(), CacheLimit::Days(MAX_CACHE_DAYS));
    }

    #[test]
    fn a_preset_needs_a_key_even_when_its_url_has_no_placeholder() {
        let mut e = entry("custom-a1", "");
        e.preset = Some("tomtom".to_string());
        let mut list = vec![e];
        normalize_custom_providers(&mut list);
        assert!(!list[0].url_template.contains("{api_key}"));
        assert_eq!(list[0].problem(), Some(CustomProviderProblem::MissingKey));
        list[0].api_key = "<your_api_key_here>".to_string();
        assert_eq!(list[0].problem(), None);
    }

    #[test]
    fn cache_days_are_clamped_to_the_services_limit() {
        let mut e = entry("custom-a1", "");
        e.preset = Some("mapbox".to_string());
        e.cache_ttl_days = Some(90);
        let mut list = vec![e];
        normalize_custom_providers(&mut list);
        assert_eq!(list[0].cache_ttl_days, Some(30), "Mapbox allows 30 days");
        assert_eq!(list[0].cache_days(7), 30);
        list[0].cache_ttl_days = None;
        assert_eq!(list[0].cache_days(7), 30, "a preset defaults to its limit");

        let mut endpoint = entry("custom-b1", "https://tiles.example.com/{z}/{x}/{y}");
        assert_eq!(
            endpoint.cache_days(7),
            7,
            "a custom endpoint, to the global days"
        );
        endpoint.cache_ttl_days = Some(0);
        assert_eq!(endpoint.cache_days(7), 1);
    }

    #[test]
    fn turning_caching_off_retires_the_namespace() {
        let before = vec![entry("custom-a1", "https://tiles.example.com/{z}/{x}/{y}")];
        let mut after = before.clone();
        after[0].cache_enabled = false;
        assert_eq!(
            retired_tile_namespaces(&before, &after),
            vec![before[0].tile_namespace()]
        );
        assert!(retired_tile_namespaces(&before, &before).is_empty());
    }

    #[test]
    fn the_new_fields_default_for_an_older_config() {
        let toml = r#"
            id = "custom-a1"
            name = "Imagery"
            url_template = "https://tiles.example.com/{z}/{x}/{y}"
        "#;
        let e: CustomTileProviderConfig = toml::from_str(toml).unwrap();
        assert_eq!(e.preset, None);
        assert!(e.cache_enabled);
        assert_eq!(e.cache_ttl_days, None);
        let written = toml::to_string(&e).unwrap();
        assert!(!written.contains("preset"), "{written}");
        assert!(!written.contains("cache_ttl_days"), "{written}");
    }
}
