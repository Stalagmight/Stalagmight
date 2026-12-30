/**
 * Which Display-menu groups each workspace mode gets.
 *
 * Data is an editable mode sharing Survey's map, so its map pane gets the whole
 * menu: the Color group (picking a colour there must NOT eject the user to
 * Survey - exitGasPlan is a no-op in Data) and the Geometry group, which is how
 * a Data user on the read-only Closures Computed View gets back to an editable
 * table. Plan keeps neither (the gas gradient owns colour, the mode forces the
 * closure map).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn().mockResolvedValue({}) }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import DisplayMenu from '../DisplayMenu';
import { useUIStore, type AppMode } from '../../../store/uiStore';
import { useProjectStore } from '../../../store/projectStore';

async function openIn(appMode: AppMode, geometryMode: 'measured' | 'closureAdjusted' = 'measured') {
  useUIStore.setState({ appMode, geometryMode });
  render(<DisplayMenu />);
  await userEvent.click(screen.getByTestId('display-menu-button'));
}

beforeEach(() => {
  useUIStore.setState({ syntacticLevel: 'off', showGrid: false, showDepthGradient: false });
  useProjectStore.setState({ project: null });
});

describe('DisplayMenu groups per mode', () => {
  it('Data shows the Color and the Geometry groups', async () => {
    await openIn('data');
    expect(screen.getByTestId('display-color-section')).toBeInTheDocument();
    expect(screen.getByTestId('geometry-mode-measured')).toBeInTheDocument();
    expect(screen.getByTestId('geometry-mode-closureAdjusted')).toBeInTheDocument();
  });

  it('picking a colour in Data stays in Data', async () => {
    await openIn('data');
    await userEvent.click(screen.getByTestId('display-toggle-showDepthGradient'));
    expect(useUIStore.getState().appMode).toBe('data');
    expect(useUIStore.getState().showDepthGradient).toBe(true);
  });

  it('a closure-adjusted Data user can switch back to the Raw Data View from Data', async () => {
    await openIn('data', 'closureAdjusted');
    await userEvent.click(screen.getByTestId('geometry-mode-measured'));
    expect(useUIStore.getState().geometryMode).toBe('measured');
    expect(useUIStore.getState().appMode).toBe('data');
  });

  it('Plan shows neither the Color nor the Geometry group', async () => {
    await openIn('plan', 'closureAdjusted');
    expect(screen.queryByTestId('display-color-section')).toBeNull();
    expect(screen.queryByTestId('geometry-mode-measured')).toBeNull();
  });
});

describe('Escape in the Display menu', () => {
  it('closes the menu and is taken, so nothing behind it answers too', async () => {
    await openIn('data');
    expect(screen.getByTestId('display-menu')).toHaveAttribute('data-dropdown-open');
    // fireEvent returns false for a prevented event.
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(false);
    expect(screen.queryByTestId('display-menu')).toBeNull();
  });

  it('is left to a dialog that opened over it', async () => {
    await openIn('data');
    act(() => useUIStore.setState({ activeDialog: 'settings' }));
    expect(screen.getByTestId('display-menu')).not.toHaveAttribute('data-dropdown-open');
    expect(fireEvent.keyDown(document.body, { key: 'Escape' })).toBe(true);
    act(() => useUIStore.setState({ activeDialog: null }));
  });
});
