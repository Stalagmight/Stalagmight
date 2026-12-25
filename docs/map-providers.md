# Map imagery providers

Satellite imagery under the survey, in Global View and in the Line Preview comes
from one selected **imagery provider**. Stalagmight ships one built-in provider,
**Mapbox Satellite**, and lets users add their own tile services in
**Settings > Map > Imagery providers** and switch between them.

| Piece | Where |
|-------|-------|
| Built-in registry, URL expansion, key redaction | `src-tauri/crates/core/src/tile_providers.rs` |
| Custom provider config, validation, normalization | `src-tauri/crates/core/src/config/map_providers.rs` (`map.custom_providers`) |
| Tile fetch, cache, overzoom (one path for every provider) | `src-tauri/src/lib.rs` (`stalagmight-tiles://` handler, `fetch_tile_from_network`) |
| Provider test (Settings "Test" button) | `src-tauri/src/commands/cache.rs` (`test_tile_provider`) |
| Frontend resolution of the selected provider | `src/hooks/useSatelliteImagery.ts`, `src/components/Map/satelliteLayer.ts` |
| Settings UI | `src/components/Dialogs/settings/MapProvidersSection.tsx`, `MapProviderEditor.tsx` |
| On-map credit and logo | `src/components/Map/MapAttribution.tsx`; About: `src/components/Dialogs/AboutMapImagery.tsx` |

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

## User-defined providers

A user who may use another tile service (their organisation's licensed
imagery, an agency orthophoto service, Esri World Imagery under their own
agreement) adds it in Settings > Map > Imagery providers. Each entry is a
`[[map.custom_providers]]` table in `config.toml`:

```toml
[map]
satellite_provider = "custom-0a1b2c3d"   # the selected provider: "mapbox" or a custom id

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
```

Rules (enforced on save by `normalize_custom_providers`, mirrored in the form by
`src/utils/mapProviders.ts`):

- The URL must be `http(s)://` with a host and contain `{z}`, `{x}` and `{y}`
  (or `{-y}` for a TMS service). `{api_key}` is replaced with the
  percent-encoded key; a URL with `{api_key}` and no key is incomplete. A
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
the user's providers. A per-provider TTL override (`[cache.providers.<id>]`)
applies to every namespace of that id.

**Testing.** The editor's Test button calls `test_tile_provider` with the
entry as typed. It fetches one tile at zoom 15 (clamped to the entry's range)
over the project's GPS location, or the GPS origin setting when there is none,
checks that the answer decodes as an image, and shows it. Each failure has its
own message: refused (401/403), no tile (404), rate limited (429), other HTTP,
unreachable, not an image.

### The Esri World Imagery template

Esri World Imagery was the built-in provider before Mapbox. It is no longer
built in; the Add provider dialog offers it as a template (the old URLs,
credit, `Powered by Esri` notice, live source names and tilemap), and adding it
requires the user to confirm that their own Esri license covers the use. An
existing config that selected `esri` switches to Mapbox on upgrade; the user
re-adds Esri from the template if they are licensed for it.
