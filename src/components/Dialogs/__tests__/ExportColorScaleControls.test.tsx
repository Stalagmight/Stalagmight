import { act, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n';
import { ExportColorScaleControls } from '../ExportColorScaleControls';
import { useProjectStore } from '../../../store/projectStore';
import { useColorScaleStore } from '../../../store/colorScaleStore';
import { useUIStore } from '../../../store/uiStore';
import { defaultConfig } from '../../../types/config';
import type { Config, ValueHistogram } from '../../../types/ipc.generated';

const invokeIpcMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeIpcMock }));

const depth: ValueHistogram = { min: 0, max: 40, counts: [3, 1, 4, 1, 5] };
const shallowDepth: ValueHistogram = { min: 5, max: 15, counts: [1, 0, 1, 0, 1] };
const emptyHistogram: ValueHistogram = { min: 0, max: 50, counts: [0, 0, 0, 0, 0] };
const distance: ValueHistogram = { min: 0, max: 900, counts: [2, 7, 1, 8, 2] };

const minField = () => Number((screen.getByTestId('export-color-scale-levels-min-input') as HTMLInputElement).value);
const maxField = () => Number((screen.getByTestId('export-color-scale-levels-max-input') as HTMLInputElement).value);

function histogramCalls() {
  return invokeIpcMock.mock.calls.filter((c) => c[0] === 'export_value_histogram');
}

