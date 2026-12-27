//! The imagery services Stalagmight knows by name: Mapbox, TomTom and Esri.
//!
//! A service here is used two ways. All three are BUILT IN, with keys
//! baked into the build (`crate::tile_providers`). They are also PRESETS
//! for an entry in `map.custom_providers`: "bring your own key". A preset entry
//! (`CustomTileProviderConfig::preset`) takes the service's endpoint, tile size,
//! zoom range and credit from here, and normalisation rewrites them on every
//! load. Only its name, its key and its cache settings are the user's, so a
//! preset entry cannot drift from what the service actually needs.
//!
//! Each service also carries the most its terms let a client cache
//! ([`CacheLimit`]). A built-in provider always caches to that limit, which
//! keeps requests against the app's own quota down. A custom entry may be set
//! lower, never higher.
//!
//! The terms behind each limit:
//! - Mapbox, Product Terms cl. 2.8.1
//!   (<https://www.mapbox.com/legal/product-terms>): an end user's device may
//!   cache map content for up to 30 days.
//! - TomTom, Terms and Conditions cl. 11.4
//!   (<https://docs.tomtom.com/legal/terms-and-conditions/>): content may be
//!   cached only where the response's cache control headers allow it, and
//!   never for longer than their maximum age.
//! - Esri, Product-Specific Terms of Use
//!   (<https://www.esri.com/en-us/legal/terms/product-specific-scope-of-use>):
//!   no number of days, and no offline or bulk storage, so the Esri preset
//!   keeps to the headers like TomTom, conservatively.

/// How long a client may keep one of a service's tiles.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CacheLimit {
    /// Up to this many days after the tile was fetched. Within that period a
    /// tile is still served as current only while its response's `max-age`
    /// lasts; after that it is revalidated, or served stale when offline.
    Days(u32),
    /// Only while the response's own `max-age` lasts. The tile is deleted when
    /// it expires: it is never revalidated from or served stale.
    Headers,
}

/// The most days any provider's tiles may be kept: the bound on a custom
/// endpoint's setting, and the retention a [`CacheLimit::Headers`] service is
/// given so that its `max-age` alone decides.
pub const MAX_CACHE_DAYS: u32 = 365;

impl CacheLimit {
    /// The highest retention, in days, this limit allows.
    pub const fn max_days(self) -> u32 {
        match self {
            Self::Days(days) => days,
            Self::Headers => MAX_CACHE_DAYS,
        }
    }

    /// `true` when a tile may be kept only while its `max-age` lasts.
    pub const fn header_bound(self) -> bool {
        matches!(self, Self::Headers)
    }
}

/// One known imagery service.
#[derive(Debug)]
pub struct ImageryService {
    /// Stable id: the built-in provider's id, and `CustomTileProviderConfig::preset`.
    pub id: &'static str,
    /// The service's name ("TomTom").
    pub name: &'static str,
    /// The imagery product's name ("TomTom Satellite").
    pub display_label: &'static str,
    /// Tile URL template. `{api_key}` is replaced with the key, unless the key
    /// travels in `key_header` instead.
    pub url_template: &'static str,
    /// An HTTP header the key is sent in, so it stays out of the URL.
    pub key_header: Option<&'static str>,
    /// Pixel size of one tile.
    pub tile_size: u32,
    pub min_zoom: u32,
    pub max_zoom: u32,
    /// The credit shown on the map. For a service with a live credit source
    /// (`service_info_url`, `caption_url`) this is the offline fallback.
    pub attribution: &'static str,
    /// The credit as linked parts, when the service asks for links. Their
    /// labels joined by spaces equal `attribution`.
    pub attribution_links: &'static [(&'static str, &'static str)],
    /// A logo the service requires on the map (`mapbox` = the Mapbox wordmark).
    pub attribution_logo: Option<&'static str>,
    /// A notice credited in About ("Powered by Esri").
    pub attribution_notice: Option<&'static str>,
    /// The brand URL the credit links to.
    pub attribution_url: Option<&'static str>,
    /// ArcGIS service metadata whose `copyrightText` is the live credit.
    pub service_info_url: Option<&'static str>,
    /// ArcGIS `tilemap` endpoint saying which tiles have imagery.
    pub tilemap_url_template: Option<&'static str>,
    /// TomTom Copyright API caption endpoint: the live credit, read with the
    /// key in `key_header`.
    pub caption_url: Option<&'static str>,
    /// Appended to the live caption: the imagery supplier's credit, which the
    /// caption does not carry.
    pub caption_suffix: Option<&'static str>,
    /// The most its terms let a client cache.
    pub cache_limit: CacheLimit,
    /// The terms that limit is read from.
    pub terms_url: &'static str,
    /// Where a user gets their own key.
    pub key_url: &'static str,
}

