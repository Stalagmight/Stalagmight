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
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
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
        if url.contains("{api_key}") && self.api_key.trim().is_empty() {
            return Some(CustomProviderProblem::MissingKey);
        }
        None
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
/// provider was removed, or its edit changes what a tile request returns
/// ([`CustomTileProviderConfig::tile_namespace`]). Their stored tiles can no
/// longer be served, so they are only disk space (and someone's imagery).
pub fn retired_tile_namespaces(
    before: &[CustomTileProviderConfig],
    after: &[CustomTileProviderConfig],
) -> Vec<String> {
    let kept: Vec<String> = after
        .iter()
        .map(CustomTileProviderConfig::tile_namespace)
        .collect();
    before
        .iter()
        .map(CustomTileProviderConfig::tile_namespace)
        .filter(|namespace| !kept.contains(namespace))
        .collect()
}

#[cfg(test)]
#[expect(clippy::unwrap_used)]
mod tests {
    use super::*;

    fn entry(id: &str, url: &str) -> CustomTileProviderConfig {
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
}
