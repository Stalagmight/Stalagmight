import { describe, it, expect, vi, beforeEach } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';
import type { TileProviderInfo } from '../../types/tile';

vi.mock('../../utils/ipc', () => ({
  invokeIpc: vi.fn(),
}));

import { invokeIpc } from '../../utils/ipc';
import {
  loadBuiltinTileProviders,
  resetBuiltinTileProviders,
  useBuiltinTileProviders,
} from '../useSatelliteImagery';

const mapbox: TileProviderInfo = {
  name: 'mapbox',
  display_label: 'Mapbox Satellite',
  attribution: '© Mapbox',
  attribution_links: [],
  attribution_logo: 'mapbox',
  attribution_notice: null,
  attribution_url: null,
  tile_size: 512,
  min_zoom: 0,
  max_zoom: 22,
  content_type_hint: 'image/jpeg',
  custom: false,
  available: false,
  problem: 'no_token',
  service: 'mapbox',
  cache_enabled: true,
  cache_header_bound: false,
  cache_limit_days: 30,
};

describe('useBuiltinTileProviders', () => {
  beforeEach(() => {
    resetBuiltinTileProviders();
    vi.mocked(invokeIpc).mockReset();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  it('reports what the backend says, custom providers left out', async () => {
    vi.mocked(invokeIpc).mockResolvedValue([mapbox, { ...mapbox, name: 'custom-a', custom: true }]);
    const { result } = renderHook(() => useBuiltinTileProviders());
    await waitFor(() => expect(result.current).toEqual([mapbox]));
  });

  it('takes an answer that landed before its effect ran', async () => {
    vi.mocked(invokeIpc).mockResolvedValue([mapbox]);
    await loadBuiltinTileProviders();
    const { result } = renderHook(() => useBuiltinTileProviders());
    expect(result.current).toEqual([mapbox]);
  });

  it('assumes the default provider when the backend cannot be asked, and asks again next time', async () => {
    vi.mocked(invokeIpc).mockRejectedValueOnce(new Error('ipc down'));
    const first = renderHook(() => useBuiltinTileProviders());
    await waitFor(() => expect(first.result.current?.map((p) => p.name)).toEqual(['mapbox']));
    expect(first.result.current?.[0]?.available).toBe(true);

    vi.mocked(invokeIpc).mockResolvedValue([mapbox]);
    const second = renderHook(() => useBuiltinTileProviders());
    await waitFor(() => expect(second.result.current).toEqual([mapbox]));
    expect(invokeIpc).toHaveBeenCalledTimes(2);
  });
});
