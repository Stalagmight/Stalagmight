/**
 * A `.plnx` the backend refuses to open: the bar says so, does not claim there
 * are no plans, and keeps the reason on screen while the user tries things.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';

const api = vi.hoisted(() => ({
  listDivePlans: vi.fn(),
  loadDivePlan: vi.fn(),
  saveDivePlan: vi.fn(),
  deleteDivePlan: vi.fn(),
  planAnchorsOf: vi.fn(() => null),
  planAnchorsForRefs: vi.fn(async () => []),
  planRefsForAnchors: vi.fn(async () => []),
}));
vi.mock('../../../utils/divePlanApi', () => api);

import { DivePlanBar } from '../DivePlanBar';
import { useGasPlanStore } from '../../../store/gasPlanStore';
import { useProjectStore } from '../../../store/projectStore';

const REFUSAL = 'The dive plans file "cave.plnx" was not opened: it contains a trigger named "t".';

describe('DivePlanBar with a refused plan file', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useGasPlanStore.getState().reset();
    useProjectStore.setState({
      project: { name: 'Cave', created_at: '2026-07-28T00:00:00Z', file_path: '/mock/cave.stalx' } as never,
      databaseOpen: true,
    });
  });

  it('shows the reason and never says there are no plans', async () => {
    api.listDivePlans.mockRejectedValue(REFUSAL);
    render(<DivePlanBar />);

    expect(await screen.findByRole('alert')).toHaveTextContent(REFUSAL);
    expect(screen.getByTestId('dive-plan-select')).toHaveTextContent('Saved plans could not be read');
    expect(screen.queryByText('No saved plans yet')).not.toBeInTheDocument();
  });

  it('keeps the reason while saving, and clears it once the file has been moved away', async () => {
    api.listDivePlans.mockRejectedValueOnce(REFUSAL).mockResolvedValue([
      { id: 1, name: 'Sump', created_at: 'a', updated_at: 'b' },
    ]);
    api.saveDivePlan.mockResolvedValue({ id: 1, name: 'Sump', created_at: 'a', updated_at: 'b' });
    render(<DivePlanBar />);
    await screen.findByRole('alert');

    fireEvent.click(screen.getByTestId('dive-plan-save-as'));
    expect(screen.getByRole('alert')).toHaveTextContent(REFUSAL);

    fireEvent.change(screen.getByTestId('dive-plan-name-input'), { target: { value: 'Sump' } });
    fireEvent.click(screen.getByTestId('dive-plan-save-as-confirm'));
    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.getByTestId('dive-plan-select')).toHaveTextContent('Sump');
  });

  const openProject = (name: string) =>
    act(() => {
      useProjectStore.setState({
        project: { name, created_at: `2026-${name}`, file_path: `/mock/${name}.stalx` } as never,
      });
    });

  const deferred = <T,>() => {
    let resolve!: (value: T) => void;
    let reject!: (reason: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };

  it('drops the error and the half-typed name of a failed save when the project moves', async () => {
    api.listDivePlans.mockResolvedValue([]);
    api.saveDivePlan.mockRejectedValue('Could not save the dive plan: disk full');
    render(<DivePlanBar />);
    fireEvent.click(screen.getByTestId('dive-plan-save-as'));
    fireEvent.change(screen.getByTestId('dive-plan-name-input'), { target: { value: 'Sump' } });
    fireEvent.click(screen.getByTestId('dive-plan-save-as-confirm'));
    expect(await screen.findByRole('alert')).toHaveTextContent('disk full');

    // A Save As: the same project at another path.
    act(() => {
      useProjectStore.setState({
        project: { name: 'Cave', created_at: '2026-07-28T00:00:00Z', file_path: '/mock/copy.stalx' } as never,
      });
    });

    await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
    expect(screen.queryByTestId('dive-plan-save-as-row')).not.toBeInTheDocument();
  });

  it('ignores a save that fails after its project was left', async () => {
    const save = deferred<never>();
    api.listDivePlans.mockResolvedValue([]);
    api.saveDivePlan.mockReturnValue(save.promise);
    render(<DivePlanBar />);
    fireEvent.click(screen.getByTestId('dive-plan-save-as'));
    fireEvent.change(screen.getByTestId('dive-plan-name-input'), { target: { value: 'Sump' } });
    fireEvent.click(screen.getByTestId('dive-plan-save-as-confirm'));
    openProject('b');
    await act(async () => save.reject('disk full'));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each(['resolves', 'rejects'] as const)(
    'shows the open project even when the list of the one before %s last',
    async (how) => {
      const first = deferred<unknown[]>();
      const second = deferred<unknown[]>();
      api.listDivePlans.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
      render(<DivePlanBar />);
      openProject('b');
      await act(async () =>
        second.resolve([{ id: 7, name: 'Plan of B', created_at: 'a', updated_at: 'b' }]),
      );
      await act(async () => {
        if (how === 'resolves') first.resolve([]);
        else first.reject(REFUSAL);
      });

      expect(screen.queryByRole('alert')).not.toBeInTheDocument();
      // The label of a list that holds plans.
      expect(screen.getByTestId('dive-plan-select')).toHaveTextContent('Load a saved plan...');
    },
  );
});
