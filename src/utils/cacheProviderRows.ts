import type { CacheStats } from '../types/cache';
import type { CustomTileProviderConfig, TileProviderInfo } from '../types/tile';

/** One line of Settings > Cache's "By provider" list. */
export interface CacheProviderRow {
  /** The provider id the tiles are stored under. */
  id: string;
  /** What the user calls it: the built-in's label or the entry's name; else the id. */
  label: string;
  tiles: number;
  bytes: number;
}

/**
 * The tile cache's namespaces as one row per provider, named the way the
 * imagery dropdown names it. A custom provider's tiles are stored as
 * `<id>@<revision>`, one namespace per endpoint it has had, so those fold into
 * its single row; a provider no longer configured keeps its bare id.
 */
export function cacheProviderRows(
  providers: CacheStats['providers'],
  builtins: readonly TileProviderInfo[] | null,
  custom: readonly CustomTileProviderConfig[],
  unnamed: string,
): CacheProviderRow[] {
  const rows = new Map<string, CacheProviderRow>();
  for (const [namespace, held] of Object.entries(providers)) {
    const id = namespace.split('@')[0] ?? namespace;
    const row = rows.get(id) ?? { id, label: labelOf(id, builtins, custom, unnamed), tiles: 0, bytes: 0 };
    row.tiles += Number(held.tiles);
    row.bytes += Number(held.bytes);
    rows.set(id, row);
  }
  return [...rows.values()];
}

function labelOf(
  id: string,
  builtins: readonly TileProviderInfo[] | null,
  custom: readonly CustomTileProviderConfig[],
  unnamed: string,
): string {
  const builtin = builtins?.find((p) => p.name === id);
  if (builtin) return builtin.display_label;
  const entry = custom.find((p) => p.id === id);
  if (entry) return entry.name.trim() || unnamed;
  return id;
}
