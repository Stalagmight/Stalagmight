/**
 * The Data workspace with no lines (#920): typing a survey in and reading a
 * survey file are two different buttons, and a read-only project offers
 * neither.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import '../../../i18n';

const pickAndRoute = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../../utils/openOrImport', () => ({ pickAndRoute }));

import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';
import { useUIStore } from '../../../store/uiStore';
import { DataEmptyProject } from '../DataEmptyProject';

const openDialog = vi.fn();

beforeEach(() => {
  openDialog.mockClear();
  pickAndRoute.mockClear();
  useProjectStore.setState({ project: null });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
  useUIStore.setState({ appMode: 'data', geometryMode: 'measured', openDialog });
});

describe('DataEmptyProject', () => {
  it('Add line opens the form', () => {
    render(<DataEmptyProject />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('No lines yet');
    fireEvent.click(screen.getByTestId('data-empty-add-line'));
    expect(openDialog).toHaveBeenCalledWith('import');
    expect(pickAndRoute).not.toHaveBeenCalled();
  });

  it('Import file... opens the picker with every survey format, through the import door', () => {
    render(<DataEmptyProject />);
    fireEvent.click(screen.getByTestId('data-empty-import-file'));
    expect(openDialog).not.toHaveBeenCalled();
    const [filters, , opts] = pickAndRoute.mock.calls[0] as unknown as [{ extensions: string[] }[], string, unknown];
    const extensions = filters.flatMap((f) => f.extensions);
    for (const ext of ['dmp', 'tml', 'dat', 'srv', 'gpx']) expect(extensions).toContain(ext);
    expect(opts).toEqual({ importDoor: true });
  });

  it('offers neither while the data is read-only', () => {
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    render(<DataEmptyProject />);
    expect(screen.getByTestId('data-empty-message')).toHaveTextContent('This project has no lines.');
    expect(screen.queryByRole('button')).toBeNull();
  });
});
