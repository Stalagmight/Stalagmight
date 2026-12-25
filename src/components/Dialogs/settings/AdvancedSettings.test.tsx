import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { AdvancedSettings } from './AdvancedSettings';
import { defaultConfig } from '../../../types/config';
import { useProjectStore } from '../../../store/projectStore';
import { useSpeleoStore } from '../../../store/speleoStore';

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock('../../../utils/ipc', () => ({ invokeIpc: invokeMock }));
const initialProjectState = useProjectStore.getState();

beforeEach(() => {
  invokeMock.mockReset();
  useProjectStore.setState(initialProjectState, true);
  useSpeleoStore.setState({
    session: { loggedIn: true, userEmail: 'old@example.com', endpoint: 'https://old.example.com' },
    sessionGeneration: 5,
    link: { editState: 'editing', hasUnpushedEdits: true } as never,
  });
});

afterEach(() => {
  useProjectStore.setState(initialProjectState, true);
});

describe('credential identity on settings reload', () => {
  it.each([false, true])('resets the session only when credentials changed: %s', async (changed) => {
    const onChange = vi.fn();
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'reload_config') return [defaultConfig, changed];
      if (command === 'speleodb_session') return { logged_in: true, user_email: 'new@example.com', endpoint: 'https://new.example.com' };
      return null;
    });
    render(<AdvancedSettings config={defaultConfig} onChange={onChange} changedFields={new Set()} onValidationError={vi.fn()} panelIdBase="settings" />);
    await userEvent.click(screen.getByTestId('reload-config-button'));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(defaultConfig));
    const state = useSpeleoStore.getState();
    expect(state.link?.editState).toBe(changed ? 'read-only' : 'editing');
    expect(state.session?.userEmail).toBe(changed ? 'new@example.com' : 'old@example.com');
    expect(state.link?.hasUnpushedEdits).toBe(true);
    expect(state.sessionGeneration > 5).toBe(changed);
  });

  it('refreshes undo availability when reload changes undo_history_limit with an open project', async () => {
    const onChange = vi.fn();
    const reloadedConfig = {
      ...defaultConfig,
      general: { ...defaultConfig.general, undo_history_limit: 0 },
    };
    useProjectStore.setState({
      config: defaultConfig,
      project: { id: 'p1', name: 'Test' } as never,
      canUndo: true,
      canRedo: true,
    });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'reload_config') return [reloadedConfig, false];
      if (command === 'can_undo') return false;
      if (command === 'can_redo') return false;
      return null;
    });

    render(<AdvancedSettings config={defaultConfig} onChange={onChange} changedFields={new Set()} onValidationError={vi.fn()} panelIdBase="settings" />);
    await userEvent.click(screen.getByTestId('reload-config-button'));

    await waitFor(() => {
      expect(useProjectStore.getState().canUndo).toBe(false);
      expect(useProjectStore.getState().canRedo).toBe(false);
    });
  });

  it('still syncs global store config and undo state if the tab unmounts mid-reload', async () => {
    const onChange = vi.fn();
    let resolveReload!: (value: [typeof defaultConfig, boolean]) => void;
    const reloadedConfig = {
      ...defaultConfig,
      general: { ...defaultConfig.general, undo_history_limit: 0 },
    };
    useProjectStore.setState({
      config: defaultConfig,
      project: { id: 'p1', name: 'Test', created_at: '2026-12-21T00:00:00Z' } as never,
      canUndo: true,
      canRedo: true,
    });
    invokeMock.mockImplementation(async (command: string) => {
      if (command === 'reload_config') {
        return new Promise<[typeof defaultConfig, boolean]>((resolve) => {
          resolveReload = resolve;
        });
      }
      if (command === 'can_undo') return false;
      if (command === 'can_redo') return false;
      return null;
    });

    const { unmount } = render(
      <AdvancedSettings
        config={defaultConfig}
        onChange={onChange}
        changedFields={new Set()}
        onValidationError={vi.fn()}
        panelIdBase="settings"
      />
    );
    await userEvent.click(screen.getByTestId('reload-config-button'));
    unmount();
    resolveReload([reloadedConfig, false]);

    await waitFor(() => {
      expect(useProjectStore.getState().config?.general.undo_history_limit).toBe(0);
      expect(useProjectStore.getState().canUndo).toBe(false);
      expect(useProjectStore.getState().canRedo).toBe(false);
    });
    expect(onChange).not.toHaveBeenCalled();
  });
});