describe('ExportColorScaleControls', () => {
  beforeEach(() => {
    invokeIpcMock.mockReset();
    useProjectStore.setState({
      project: { name: 'Synthetic', lines: [] } as never,
      config: structuredClone(defaultConfig) as Config,
    });
    useUIStore.setState({ hiddenSections: [] });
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
    expect(histogramCalls()).toHaveLength(1);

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
      await waitFor(() => expect(histogramCalls()).toHaveLength(expectedCalls));
    }
  });

  it('refetches distance histogram when gas.include_reference_legs changes', async () => {
    invokeIpcMock.mockResolvedValue(distance);
    render(<ExportColorScaleControls kind="distance" />);
    await screen.findByTestId('export-color-scale-distance');
    expect(histogramCalls()).toHaveLength(1);

    const config = useProjectStore.getState().config!;
    act(() => {
      useProjectStore.setState({
        config: {
          ...config,
          gas: { ...config.gas, include_reference_legs: !config.gas.include_reference_legs },
        },
      });
    });
    await waitFor(() => expect(histogramCalls()).toHaveLength(2));
  });

  it('passes hidden section lines for depth, refreshes on hide/reveal, and shows a distinct all-hidden notice', async () => {
    useProjectStore.setState({
      project: {
        name: 'TwoSections',
        lines: [
          { id: 10, cave_section_id: 1 },
          { id: 20, cave_section_id: 2 },
        ],
      } as never,
    });
    invokeIpcMock.mockImplementation((_cmd: string, args: { hiddenLineIds?: number[] }) => {
      const hidden = args.hiddenLineIds ?? [];
      if (hidden.length === 2) return Promise.resolve(emptyHistogram);
      if (hidden.includes(20)) return Promise.resolve(shallowDepth);
      return Promise.resolve({ min: 5, max: 55, counts: [1, 1, 0, 0, 1] });
    });

    render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(minField()).toBe(5);
    expect(maxField()).toBe(55);
    expect(histogramCalls()[0]![1]).toEqual({ kind: 'depth', bins: 64 });

    // Hide the deep section -> passes hiddenLineIds: [20] and updates auto range to 5..15.
    act(() => {
      useUIStore.setState({ hiddenSections: [2] });
    });
    await waitFor(() => expect(maxField()).toBe(15));
    expect(minField()).toBe(5);
    expect(histogramCalls()[1]![1]).toEqual({ kind: 'depth', bins: 64, hiddenLineIds: [20] });

    // Hide all sections -> distinct all-hidden copy (not "This survey has no depths to color.").
    act(() => {
      useUIStore.setState({ hiddenSections: [1, 2] });
    });
    const empty = await screen.findByTestId('export-color-scale-empty-depth');
    expect(empty.textContent).toMatch(/all lines are hidden/i);
    expect(histogramCalls()[2]![1]).toEqual({ kind: 'depth', bins: 64, hiddenLineIds: [10, 20] });

    // Reveal all sections -> restores full 5..55 range cleanly.
    act(() => {
      useUIStore.setState({ hiddenSections: [] });
    });
    await screen.findByTestId('export-color-scale-depth');
    await waitFor(() => expect(maxField()).toBe(55));
    expect(histogramCalls()[3]![1]).toEqual({ kind: 'depth', bins: 64 });
  });

  it('keeps the generic no-depths notice when the survey itself has no lines', async () => {
    invokeIpcMock.mockResolvedValue(emptyHistogram);
    render(<ExportColorScaleControls kind="depth" />);
    const empty = await screen.findByTestId('export-color-scale-empty-depth');
    expect(empty.textContent).toMatch(/no depths to color/i);
    expect(empty.textContent).not.toMatch(/hidden/i);
  });

  it('preserves custom Levels bounds when section visibility changes', async () => {
    useProjectStore.setState({
      project: {
        name: 'CustomBounds',
        lines: [
          { id: 10, cave_section_id: 1 },
          { id: 20, cave_section_id: 2 },
        ],
      } as never,
    });
    useColorScaleStore.getState().setExportScale('depth', { min: 8, max: 30, gamma: 1.5 });
    invokeIpcMock.mockImplementation((_cmd: string, args: { hiddenLineIds?: number[] }) =>
      (args.hiddenLineIds ?? []).includes(20)
        ? Promise.resolve(shallowDepth)
        : Promise.resolve({ min: 5, max: 55, counts: [1, 1, 0, 0, 1] }),
    );

    render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(minField()).toBe(8);
    expect(maxField()).toBe(30);

    act(() => {
      useUIStore.setState({ hiddenSections: [2] });
    });
    await waitFor(() => expect(histogramCalls()).toHaveLength(2));
    // Custom bounds stay intact while the underlying histogram refreshes.
    expect(minField()).toBe(8);
    expect(maxField()).toBe(30);
    expect(useColorScaleStore.getState().exportScale.depth).toEqual({ min: 8, max: 30, gamma: 1.5 });
  });

  it('does not pass hiddenLineIds or refetch for distance when sections are hidden', async () => {
    useProjectStore.setState({
      project: {
        name: 'DistanceFullGraph',
        lines: [
          { id: 10, cave_section_id: 1 },
          { id: 20, cave_section_id: 2 },
        ],
      } as never,
    });
    invokeIpcMock.mockResolvedValue(distance);

    render(<ExportColorScaleControls kind="distance" />);
    await screen.findByTestId('export-color-scale-distance');
    expect(histogramCalls()).toHaveLength(1);
    expect(histogramCalls()[0]![1]).toEqual({ kind: 'distance', bins: 64 });

    act(() => {
      useUIStore.setState({ hiddenSections: [2] });
    });
    // Distance stays on the full graph - no extra refetch needed.
    await new Promise((r) => setTimeout(r, 20));
    expect(histogramCalls()).toHaveLength(1);
  });

  it('does NOT refetch on unrelated config reloads or settings irrelevant to the active kind', async () => {
    invokeIpcMock.mockResolvedValue(depth);
    const { rerender } = render(<ExportColorScaleControls kind="depth" />);
    await screen.findByTestId('export-color-scale-depth');
    expect(histogramCalls()).toHaveLength(1);

    // Full config clone (as `loadConfig()` produces on unrelated settings saves)
    // plus toggling `include_reference_legs` (which only affects distance).
    const clonedForDepth = structuredClone(useProjectStore.getState().config!) as Config;
    clonedForDepth.logging.level = clonedForDepth.logging.level === 'debug' ? 'info' : 'debug';
    clonedForDepth.gas.include_reference_legs = !clonedForDepth.gas.include_reference_legs;
    act(() => {
      useProjectStore.setState({ config: clonedForDepth });
    });
    await Promise.resolve();
    expect(histogramCalls()).toHaveLength(1);

    // Switch to distance (fetches once for the new kind), then mutate only
    // `closure_adjustment` and unrelated fields: distance uses raw layout.
    invokeIpcMock.mockResolvedValue(distance);
    rerender(<ExportColorScaleControls kind="distance" />);
    await screen.findByTestId('export-color-scale-distance');
    expect(histogramCalls()).toHaveLength(2);

    const clonedForDistance = structuredClone(useProjectStore.getState().config!) as Config;
    clonedForDistance.closure_adjustment.base_sigma_length_m = 5.0;
    clonedForDistance.gas.swim_speed_m_per_min = 12;
    act(() => {
      useProjectStore.setState({ config: clonedForDistance });
    });
    await Promise.resolve();
    expect(histogramCalls()).toHaveLength(2);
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
