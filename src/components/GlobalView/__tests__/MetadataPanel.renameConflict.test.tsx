import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import '../../../i18n';
import MetadataPanel from '../MetadataPanel';
import { useProjectStore } from '../../../store/projectStore';
import { EXTERNALLY_MODIFIED, FILE_MISSING } from '../../../utils/saveErrors';
import type { ProjectMetadata } from '../../../types/project';

const projectFixture: ProjectMetadata = {
  file_path: '/caves/Demo.stalx',
  name: 'Demo Cave',
  location: 'Synthetic Karst',
  modified_at: '2026-12-20T18:00:00Z',
  line_count: 1,
  total_length: 25,
  station_count: 3,
  gps_center: null,
  gps_bounds: null,
  is_remote: false,
};

describe('MetadataPanel rename conflict refresh (#838 D8)', () => {
  const setProjectNameForPath = vi.fn();
  const loadRecentProjects = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    loadRecentProjects.mockResolvedValue(undefined);
    useProjectStore.setState({
      setProjectNameForPath,
      loadRecentProjects,
    } as never);
  });

  it('refreshes recent projects when rename fails with EXTERNALLY_MODIFIED / FILE_MISSING', async () => {
    setProjectNameForPath.mockResolvedValue({
      success: false,
      error: `${EXTERNALLY_MODIFIED}: ${FILE_MISSING}: /caves/Demo.stalx was moved or deleted`,
    });

    render(
      <MetadataPanel
        project={projectFixture}
        onOpenProject={vi.fn()}
        onRemoveFromRecent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId('metadata-name-edit'));
    const input = screen.getByTestId('metadata-name-input');
    fireEvent.change(input, { target: { value: 'New Name' } });
    fireEvent.click(screen.getByTestId('metadata-name-save'));

    await waitFor(() => expect(loadRecentProjects).toHaveBeenCalledOnce());
  });
});
