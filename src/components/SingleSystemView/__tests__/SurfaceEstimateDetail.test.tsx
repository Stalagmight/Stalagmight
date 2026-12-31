import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n';
import type { Station } from '../../../types/project';
import type { SurfaceEstimate } from '../../../types/ipc/SurfaceEstimate';
import { useSurfaceEstimateStore } from '../../../store/surfaceEstimateStore';
import { SurfaceEstimateDetail } from '../SurfaceEstimateDetail';

const invokeIpc = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', async (original) => ({
  ...(await original<typeof import('../../../utils/ipc')>()),
  invokeIpc,
}));

const estimated: SurfaceEstimate = {
  kind: 'estimated',
  latitude: 20.1234567,
  longitude: -87.7654321,
  radius_m: 24.8,
  nearest_gps_m: 500.2,
  survey_disagrees: false,
};

const station = (index: number) =>
  ({ station_ref: { line_id: 1, station_index: index } }) as unknown as Station;

const show = (index = 0) => <SurfaceEstimateDetail station={station(index)} gpsPrecision={5} />;

describe('SurfaceEstimateDetail', () => {
  beforeEach(() => {
    invokeIpc.mockReset();
    useSurfaceEstimateStore.getState().clear();
  });
  afterEach(() => vi.unstubAllGlobals());

  it('shows the rounded-up radius and copies full-precision coordinates', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
    invokeIpc.mockResolvedValue(estimated);
    render(show());
    expect(await screen.findByTestId('surface-estimate-radius')).toHaveTextContent('Likely within about 25 m');
    expect(screen.getByTestId('surface-estimate-nearest')).toHaveTextContent('500 m');
    expect(screen.getByTestId('surface-estimate-warning')).not.toHaveTextContent('disagrees');
    fireEvent.click(screen.getByTestId('surface-estimate-copy'));
    await waitFor(() => expect(screen.getByTestId('surface-estimate-copy')).toHaveTextContent('Copied'));
    expect(writeText).toHaveBeenCalledWith('20.123457, -87.765432');
  });

  it('says why the radius is wider when the survey disagrees', async () => {
    invokeIpc.mockResolvedValue({ ...estimated, survey_disagrees: true });
    render(show());
    expect(await screen.findByTestId('surface-estimate-warning')).toHaveTextContent('disagrees');
  });

  it.each([
    ['no_gps', 'not connected to a zero datum'],
    ['not_solved', 'could not be adjusted'],
  ])('%s shows a reason and no coordinates', async (kind, text) => {
    invokeIpc.mockResolvedValue({ kind });
    render(show());
    expect(await screen.findByTestId('surface-estimate-none')).toHaveTextContent(text);
    expect(screen.queryByTestId('surface-estimate')).toBeNull();
  });

  it('drops the answer for a station that is no longer selected, and clears on the way out', async () => {
    let answerFirst: (e: SurfaceEstimate) => void = () => {};
    invokeIpc
      .mockReturnValueOnce(new Promise((resolve) => (answerFirst = resolve)))
      .mockResolvedValueOnce({ kind: 'no_gps' });
    const { rerender, unmount } = render(show(0));
    rerender(show(1));
    expect(await screen.findByTestId('surface-estimate-none')).toBeInTheDocument();
    await act(async () => answerFirst(estimated));
    expect(screen.queryByTestId('surface-estimate')).toBeNull();
    unmount();
    expect(useSurfaceEstimateStore.getState().estimate).toBeNull();
  });
});
