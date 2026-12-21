import { act, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import ExportPreview from '../ExportPreview';
import { useProjectStore } from '../../../store/projectStore';
import { useColorScaleStore } from '../../../store/colorScaleStore';
import { DEFAULT_IMAGE_OPTIONS } from '../../../store/exportStore';
import { defaultConfig } from '../../../types/config';
import type { Config } from '../../../types/ipc.generated';

const invokeIpcMock = vi.hoisted(() => vi.fn());

vi.mock('../../../utils/ipc', () => ({
  invokeIpc: invokeIpcMock,
}));

function previewCalls() {
  return invokeIpcMock.mock.calls.filter((c) => c[0] === 'preview_svg_export');
}

describe('ExportPreview config reactivity (#839 I5)', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    invokeIpcMock.mockReset();
    invokeIpcMock.mockResolvedValue('<svg data-rev="init"></svg>');
    useProjectStore.setState({
      project: { name: 'Synthetic', lines: [], sections: [] } as never,
      config: structuredClone(defaultConfig) as Config,
    });
    useColorScaleStore.getState().resetSession();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const settlePreview = async () => {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300);
    });
  };

  it('refreshes on each closure-adjustment sigma change without replacing project or map_palette', async () => {
    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'depth' }} />);
    await settlePreview();
    expect(previewCalls()).toHaveLength(1);

    // Mutate only `closure_adjustment` while keeping the exact same `project`
    // and `map_palette` object references (so refresh cannot come from side effects).
    for (const [field, value, expectedCount] of [
      ['base_sigma_length_m', 2.0, 2],
      ['base_sigma_azimuth_deg', 0.1, 3],
      ['base_sigma_depth_m', 0.5, 4],
    ] as const) {
      const current = useProjectStore.getState().config!;
      act(() => {
        useProjectStore.setState({
          config: {
            ...current,
            closure_adjustment: { ...current.closure_adjustment, [field]: value },
          },
        });
      });
      await settlePreview();
      expect(previewCalls()).toHaveLength(expectedCount);
    }
  });

  it('refreshes when gas.include_reference_legs toggles without replacing project or map_palette', async () => {
    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'distance' }} />);
    await settlePreview();
    expect(previewCalls()).toHaveLength(1);

    const current = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...current,
          gas: { ...current.gas, include_reference_legs: !current.gas.include_reference_legs },
        },
      });
    });
    await settlePreview();
    expect(previewCalls()).toHaveLength(2);
  });

  it('refreshes when depth or distance palette id or reversed changes', async () => {
    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'depth' }} />);
    await settlePreview();
    expect(previewCalls()).toHaveLength(1);

    const updatePalette = (patch: Partial<Config['map_palette']>) => {
      const current = useProjectStore.getState().config!;
      act(() => {
        useProjectStore.setState({
          config: { ...current, map_palette: { ...current.map_palette, ...patch } },
        });
      });
    };

    updatePalette({ depth: { id: 'mpl.viridis', reversed: false } });
    await settlePreview();
    expect(previewCalls()).toHaveLength(2);

    updatePalette({ depth: { id: 'mpl.viridis', reversed: true } });
    await settlePreview();
    expect(previewCalls()).toHaveLength(3);

    updatePalette({ distance: { id: 'mpl.plasma', reversed: false } });
    await settlePreview();
    expect(previewCalls()).toHaveLength(4);
  });

  it('does NOT redraw on unrelated config reloads or non-export map_palette changes', async () => {
    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'depth' }} />);
    await settlePreview();
    expect(previewCalls()).toHaveLength(1);

    // Full deep-cloned config replacement (as `loadConfig()` does after saving
    // an unrelated setting like logging or shortcuts) with identical export inputs.
    const reloaded = structuredClone(useProjectStore.getState().config!) as Config;
    reloaded.logging.level = reloaded.logging.level === 'debug' ? 'info' : 'debug';
    reloaded.gas.swim_speed_m_per_min = 12;
    reloaded.map_palette.pinned = ['mpl.viridis'];
    reloaded.map_palette.issues = { id: 'mpl.inferno', reversed: true };
    act(() => {
      useProjectStore.setState({ config: reloaded });
    });
    await settlePreview();

    expect(previewCalls()).toHaveLength(1);
    expect(screen.queryByTestId('export-preview-loading')).toBeNull();
  });

  it('does NOT redraw when palettePreview is re-emitted with the same kind/id/reversed', async () => {
    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'distance' }} />);
    await settlePreview();
    expect(previewCalls()).toHaveLength(1);

    act(() => {
      useColorScaleStore.getState().setPalettePreview({
        kind: 'distance',
        choice: { id: 'mpl.viridis', reversed: false },
      });
    });
    await settlePreview();
    expect(previewCalls()).toHaveLength(2);

    // Re-emitting the identical preview (e.g. list shifts under cursor during pin)
    // must not flash the loading overlay or re-invoke preview_svg_export.
    act(() => {
      useColorScaleStore.getState().setPalettePreview({
        kind: 'distance',
        choice: { id: 'mpl.viridis', reversed: false },
      });
    });
    await settlePreview();
    expect(previewCalls()).toHaveLength(2);
    expect(screen.queryByTestId('export-preview-loading')).toBeNull();
  });

  it('discards out-of-order responses during rapid config changes and renders the latest reply', async () => {
    const resolvers: Array<(svg: string) => void> = [];
    invokeIpcMock.mockImplementation(
      () =>
        new Promise<string>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    render(<ExportPreview options={{ ...DEFAULT_IMAGE_OPTIONS, format: 'png', color_mode: 'depth' }} />);
    await settlePreview();
    expect(resolvers).toHaveLength(1);

    // First rapid change: fires request 2 while request 1 is still in flight.
    const cfg1 = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...cfg1,
          closure_adjustment: { ...cfg1.closure_adjustment, base_sigma_length_m: 1.5 },
        },
      });
    });
    await settlePreview();
    expect(resolvers).toHaveLength(2);

    // Second rapid change before either reply resolves: fires request 3.
    const cfg2 = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...cfg2,
          closure_adjustment: { ...cfg2.closure_adjustment, base_sigma_length_m: 3.0 },
        },
      });
    });
    await settlePreview();
    expect(resolvers).toHaveLength(3);

    // Latest reply resolves first, then stale replies arrive out of order.
    await act(async () => {
      resolvers[2]!('<svg data-rev="final"></svg>');
      await Promise.resolve();
    });
    expect(screen.getByTestId('export-preview').innerHTML).toContain('data-rev="final"');
    expect(screen.queryByTestId('export-preview-loading')).toBeNull();

    await act(async () => {
      resolvers[0]!('<svg data-rev="stale-1"></svg>');
      resolvers[1]!('<svg data-rev="stale-2"></svg>');
      await Promise.resolve();
    });
    expect(screen.getByTestId('export-preview').innerHTML).toContain('data-rev="final"');
    expect(screen.getByTestId('export-preview').innerHTML).not.toContain('stale-');
  });
});