/// Mapbox Satellite through the Static Tiles API (`mapbox/satellite-v9`,
/// imagery only). 512 px tiles cover the ground of four 256 px ones, so the map
/// sends a quarter of the requests, and Mapbox bills per request.
pub const MAPBOX: ImageryService = ImageryService {
    id: "mapbox",
    name: "Mapbox",
    display_label: "Mapbox Satellite",
    url_template: "https://api.mapbox.com/styles/v1/mapbox/satellite-v9/tiles/512/{z}/{x}/{y}?access_token={api_key}",
    key_header: None,
    tile_size: 512,
    min_zoom: 0,
    // The Static Tiles API answers 422 past z22.
    max_zoom: 22,
    // Mapbox's required credit: the logo plus these links
    // (<https://docs.mapbox.com/help/dive-deeper/attribution/>), the same four
    // the `mapbox.satellite` TileJSON carries.
    attribution: "© Mapbox © OpenStreetMap Improve this map © Maxar",
    attribution_links: &[
        ("© Mapbox", "https://www.mapbox.com/about/maps"),
        ("© OpenStreetMap", "https://www.openstreetmap.org/copyright"),
        ("Improve this map", "https://www.mapbox.com/contribute/"),
        ("© Maxar", "https://www.maxar.com/"),
    ],
    attribution_logo: Some("mapbox"),
    attribution_notice: None,
    attribution_url: Some("https://www.mapbox.com/about/maps"),
    service_info_url: None,
    tilemap_url_template: None,
    caption_url: None,
    caption_suffix: None,
    cache_limit: CacheLimit::Days(30),
    terms_url: "https://www.mapbox.com/legal/product-terms",
    key_url: "https://account.mapbox.com/access-tokens/",
};

/// TomTom Orbis Maps satellite raster tiles (Map Display API v2). The key goes
/// in the `TomTom-Api-Key` header, which TomTom recommends over the `key`
/// query parameter.
pub const TOMTOM: ImageryService = ImageryService {
    id: "tomtom",
    name: "TomTom",
    display_label: "TomTom Satellite",
    url_template:
        "https://api.tomtom.com/maps/orbis/display/satellite/tile/{z}/{x}/{y}?apiVersion=2",
    key_header: Some("TomTom-Api-Key"),
    // Satellite tiles come at 256 px only.
    tile_size: 256,
    min_zoom: 0,
    max_zoom: 19,
    // Terms cl. 17.3: the credit is the Copyright API's caption; the imagery
    // itself is Vantor's (TomTom's product attributions).
    attribution: "© TomTom, © OpenStreetMap, Satellite imagery © Vantor",
    attribution_links: &[],
    // TomTom's logo needs its prior written approval, so none is shown.
    attribution_logo: None,
    attribution_notice: None,
    attribution_url: Some("https://www.tomtom.com/"),
    service_info_url: None,
    tilemap_url_template: None,
    caption_url: Some("https://api.tomtom.com/maps/orbis/copyrights/caption?apiVersion=2"),
    caption_suffix: Some(", Satellite imagery © Vantor"),
    cache_limit: CacheLimit::Headers,
    terms_url: "https://docs.tomtom.com/legal/terms-and-conditions/",
    key_url: "https://developer.tomtom.com/",
};

/// Esri World Imagery through the ArcGIS basemap service, for a key from an
/// ArcGIS Location Platform account (its keys expire within a year). The source names are read live from the
/// public service metadata (Esri asks for them to stay current), and the
/// public tilemap says where there is imagery; neither is sent the key.
pub const ESRI: ImageryService = ImageryService {
    id: "esri",
    name: "Esri",
    display_label: "Esri World Imagery",
    url_template: "https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token={api_key}",
    key_header: None,
    tile_size: 256,
    min_zoom: 0,
    max_zoom: 19,
    attribution: "Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community",
    attribution_links: &[],
    attribution_logo: None,
    attribution_notice: Some("Powered by Esri"),
    attribution_url: Some("https://www.esri.com"),
    service_info_url: Some(
        "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer?f=json",
    ),
    tilemap_url_template: Some(
        "https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tilemap/{z}/{y}/{x}/128/128",
    ),
    caption_url: None,
    caption_suffix: None,
    cache_limit: CacheLimit::Headers,
    terms_url: "https://www.esri.com/en-us/legal/terms/product-specific-scope-of-use",
    key_url: "https://location.arcgis.com/",
};

/// Every known service, in the order Settings offers them.
pub const SERVICES: [&ImageryService; 3] = [&TOMTOM, &ESRI, &MAPBOX];

/// The known service with this id.
pub fn service(id: &str) -> Option<&'static ImageryService> {
    SERVICES.into_iter().find(|s| s.id == id)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn link_labels_spell_the_credit() {
        for service in SERVICES {
            if service.attribution_links.is_empty() {
                continue;
            }
            let joined: Vec<&str> = service.attribution_links.iter().map(|l| l.0).collect();
            assert_eq!(joined.join(" "), service.attribution, "{}", service.id);
        }
    }

    #[test]
    fn every_template_has_the_tile_placeholders() {
        for service in SERVICES {
            let url = service.url_template;
            assert!(url.starts_with("https://"), "{}", service.id);
            for placeholder in ["{z}", "{x}", "{y}"] {
                assert!(
                    url.contains(placeholder),
                    "{} lacks {placeholder}",
                    service.id
                );
            }
            // The key travels exactly one way.
            assert_ne!(
                url.contains("{api_key}"),
                service.key_header.is_some(),
                "{}",
                service.id
            );
        }
    }

    #[test]
    fn limits_read_as_the_terms_say() {
        assert_eq!(MAPBOX.cache_limit, CacheLimit::Days(30));
        assert_eq!(MAPBOX.cache_limit.max_days(), 30);
        assert!(!MAPBOX.cache_limit.header_bound());
        assert!(TOMTOM.cache_limit.header_bound());
        assert_eq!(TOMTOM.cache_limit.max_days(), MAX_CACHE_DAYS);
        assert!(ESRI.cache_limit.header_bound());
    }

    #[test]
    fn services_are_found_by_id() {
        assert_eq!(service("tomtom").map(|s| s.name), Some("TomTom"));
        assert!(service("TomTom").is_none(), "ids are exact");
        assert!(service("").is_none());
    }
}
