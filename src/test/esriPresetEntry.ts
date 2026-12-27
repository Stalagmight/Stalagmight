import type { CustomTileProviderConfig } from '../types/tile';

/**
 * An Esri World Imagery entry as the Esri preset adds it (with a key), for
 * tests of the live ArcGIS credit. Mirrors `ESRI` in
 * `src-tauri/crates/core/src/config/imagery_services.rs`.
 */
export function esriPresetEntry(id: string, name = 'Esri World Imagery'): CustomTileProviderConfig {
  return {
    id,
    name,
    preset: 'esri',
    url_template:
      'https://ibasemaps-api.arcgis.com/arcgis/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}?token={api_key}',
    api_key: '<your_api_key_here>',
    attribution: 'Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community',
    tile_size: 256,
    min_zoom: 0,
    max_zoom: 19,
    attribution_notice: 'Powered by Esri',
    attribution_url: 'https://www.esri.com',
    service_info_url: 'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer?f=json',
    tilemap_url_template:
      'https://services.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tilemap/{z}/{y}/{x}/128/128',
    cache_enabled: true,
  };
}
