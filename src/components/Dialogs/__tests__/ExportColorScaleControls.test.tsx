import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n';
import { ExportColorScaleControls } from '../ExportColorScaleControls';
import { useProjectStore } from '../../../store/projectStore';
import { useColorScaleStore } from '../../../store/colorScaleStore';
import { defaultConfig } from '../../../types/config';
import type { Config, ValueHistogram } from '../../../types/ipc.generated';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

const depth: ValueHistogram = { min: 0, max: 40, counts: [3, 1, 4, 1, 5] };
const distance: ValueHistogram = { min: 0, max: 900, counts: [2, 7, 1, 8, 2] };

const maxField = () => Number((screen.getByTestId('export-color-scale-levels-max-input') as HTMLInputElement).value);

function histogramCalls(): number {
  return invokeIpcMock.mock.calls.filter((c) => c[0] === 'export_value_histogram').length;
}

describe('ExportColorScaleControls', () => {
  beforeEach(() => {
    invokeIpcMock.mockReset();
    useProjectStore.setState({
      project: { name: 'Synthetic', lines: [] } as never,
      config: structuredClone(defaultConfig) as Config,
    });
    useColorScaleStore.getState().resetSession();
  });

  it("never shows one kind's histogram under the other while the new one loads", async () => {
    let resolveDistance: (h: ValueHistogram) => void = () => {};
    invokeIpcMock.mockImplementation((_cmd: string, args: { kind: string }) =>
      args.kind === 'depth'
        ? Promise.resolve(depth)
        : new Promise<ValueHistogram>((r) => {
            resolveDistance = r;
          }),
    );
    const { rerender } = render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(maxField()).toBe(40);

    rerender(<ExportColorScaleControls kind="distance" />);
    // The depth reply must not stand in for distance (0..40 m over a 0..900 m field).
    expect(screen.queryByTestId('export-color-scale-depth')).toBeNull();
    expect(screen.queryByTestId('export-color-scale-levels-max-input')).toBeNull();
    expect(screen.getByTestId('export-color-scale-loading')).toBeInTheDocument();

    await act(async () => {
      resolveDistance(distance);
    });
    expect(screen.getByTestId('export-color-scale-distance')).toBeInTheDocument();
    expect(maxField()).toBe(900);
  });

  it('refetches depth histogram when any closure-adjustment sigma changes', async () => {
    invokeIpcMock.mockResolvedValue(depth);
    render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(histogramCalls()).toBe(1);

    for (const [field, value, expectedCalls] of [
      ['base_sigma_length_m', 2.0, 2],
      ['base_sigma_azimuth_deg', 0.1, 3],
      ['base_sigma_depth_m', 0.5, 4],
    ] as const) {
      const config = useProjectStore.getState().config!;
      act(() => {
        useProjectStore.setState({
          config: {
            ...config,
            closure_adjustment: { ...config.closure_adjustment, [field]: value },
          },
        });
      });
      await waitFor(() => expect(histogramCalls()).toBe(expectedCalls));
    }
  });

  it('refetches distance histogram when gas.include_reference_legs changes', async () => {
    invokeIpcMock.mockResolvedValue(distance);
    render(<ExportColorScaleControls kind="distance" />);
    await screen.findByTestId('export-color-scale-distance');
    expect(histogramCalls()).toBe(1);

    const config = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...config,
          gas: { ...config.gas, include_reference_legs: !config.gas.include_reference_legs },
        },
      });
    });
    await waitFor(() => expect(histogramCalls()).toBe(2));
  });

  it('does NOT refetch on unrelated config reloads or settings irrelevant to the active kind', async () => {
    invokeIpcMock.mockResolvedValue(depth);
    const { rerender } = render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(histogramCalls()).toBe(1);

    // Full config clone (as `loadConfig()` produces on unrelated settings saves)
    // plus toggling `include_reference_legs` (which only affects distance).
    const clonedForDepth = structuredClone(useProjectStore.getState().config!) as Config;
    clonedForDepth.logging.level = clonedForDepth.logging.level === 'debug' ? 'info' : 'debug';
    clonedForDepth.gas.include_reference_legs = !clonedForDepth.gas.include_reference_legs;
    act(() => {
      useProjectStore.setState({ config: clonedForDepth });
    });
    await Promise.resolve();
    expect(histogramCalls()).toBe(1);

    // Switch to distance (fetches once for the new kind), then mutate only
    // `closure_adjustment` and unrelated fields: distance uses raw layout.
    invokeIpcMock.mockResolvedValue(distance);
    rerender(<ExportColorScaleControls kind="distance" />);
    await screen.findByTestId('export-color-scale-distance');
    expect(histogramCalls()).toBe(2);

    const clonedForDistance = structuredClone(useProjectStore.getState().config!) as Config;
    clonedForDistance.closure_adjustment.base_sigma_length_m = 5.0;
    clonedForDistance.gas.swim_speed_m_per_min = 12;
    act(() => {
      useProjectStore.setState({ config: clonedForDistance });
    });
    await Promise.resolve();
    expect(histogramCalls()).toBe(2);
  });

  it('discards out-of-order histogram replies when settings change rapidly', async () => {
    const resolvers: Array<(h: ValueHistogram) => void> = [];
    invokeIpcMock.mockImplementation(
      () =>
        new Promise<ValueHistogram>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    render(<ExportColorScaleControls kind="depth" />);
    expect(resolvers).toHaveLength(1);

    const config = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...config,
          closure_adjustment: { ...config.closure_adjustment, base_sigma_length_m: 2.0 },
        },
      });
    });
    expect(resolvers).toHaveLength(2);

    // Second reply resolves first, then stale first reply arrives later.
    await act(async () => {
      resolvers[1]!({ min: 0, max: 75, counts: [1, 2, 3, 4, 5] });
      await Promise.resolve();
    });
    expect(maxField()).toBe(75);

    await act(async () => {
      resolvers[0]!({ min: 0, max: 40, counts: [3, 1, 4, 1, 5] });
      await Promise.resolve();
    });
    expect(maxField()).toBe(75);
  });
});
