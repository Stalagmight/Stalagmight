# Map imagery providers

Satellite imagery under the survey, in Global View and in the Line Preview comes
from one selected **imagery provider**. Stalagmight ships three built-in
providers, **Esri World Imagery** (the default), **Mapbox Satellite** and
**TomTom Satellite**, and lets
users add their own in **Settings > Map > Imagery provider**: Mapbox, TomTom or
Esri with their own key (a *preset*), or any XYZ tile service by its URL (a
*custom endpoint*).

**TomTom is currently hidden in Settings**, both the built-in and the preset,
until its licence for this app is settled
([#915](https://github.com/Stalagmight/Stalagmight/issues/915)). The code below
is all still there: `HIDDEN_SERVICES` in `src/utils/mapProviders.ts` is the one
switch. A config that already selects TomTom, or has a TomTom entry, keeps
working. Do not set the `TOMTOM_API_KEY` secret meanwhile: hiding the provider
does not keep the key out of the binary.

| Piece | Where |
|-------|-------|
| The known services: endpoints, credits, cache limits, terms | `src-tauri/crates/core/src/config/imagery_services.rs` |
| Built-in registry, URL expansion, key redaction, retention | `src-tauri/crates/core/src/tile_providers.rs` |
| Custom provider config, validation, normalization | `src-tauri/crates/core/src/config/map_providers.rs` (`map.custom_providers`) |
| Tile fetch, cache, overzoom (one path for every provider) | `src-tauri/src/lib.rs` (`stalagmight-tiles://` handler, `fetch_tile_from_network`) |
| Provider test (Settings "Test" button) | `src-tauri/src/commands/cache.rs` (`test_tile_provider`) |
| Frontend resolution of the selected provider | `src/hooks/useSatelliteImagery.ts`, `src/components/Map/satelliteLayer.ts` |
| Settings UI | `src/components/Dialogs/settings/ImageryProviders.tsx` (dropdown), `ProviderPanel.tsx`, `ProviderCache.tsx`, `AddProviderDialog.tsx` |
| Header-bound cache mode | `src-tauri/crates/persistence/src/cache/tiles.rs` (`set_header_bound_providers`) |
| On-map credit and logo | `src/components/Map/MapAttribution.tsx`; About: `src/components/Dialogs/AboutMapImagery.tsx` |

## The built-in keys

| Provider | Build variable | GitHub secret | Kind of key |
|----------|----------------|---------------|-------------|
| Esri World Imagery (default) | `ESRI_API_KEY` | `ESRI_API_KEY` | an ArcGIS Location Platform API key with the basemaps privilege only |
| Mapbox Satellite | `MAPBOX_ACCESS_TOKEN` | `MAPBOX_ACCESS_TOKEN` | a public `pk.` token (an `sk.` token fails the build) |
| TomTom Satellite | `TOMTOM_API_KEY` | `TOMTOM_API_KEY` | an API key with the Map Display API enabled |

All are compiled in with `option_env!` and work the same way: `release.yml`
exports each only when its secret is non-empty, a build without one still runs
with that provider listed as unavailable, and nothing is ever sent for it.
Locally, set the variable in the build's environment, e.g.
`TOMTOM_API_KEY="$(cat <file outside the repo>)" ./scripts/dev.sh`. Never
commit any. Domain or URL restrictions are for websites and do not protect a
key inside a desktop app, so watch each account's usage and rotate the key like
any public credential.

## The Esri API key

Esri World Imagery needs an API key from an ArcGIS Location Platform account
(<https://location.arcgis.com/>). Esri documents API keys as embedded directly
in public apps. Give the key only the basemaps privilege.

- **The key expires, after a year at most.** Every build that carries it stops
  showing Esri imagery on that day, including versions already installed. Set
  the longest expiry, put a fresh key in the `ESRI_API_KEY` secret before it
  runs out, and release a version with it early enough for users to update. A
  credential holds two keys, so the new one can ship while the old still works.
  Changing the credential's privileges or expiry invalidates its keys at once.
- **An expired key is refused with HTTP 200** and
  `{"error":{"code":498,...}}`, not a 401. `arcgis_error_status` in
  `tile_network.rs` turns that into a 401, so the answer is never taken for a
  tile, and Test reports it as refused. On desktop, a 401 or 403 shows an
  access warning for the selected provider. Only a transport failure can
  mark the app offline. Cached tiles do not change connectivity status.
- **Usage** is billed to the account: 2 million basemap tiles a month are free,
  then $0.15 per 1,000 (2026-12-26). Tiles are 256 px and last a day, so Esri
  costs more requests than Mapbox for the same map.

## The Mapbox access token

Mapbox Satellite needs a Mapbox **public** access token (`pk.` prefix). The
token is compiled into the binary; there is no runtime file or setting for it.

- **Release builds (CI):** add a repository secret named `MAPBOX_ACCESS_TOKEN`
  (GitHub: Settings > Secrets and variables > Actions). `release.yml` passes it
  to the build step, which exports it only when it is non-empty, like the other
  optional secrets.
- **Local builds:** set `MAPBOX_ACCESS_TOKEN` in the environment of the build,
  e.g. `MAPBOX_ACCESS_TOKEN=<your_token_here> ./scripts/dev.sh`, or keep it in a
  file outside the repository and read it into the environment. Never commit it.
- **Without a token** the app builds and runs: Mapbox Satellite is listed as
  unavailable, no request is sent to Mapbox (the backend answers its tile
  requests locally with a 401), and the map says "Satellite imagery unavailable"
  with a click through to Settings > Map, where the user can add a provider of
  their own.

The token is read with `option_env!("MAPBOX_ACCESS_TOKEN")` in
`tile_providers.rs`, and a compile-time assert rejects a secret `sk.` token: a
public token is what Mapbox intends for a client application, and anything in
the binary can be extracted from it. Give the token only the public scopes it
needs (`styles:tiles` is what the Static Tiles API checks), watch its usage in
the Mapbox account, and rotate it like any public key. URL restrictions are
meant for websites and do not protect a desktop app's token.

Cargo tracks `option_env!` as a build input, so changing or unsetting the
variable rebuilds `stalagmight-core` and the app crate.

### What Mapbox is asked for

The Static Tiles API, `styles/v1/mapbox/satellite-v9/tiles/512/{z}/{x}/{y}`:
satellite imagery with no labels, 512 px JPEG tiles, zoom 0 to 22. 512 px
tiles cover the same ground per tile as 256 px ones at the same z/x/y, so the
map asks for a quarter of the tiles, and Mapbox bills per request. Responses
carry `Cache-Control: max-age=43200` and an ETag, so the existing tile cache
(see [configuration](configuration.md#cache)) keeps a tile for 12 hours and then
revalidates it with a body-less `304`.

### What TomTom is asked for

The Orbis Maps Map Display API (v2) satellite raster tiles,
`maps/orbis/display/satellite/tile/{z}/{x}/{y}?apiVersion=2`: 256 px JPEG
tiles, zoom 0 to 19, imagery by Vantor. The key goes in the `TomTom-Api-Key`
header (`ImageryService::key_header`), which TomTom recommends over the `key`
query parameter, so it is never in a URL or a log line. Responses carry
`Cache-Control: private, max-age=7776000` (90 days) and an ETag.

TomTom's terms (<https://docs.tomtom.com/legal/terms-and-conditions/>,
cl. 17.3) require the credit to come from its Copyright API, and its logo needs
TomTom's prior written approval, so none is shown. `tile_attribution.rs` reads
`maps/orbis/copyrights/caption?apiVersion=2` with the same key header (only on
the tile endpoint's own origin), takes `copyrightsCaption` (today
`©TomTom, ©OpenStreetMap`) and appends `, Satellite imagery © Vantor`, the
imagery supplier's credit from TomTom's product attributions, which the
caption leaves out. Offline, the compiled-in
`© TomTom, © OpenStreetMap, Satellite imagery © Vantor` is shown.

### Attribution

Mapbox requires its logo and its text credit, as links, on any map showing its
tiles ([Mapbox attribution](https://docs.mapbox.com/help/dive-deeper/attribution/)):
`© Mapbox`, `© OpenStreetMap`, `Improve this map` and `© Maxar`. `MapAttribution`
draws the logo straight on the imagery, beside the credit bar, on every
surface; when the map is too narrow the credit collapses behind the `i` chip
and the logo stays. Links open in the system browser (`openUrl`).

The logo is `src/assets/mapbox-logo.svg`, the default Mapbox wordmark extracted
unmodified from the `mapbox-gl` v1.13.3 stylesheet (`.mapboxgl-ctrl-logo`).
Mapbox does not allow the logo to be restyled, so it is not themed.

## Caching, per provider

Every provider caches under its own terms, and the stricter of those terms and
the response's `Cache-Control` always wins: a tile is stored only when its
response grants it, and is served as current only while its `max-age` lasts.
On top of that each service has a limit (`ImageryService::cache_limit`):

| Service | Limit | Why |
|---------|-------|-----|
| Mapbox | `Days(30)`: kept up to 30 days, revalidated after `max-age` (12 h), and served stale while offline | Product Terms cl. 2.8.1: up to 30 days on the end user's device |
| TomTom | `Headers`: kept only while the response's `max-age` lasts (90 days, checked 2026-12-26), then deleted | Terms cl. 11.4: cached only where the headers allow, never past their maximum age; "Results" include map tiles |
| Esri | `Headers`, as TomTom (`max-age` 1 day, checked 2026-12-26) | the terms set no number of days and rule out offline or bulk storage, so the preset keeps to the headers, conservatively |
| Custom endpoint | up to 365 days | the user knows their own terms |

`Headers` is the cache's *header-bound* mode
(`TileCache::set_header_bound_providers`): such a tile is never revalidated
from or served stale, a response without a positive `max-age` (including
`no-cache`) is not stored at all, and once it expires it is never shown again:
it is deleted the next time it is asked for, or by the retention sweep (at
most a minute after the next tile stored, at start-up and on every settings
save), whichever comes first.

A key that travels in a header (TomTom) is sent only to the service's own
origin, and a request carrying one follows no redirect: ureq forwards every
header but `Authorization` and `Cookie` to wherever a redirect points, so a
`3xx` is refused as a failed fetch instead.

- **Built-in providers** always cache to their limit, which keeps requests
  against the app's own Mapbox and TomTom quotas as low as possible. There is
  nothing to set; `[cache.providers.<id>] ttl_days` can only lower it.
- **A user's provider** shows a cache toggle and a "keep tiles for" number,
  from 1 to its limit. A preset defaults to its service's limit, a custom
  endpoint to `cache.tile_ttl_days`. Turning caching off deletes the provider's
  tiles on Save (`retired_tile_namespaces`) and stops it reading or writing the
  cache; it is also dropped at startup like a removed provider.
- `cache.tile_cache_enabled` still switches the whole cache off.

Retention is applied when the cache opens and again on every settings save or
reload (`AppState::refresh_tile_retention`), so a change takes effect at once.
Each provider's panel shows what it holds (`get_cache_stats`, summing `<id>`
and `<id>@<revision>`) with its own Clear. For a header-bound provider it also
says how long the provider lets each tile stay right now: the longest lifetime
(`expires_at - fetched_at`) among its tiles fetched in the hour up to the
newest (`RECENT_LIFETIME_WINDOW_SECS`), rounded down ("Right now Esri lets each
tile stay up to 1 day"), and that the days setting decides when it is sooner.
Not the newest tile alone: Esri's tiles come through CloudFront, and a cached
copy arrives with its `Age` (20 minutes, say) taken off the day. Nothing is
said until a tile is stored, since only a response tells.

## User-defined providers

In Settings > Map > Imagery provider, the dropdown lists the built-in
providers, the user's own, and **Add provider…**, which offers:

- **TomTom, Esri, Mapbox** with your own key. A preset entry has `preset =
  "tomtom"` (or `esri`, `mapbox`); its endpoint, tile size, zoom range and
  credit are the service's and are rewritten on every load
  (`CustomTileProviderConfig::apply_preset`), so only its name, key and cache
  settings are the user's. The Esri preset is the ArcGIS basemap service
  (`ibasemaps-api.arcgis.com`) for a key from an ArcGIS Location Platform
  account; its live source names and tilemap come from the public
  `services.arcgisonline.com` metadata, which is never sent the key. The
  backend hands the frontend each preset's entry as a save would store it
  (`get_imagery_presets`, `ImageryPresetInfo::template`), so a draft draws and
  fingerprints the same before Save as after.
- **Custom endpoint**: any XYZ tile service the user may use (their
  organisation's licensed imagery, an agency orthophoto service), with the full
  form below.

A built-in provider this build has no key for offers "Add TomTom with your own
key" (or Mapbox) from its panel. Each entry is a `[[map.custom_providers]]`
table in `config.toml`:

```toml
[map]
satellite_provider = "custom-0a1b2c3d"   # the selected provider: a built-in or custom id

[[map.custom_providers]]
id = "custom-0a1b2c3d"                   # minted by the app; "custom-" + 8 hex digits
name = "Agency orthophotos"
url_template = "https://tiles.example.com/{z}/{x}/{y}.jpg?key={api_key}"
api_key = "<your_api_key_here>"
attribution = "© Agency"                # shown on the map over the imagery
tile_size = 256                          # 256 or 512
min_zoom = 0
max_zoom = 19                            # up to 24; past it the map enlarges the last level
# Optional:
# attribution_notice = "Powered by Esri"   # shown in About
# attribution_url = "https://www.esri.com"
# service_info_url = "https://.../MapServer?f=json"   # ArcGIS: live source names
# tilemap_url_template = "https://.../tilemap/{z}/{y}/{x}/128/128?f=json"  # ArcGIS: skip empty tiles
# preset = "tomtom"          # a known service with the user's key; its endpoint fields are rewritten
# cache_enabled = false      # never cache this provider's tiles (default true)
# cache_ttl_days = 7         # keep tiles at most this long, up to the service's limit
```

Rules (enforced on save by `normalize_custom_providers`, mirrored in the form by
`src/utils/mapProviders.ts`):

- The URL must be `http(s)://` with a host and contain `{z}`, `{x}` and `{y}`
  (or `{-y}` for a TMS service). `{api_key}` is replaced with the
  percent-encoded key; a URL with `{api_key}` and no key is incomplete, and so
  is a preset with no key, wherever its key goes. A
  tilemap URL gets the key only when it is on the tile URL's own origin
  (`expand_tilemap_url`), so a key given for one service never reaches another
  host.
- A tile request past `max_zoom` is refused without a fetch (MapLibre never
  sends one; the guard keeps a hand-built URL from spending a billed request).
- An incomplete entry is kept (so the user can finish it) but never fetched: the
  backend answers its tile requests with a local 401.
- Ids are unique and stable; a missing or malformed id gets a deterministic
  replacement. At most 32 providers.
- An unknown `satellite_provider` (a removed provider, or `esri` from an older
  config) falls back to Mapbox on load.

**Privacy.** The key lives in `config.toml`. On Linux and macOS the app
creates that file with mode `0600`, and otherwise keeps the mode an existing
file has; while any provider holds a key it writes the file `0600` even over a
wider one (`save_with_general`'s `private_general`), so a config an older build
left `0664` stops being group-readable at the first save. A credential typed
straight into a URL (`user:password@`, or a `key=`, `token=`, `access_token=`
style parameter of 8 characters or more; `inline_credential`) counts as a key
here and is redacted like one; the form suggests moving it into the API key
field, where it is masked, and warns when a key would go over plain `http://`.
On Windows the file
inherits the per-user profile directory's ACL. The key is never sent to the
frontend's map layers: MapLibre only sees
`stalagmight-tiles://<id>/{z}/{y}/{x}?r=<revision>` (the revision never covers
the key), and the backend resolves
the URL and key per request. Logs carry the host only, and errors are redacted
(`TileProvider::redact`, raw and percent-encoded). Telemetry reports every
custom provider under the one name `custom`, never its id, host or name.

**Editing.** `?r=<revision>` is a hash of the fields that change what tiles a
provider returns (URL, size, zoom range, tilemap; `tileRevision`), so an edit
gives MapLibre a new URL and it drops the tiles it holds. A key-only edit keeps
the URL and rebuilds the map's source instead (`credentialKey`, an in-memory
hash), so tiles refused with the old key are asked for again. The backend's tile and
tilemap caches key a custom provider on its *namespace*, `<id>@<revision>`
(`CustomTileProviderConfig::tile_namespace`; the same fields without the key,
so no hash of a key is stored), not on its id. A re-pointed provider therefore
starts empty, and a tile fetched for the old definition is never served for
the new one: not when the cache was off at the edit, not for a request still
in flight, and not after a hand edit and Reload. Old namespaces are only disk
space; a settings save or reload deletes them right away
(`retired_tile_namespaces`), and every startup drops every namespace no
provider uses (`known_cache_namespaces`), unless `config.toml` could not be
read: then nothing is dropped, as the defaults standing in for it list none of
the user's providers. A provider's retention (`cache_ttl_days`, or a built-in
provider's `[cache.providers.<id>]`) applies to every namespace of that id.

**Testing.** The panel's Test button calls `test_tile_provider` with the
entry as it stands in the draft (normalised first, so a preset is tested
against its service's endpoint, with its key header). It fetches one tile at zoom 15 (clamped to the entry's range)
over the project's GPS location, or the GPS origin setting when there is none,
checks that the answer decodes as an image, and shows it. Each failure has its
own message: refused (401/403), no tile (404), rate limited (429), other HTTP,
unreachable, not an image.

### Esri World Imagery

Esri World Imagery is the default, as it was in releases up to v0.5.6, so a
config that selected `esri` keeps it on upgrade. Those releases used the keyless
tile endpoint; Esri's basemap terms want an ArcGIS account behind the requests,
so the built-in and the preset both use the keyed ArcGIS basemap service, with
the live `copyrightText`, the `Powered by Esri` notice in About, and the
tilemap.

### Licensing notes

- The built-in TomTom key is the app's, and like the Mapbox token it can be
  read out of the binary. TomTom keys are not designed to be public the way a
  Mapbox `pk.` token is; restrict the key in the TomTom developer portal to the
  APIs it needs (Map Display) and watch its usage.
- A Mapbox preset uses the user's own token. Mapbox's terms speak of a
  "Licensed Application" owned by the token's account holder, so the user is
  responsible for their account's terms, as with any custom endpoint.
- Icons are neutral letter badges (`ProviderIcon.tsx`), not the services'
  logos: Mapbox allows its logo only as its full wordmark at a readable size,
  TomTom's needs approval and Esri's a licence.
