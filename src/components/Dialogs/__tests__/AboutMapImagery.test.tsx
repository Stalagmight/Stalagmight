/**
 * Component tests for the About dialog's imagery credit.
 *
 * About names the provider in use and repeats its credit, so where the imagery
 * comes from is discoverable off the map. It is also the other half of an
 * ArcGIS service's split credit: "Powered by Esri" may live "in a window that
 * is accessible from a menu or button" rather than on the map, and About is
 * that window - so for a user's Esri World Imagery provider this block is what
 * makes leaving the notice off the map legitimate.
 * https://developers.arcgis.com/documentation/esri-and-data-attribution/interactive-maps/
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const invokeIpc = vi.fn();
vi.mock('../../../utils/ipc', () => ({
  invokeIpc: (...args: unknown[]) => invokeIpc(...args),
}));
const openUrl = vi.fn((_url: string) => Promise.resolve());
vi.mock('@tauri-apps/plugin-opener', () => ({
  openUrl: (url: string) => openUrl(url),
}));

import '../../../i18n';
import { AboutMapImagery } from '../AboutMapImagery';
import { resetTileAttributionCache } from '../../../hooks/useTileAttribution';
import { resetBuiltinTileProviders } from '../../../hooks/useSatelliteImagery';
import { useProjectStore } from '../../../store/projectStore';
import { defaultConfig } from '../../../types/config';
import { PROVIDER_TEMPLATES } from '../../../utils/mapProviders';

const SOURCES = 'Source: Esri, Vantor, Earthstar Geographics, and the GIS User Community';
const ESRI = 'custom-e5e5e5e5';
const ESRI_FIELDS = PROVIDER_TEMPLATES.find((t) => t.id === 'esri-world-imagery')?.fields;
if (!ESRI_FIELDS) throw new Error('the Esri World Imagery template is gone');

const MAPBOX_LINKS = [
  { label: '© Mapbox', url: 'https://www.mapbox.com/about/maps' },
  { label: '© OpenStreetMap', url: 'https://www.openstreetmap.org/copyright' },
];

function selectProvider(provider: string) {
  useProjectStore.setState({
    config: {
      ...defaultConfig,
      map: {
        ...defaultConfig.map,
        satellite_provider: provider,
        custom_providers: [{ ...ESRI_FIELDS!, id: ESRI, name: 'Our Esri imagery' }],
      },
    },
  });
}

beforeEach(() => {
  resetTileAttributionCache();
  resetBuiltinTileProviders();
  openUrl.mockClear();
  invokeIpc.mockReset();
  invokeIpc.mockImplementation((cmd: string, args?: { provider?: string }) => {
    if (cmd === 'get_tile_providers') {
      return Promise.resolve([
        {
          name: 'mapbox',
          display_label: 'Mapbox Satellite',
          attribution: '© Mapbox © OpenStreetMap',
          attribution_links: MAPBOX_LINKS,
          attribution_logo: 'mapbox',
          attribution_notice: null,
          attribution_url: null,
          tile_size: 512,
          min_zoom: 0,
          max_zoom: 22,
          content_type_hint: 'image/jpeg',
          custom: false,
          available: true,
          problem: null,
        },
      ]);
    }
    if (args?.provider === ESRI) {
      return Promise.resolve({
        provider: ESRI,
        text: SOURCES,
        notice: 'Powered by Esri',
        notice_url: 'https://www.esri.com',
        links: [],
        logo: null,
        live: false,
      });
    }
    return Promise.resolve({
      provider: args?.provider ?? 'mapbox',
      text: MAPBOX_LINKS.map((l) => l.label).join(' '),
      notice: null,
      notice_url: null,
      links: MAPBOX_LINKS,
      logo: 'mapbox',
      live: false,
    });
  });
  selectProvider('mapbox');
});

describe('AboutMapImagery', () => {
  it('names the provider in use and links its credit', async () => {
    render(<AboutMapImagery />);
    expect(await screen.findByTestId('about-imagery-provider')).toHaveTextContent('Mapbox Satellite');
    const links = await screen.findAllByTestId(/^about-imagery-source-link-/);
    expect(links.map((a) => a.getAttribute('href'))).toEqual(MAPBOX_LINKS.map((l) => l.url));
  });

  it('opens a credit link in the browser rather than navigating the app', async () => {
    render(<AboutMapImagery />);
    const [first] = await screen.findAllByTestId(/^about-imagery-source-link-/);
    fireEvent.click(first as HTMLElement);
    expect(openUrl).toHaveBeenCalledWith('https://www.mapbox.com/about/maps');
  });

  it("credits a user's Esri provider with its notice, linked", async () => {
    selectProvider(ESRI);
    render(<AboutMapImagery />);
    expect(await screen.findByTestId('about-imagery-provider')).toHaveTextContent('Our Esri imagery');
    const link = await screen.findByTestId('about-imagery-notice-link');
    expect(link).toHaveTextContent('Powered by Esri');
    expect(link).toHaveAttribute('href', 'https://www.esri.com');
    fireEvent.click(link);
    expect(openUrl).toHaveBeenCalledWith('https://www.esri.com');
  });

  it('repeats the source names verbatim so they are discoverable off the map', async () => {
    selectProvider(ESRI);
    render(<AboutMapImagery />);
    // Verbatim: the provider's string is not ours to reword or reframe.
    expect(await screen.findByTestId('about-imagery-sources')).toHaveTextContent(SOURCES);
  });

  it('renders nothing for a provider with nothing to credit', async () => {
    invokeIpc.mockImplementation((cmd: string) =>
      Promise.resolve(
        cmd === 'get_tile_providers'
          ? []
          : { provider: 'nothing', text: '', notice: null, notice_url: null, links: [], logo: null, live: false },
      ),
    );
    render(<AboutMapImagery provider="nothing" />);
    await waitFor(() => expect(invokeIpc).toHaveBeenCalled());
    expect(screen.queryByTestId('about-map-imagery')).not.toBeInTheDocument();
  });
});
