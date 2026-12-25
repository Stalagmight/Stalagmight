/**
 * The Add/Edit imagery provider form: zoom boxes that accept a typed number,
 * a Test that waits for the license confirmation like Add does, and a Test
 * answer that arrives after the form closed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('../../../utils/ipc', () => ({
  invokeIpc: vi.fn(),
  getErrorMessage: (e: unknown) => String(e),
}));
vi.mock('@tauri-apps/plugin-opener', () => ({ openUrl: vi.fn(() => Promise.resolve()) }));

import '../../../i18n';
import { invokeIpc } from '../../../utils/ipc';
import { MapProviderEditor } from './MapProviderEditor';
import { blankCustomProvider } from '../../../utils/mapProviders';
import type { CustomTileProviderConfig } from '../../../types/tile';

const origin = { latitude: 24.55, longitude: -81.78, source: 'origin' as const };

function complete(overrides: Partial<CustomTileProviderConfig> = {}): CustomTileProviderConfig {
  return {
    ...blankCustomProvider('custom-test'),
    name: 'Orthophotos',
    url_template: 'https://tiles.example.invalid/{z}/{x}/{y}.jpg',
    min_zoom: 5,
    ...overrides,
  };
}

function renderEditor(props: Partial<Parameters<typeof MapProviderEditor>[0]> = {}) {
  const onSave = vi.fn();
  const view = render(
    <MapProviderEditor
      initial={complete()}
      isNew={false}
      testOrigin={origin}
      onCancel={vi.fn()}
      onSave={onSave}
      {...props}
    />,
  );
  return { onSave, ...view };
}

beforeEach(() => {
  vi.mocked(invokeIpc).mockReset();
  // jsdom does not implement scrollIntoView; the role Select calls it on open.
  Element.prototype.scrollIntoView = vi.fn();
});

describe('MapProviderEditor', () => {
  it('lets a zoom level be typed digit by digit, and clamps it only on leaving the box', async () => {
    const user = userEvent.setup();
    const { onSave } = renderEditor();
    const max = screen.getByTestId('map-provider-max-zoom');
    await user.clear(max);
    await user.type(max, '18');
    expect(max).toHaveValue(18);
    await user.tab();
    const min = screen.getByTestId('map-provider-min-zoom');
    await user.clear(min);
    await user.type(min, '30');
    await user.tab();
    expect(min).toHaveValue(18);
    await user.click(screen.getByTestId('map-provider-save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ min_zoom: 18, max_zoom: 18 }), false);
  });

  it('keeps Test off until the Esri license is confirmed, like Add', async () => {
    const user = userEvent.setup();
    renderEditor({ initial: blankCustomProvider('custom-new'), isNew: true });
    fireEvent.click(screen.getByTestId('map-provider-template'));
    await user.click(await screen.findByRole('option', { name: 'Esri World Imagery' }));
    expect(screen.getByTestId('map-provider-license')).toHaveTextContent('an Esri license');
    expect(screen.getByTestId('map-provider-test')).toBeDisabled();
    expect(screen.getByTestId('map-provider-save')).toBeDisabled();
    await user.click(screen.getByTestId('map-provider-license-confirm'));
    expect(screen.getByTestId('map-provider-test')).toBeEnabled();
    expect(screen.getByTestId('map-provider-save')).toBeEnabled();
  });

  it('does not make a preview for a Test that answers after the form closed', async () => {
    let answer: (value: unknown) => void = () => {};
    vi.mocked(invokeIpc).mockImplementation(() => new Promise((resolve) => { answer = resolve; }));
    const createObjectURL = vi.fn(() => 'blob:preview');
    Object.assign(URL, { createObjectURL, revokeObjectURL: vi.fn() });
    const { unmount } = renderEditor();
    fireEvent.click(screen.getByTestId('map-provider-test'));
    unmount();
    await act(async () => {
      answer({ ok: true, code: 'ok', status: 200, z: 15, x: 1, y: 2, image: [1, 2, 3], content_type: 'image/png' });
    });
    expect(createObjectURL).not.toHaveBeenCalled();
  });

  it('says where it tested in plain words', async () => {
    vi.mocked(invokeIpc).mockResolvedValue({ ok: false, code: 'denied', status: 401, z: 15, x: 1, y: 2, image: null, content_type: null });
    renderEditor();
    fireEvent.click(screen.getByTestId('map-provider-test'));
    expect(await screen.findByTestId('map-provider-test-result')).toHaveTextContent(
      'Tested one tile at zoom 15, over 24.5500, -81.7800 (the satellite GPS origin).',
    );
  });

  it('suggests the key field for a key typed into the URL, and warns about http, without blocking Done', () => {
    const { onSave } = renderEditor({
      initial: complete({ url_template: 'https://tiles.example.invalid/{z}/{x}/{y}.jpg?token=<your_token_here>' }),
    });
    expect(screen.getAllByTestId('map-provider-url-warning').map((w) => w.textContent)).toEqual([
      expect.stringContaining('Move it to the API key field'),
    ]);
    fireEvent.change(screen.getByTestId('map-provider-url'), {
      target: { value: 'http://tiles.example.invalid/{z}/{x}/{y}.jpg?token={api_key}' },
    });
    fireEvent.change(screen.getByTestId('map-provider-key'), { target: { value: '<your_token_here>' } });
    expect(screen.getAllByTestId('map-provider-url-warning').map((w) => w.textContent)).toEqual([
      expect.stringContaining('sent unencrypted'),
    ]);
    fireEvent.change(screen.getByTestId('map-provider-url'), {
      target: { value: 'https://tiles.example.invalid/{z}/{x}/{y}.jpg?token={api_key}' },
    });
    expect(screen.queryByTestId('map-provider-url-warning')).toBeNull();
    fireEvent.click(screen.getByTestId('map-provider-save'));
    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
