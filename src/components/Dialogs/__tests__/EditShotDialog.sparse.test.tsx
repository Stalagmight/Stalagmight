import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, fireEvent, screen, waitFor } from '@testing-library/react';
import EditShotDialog from '../EditShotDialog';
import { useUIStore } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import type { Project } from '../../../types/project';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn().mockResolvedValue({}),
}));

describe('EditShotDialog sparse updates (#671)', () => {
  const updateShotMock = vi.fn().mockResolvedValue({ success: true });

  beforeEach(() => {
    updateShotMock.mockClear();
    const lines = [
      {
        id: 1,
        name: 'Main',
        color: '#4ea8de',
        direction: 'in' as const,
        quality: 0,
        next_shot_id: 11,
        reverse_parity: false,
        gauge_shot_uuid: null,
        gauge_neighbour_uuid: null,
        shots: [
          {
            id: 10,
            azimuth_in: 123.00390625,
            azimuth_out: 303.00390625,
            length: 12.5,
            depth_in: 10,
            depth_out: 12,
            pitch_in: null,
            pitch_out: null,
            left: 2,
            right: 2,
            up: 2,
            down: 2,
            kind: 'Normal' as const,
            marker_index: null,
            temperature: null,
            comment: 'old',
          },
        ],
      },
    ];
    useProjectStore.setState({
      project: {
        name: 'Test',
        lines,
        stations: [],
      } as unknown as Project,
      surveyData: surveyDataFromLegacy(lines, []),
      updateShot: updateShotMock,
    });
    useUIStore.setState({
      activeDialog: 'edit-shot',
      dialogData: { lineId: 1, shotId: 10 },
    });
  });

  it('sends only the changed comment field so untouched f64 measurements are never rewritten', async () => {
    render(<EditShotDialog />);
    const commentInput = screen.getByDisplayValue('old');
    fireEvent.change(commentInput, { target: { value: 'updated note' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(updateShotMock).toHaveBeenCalledOnce());
    expect(updateShotMock).toHaveBeenCalledWith(1, 10, { comment: 'updated note' });
  });

  it('allows comment-only edits on a saved zero-length shot without rejecting unchanged length', async () => {
    const lines = [
      {
        id: 1,
        name: 'Main',
        color: '#4ea8de',
        direction: 'in' as const,
        quality: 0,
        next_shot_id: 11,
        reverse_parity: false,
        gauge_shot_uuid: null,
        gauge_neighbour_uuid: null,
        shots: [
          {
            id: 10,
            azimuth_in: 45,
            azimuth_out: 225,
            length: 0,
            depth_in: 10,
            depth_out: 10,
            pitch_in: null,
            pitch_out: null,
            left: null,
            right: null,
            up: null,
            down: null,
            kind: 'Normal' as const,
            marker_index: null,
            temperature: null,
            comment: 'tie',
          },
        ],
      },
    ];
    useProjectStore.setState({
      project: { name: 'Test', lines, stations: [] } as unknown as Project,
      surveyData: surveyDataFromLegacy(lines, []),
      updateShot: updateShotMock,
    });

    render(<EditShotDialog />);
    const commentInput = screen.getByDisplayValue('tie');
    fireEvent.change(commentInput, { target: { value: 'tie note' } });
    fireEvent.click(screen.getByRole('button', { name: /save/i }));

    await waitFor(() => expect(updateShotMock).toHaveBeenCalledOnce());
    expect(updateShotMock).toHaveBeenCalledWith(1, 10, { comment: 'tie note' });
  });
});
