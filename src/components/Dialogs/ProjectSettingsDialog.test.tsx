/**
 * Component test (#465) - entrance elevation display + edit in the Local
 * settings dialog's General tab.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

import '../../i18n';
import { ProjectSettingsDialog as Dialog } from './ProjectSettingsDialog';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { useSpeleoStore } from '../../store/speleoStore';
import { defaultConfig } from '../../types/config';
import type { Project } from '../../types/project';
import type { CommandResult } from '../../types/commands';

let updateProjectSettings: ReturnType<typeof vi.fn>;
let setSurfaceElevation: ReturnType<typeof vi.fn>;
let closeDialog: ReturnType<typeof vi.fn>;

function baseProject(overrides: Partial<Project> = {}): Project {
  return {
    name: 'Test Project',
    location: null,
    validation: defaultConfig.validation,
    surface_elevation: null,
    ...overrides,
  } as unknown as Project;
}

beforeEach(() => {
  updateProjectSettings = vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult);
  setSurfaceElevation = vi.fn(async (): Promise<CommandResult> => ({ success: true, error: null }) as CommandResult);
  closeDialog = vi.fn();
  useProjectStore.setState({
    project: baseProject(),
    config: defaultConfig,
    fileReadOnlyReason: null,
    updateProjectSettings,
    setSurfaceElevation,
  });
  useUIStore.setState({ toasts: [] });
  useUIStore.setState({ closeDialog, showToast: vi.fn(), geometryMode: 'measured', appMode: 'survey' });
  useSpeleoStore.setState({ link: null, projectLinkKind: 'local' });
});

describe('ProjectSettingsDialog entrance elevation (#465)', () => {
  it('shows the not-recorded state explicitly, never 0.0', async () => {
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    // jest-dom reports an empty `type="number"` input's value as `null`.
    expect(input).toHaveValue(null);
    expect(input).toHaveAttribute('placeholder', 'Not recorded');
  });

  it('displays a previously recorded elevation', async () => {
    useProjectStore.setState({ project: baseProject({ surface_elevation: 42.5 }) });
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    expect(input).toHaveValue(42.5);
  });

  it('saves a typed elevation via setSurfaceElevation, in meters', async () => {
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    // fireEvent sets the value atomically - `userEvent.type` on a
    // `type="number"` input hits a jsdom quirk where intermediate strings
    // like "42." are treated as invalid and reset to "".
    fireEvent.change(input, { target: { value: '42.5' } });
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).toHaveBeenCalledWith(42.5);
    expect(closeDialog).toHaveBeenCalled();
  });

  it('clears a recorded elevation back to null (not 0.0)', async () => {
    useProjectStore.setState({ project: baseProject({ surface_elevation: 42.5 }) });
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    fireEvent.change(input, { target: { value: '' } });
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).toHaveBeenCalledWith(null);
  });

  it('a save that fails without a reason names the dialog by its title (#891)', async () => {
    const showToast = vi.fn();
    useUIStore.setState({ showToast });
    updateProjectSettings.mockResolvedValue({ success: false, error: null });
    render(<Dialog />);
    fireEvent.change(await screen.findByTestId('project-settings-name'), { target: { value: 'Renamed' } });
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(showToast).toHaveBeenCalledWith('Failed to save Local settings.', expect.anything(), 'error');
    expect(closeDialog).not.toHaveBeenCalled();
  });

  it('does not call setSurfaceElevation when the value is unchanged', async () => {
    useProjectStore.setState({ project: baseProject({ surface_elevation: 42.5 }) });
    render(<Dialog />);
    await screen.findByTestId('project-settings-elevation');
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).not.toHaveBeenCalled();
  });

  it('scopes the read-only gate to the elevation field only: Save stays live and saves the name, elevation input is disabled and never written', async () => {
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    useProjectStore.setState({ project: baseProject({ surface_elevation: 10 }) });
    render(<Dialog />);
    const elevationInput = await screen.findByTestId('project-settings-elevation');
    expect(elevationInput).toBeDisabled();
    const saveButton = screen.getByTestId('project-settings-save');
    expect(saveButton).toBeEnabled();

    fireEvent.change(screen.getByTestId('project-settings-name'), { target: { value: 'Renamed' } });
    await userEvent.click(saveButton);

    expect(updateProjectSettings).toHaveBeenCalledWith('Renamed', defaultConfig.validation);
    expect(setSurfaceElevation).not.toHaveBeenCalled();
  });

  it('does not rewrite an unchanged elevation finer than display precision (metric)', async () => {
    // 1234.56m rounds to "1234.6" at precision 1 on display; re-parsing and
    // re-converting THAT back to meters must not be compared against the
    // stored 1234.56 - the draft-string comparison must recognise "untouched".
    useProjectStore.setState({
      project: baseProject({ surface_elevation: 1234.56 }),
      config: {
        ...defaultConfig,
        units: { ...defaultConfig.units, depth: 'meters', decimal_precision: { ...defaultConfig.units.decimal_precision, depth: 1 } },
      },
    });
    render(<Dialog />);
    await screen.findByTestId('project-settings-elevation');
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).not.toHaveBeenCalled();
  });

  it('does not rewrite an unchanged elevation in a feet-unit project', async () => {
    // 42.5m -> "139.4" ft on display; converting "139.4"ft back to meters
    // lands at ~42.4894m, off the stored 42.5m by more than float noise.
    useProjectStore.setState({
      project: baseProject({ surface_elevation: 42.5 }),
      config: { ...defaultConfig, units: { ...defaultConfig.units, depth: 'feet' } },
    });
    render(<Dialog />);
    await screen.findByTestId('project-settings-elevation');
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).not.toHaveBeenCalled();
  });

  it('a changed draft is attempted when view-only read-only flips true before Save; on a non-refusal error it keeps the dialog open, shows the error, and keeps the staged draft', async () => {
    setSurfaceElevation = vi.fn(
      async (): Promise<CommandResult> =>
        ({ success: false, error: 'Elevation must be a finite number' }) as CommandResult,
    );
    useProjectStore.setState({ setSurfaceElevation });
    const showToast = vi.fn();
    useUIStore.setState({ showToast });
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    fireEvent.change(input, { target: { value: '42.5' } });

    // View-only read-only flips true AFTER the draft was typed, BEFORE Save is clicked.
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).toHaveBeenCalledWith(42.5);
    expect(closeDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(
      expect.stringContaining('Elevation must be a finite number'),
      expect.anything(),
      'error',
    );
    expect(screen.getByTestId('project-settings-elevation')).toHaveValue(42.5);
  });

  it('does not stack a duplicate raw error toast on store-handled refusals (EDIT_DISABLED, READ_ONLY_FILE, EDIT_REVERIFY_DIVERGED)', async () => {
    for (const [error, expectedInline] of [
      [
        'EDIT_DISABLED: Set entrance elevation is disabled: this SpeleoDB project is open read-only.',
        'This project is open read-only - click Start editing to take the write lock.',
      ],
      [
        'READ_ONLY_FILE: This project was made with a newer Stalagmight.',
        'This project was made with a newer version of Stalagmight, so it is open read-only. Update Stalagmight to change it.',
      ],
      ['EDIT_REVERIFY_DIVERGED: Your write lock is no longer held.', null],
    ] as const) {
      setSurfaceElevation = vi.fn(
        async (): Promise<CommandResult> => ({ success: false, error }) as CommandResult,
      );
      useProjectStore.setState({ setSurfaceElevation });
      const showToast = vi.fn();
      useUIStore.setState({ showToast, geometryMode: 'measured' });
      const { unmount } = render(<Dialog />);
      const input = await screen.findByTestId('project-settings-elevation');
      fireEvent.change(input, { target: { value: '42.5' } });
      await userEvent.click(screen.getByTestId('project-settings-save'));

      expect(setSurfaceElevation).toHaveBeenCalledWith(42.5);
      expect(closeDialog).not.toHaveBeenCalled();
      expect(showToast).not.toHaveBeenCalled();
      expect(screen.getByTestId('project-settings-elevation')).toHaveValue(42.5);
      if (expectedInline) {
        expect(screen.getByTestId('project-settings-readonly-notice')).toHaveTextContent(expectedInline);
      } else {
        expect(screen.queryByTestId('project-settings-readonly-notice')).toBeNull();
      }
      unmount();
    }
  });

  it('a changed draft still saves when editingBlocked is (stale-)true but the backend accepts it', async () => {
    useUIStore.setState({ geometryMode: 'closureAdjusted' });
    render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    expect(input).toBeDisabled();
    // The disabled input can't be typed into directly by a user while blocked,
    // but a value staged just before the flip (previous test) must still save;
    // simulate that staged state by changing the draft via fireEvent (bypasses
    // the DOM disabled attribute, mirroring "typed, then blocked").
    fireEvent.change(input, { target: { value: '42.5' } });
    await userEvent.click(screen.getByTestId('project-settings-save'));

    expect(setSurfaceElevation).toHaveBeenCalledWith(42.5);
    expect(closeDialog).toHaveBeenCalled();
  });
});

it('Local settings retains local name and elevation controls without SpeleoDB forms', async () => {
  render(<Dialog />);
  expect(await screen.findByRole('heading', { name: 'Local settings' })).toBeVisible();
  expect(screen.getByTestId('project-settings-name')).toBeEnabled();
  expect(screen.getByTestId('project-settings-elevation')).toBeEnabled();
  expect(screen.queryByTestId('project-settings-tab-speleodb')).not.toBeInTheDocument();
  expect(screen.queryByTestId('speleodb-account-login-form')).not.toBeInTheDocument();
});

it('Local settings keeps linked names immutable and respects the remote edit gate', async () => {
  useSpeleoStore.setState({ link: { editState: 'read-only' } as never, projectLinkKind: 'remote' });
  render(<Dialog />);
  expect(await screen.findByRole('heading', { name: 'Local settings' })).toBeVisible();
  expect(screen.getByTestId('project-settings-readonly-notice')).toHaveTextContent(
    'This project is open read-only - click Start editing to take the write lock.',
  );
  expect(screen.getByTestId('project-settings-name')).toBeDisabled();
  expect(screen.getByTestId('project-settings-elevation')).toBeDisabled();
  expect(screen.getByTestId('project-settings-save')).toHaveAttribute('aria-disabled', 'true');
  expect(screen.queryByTestId('speleodb-settings-name')).not.toBeInTheDocument();
});

describe('ProjectSettingsDialog project-level read-only restrictions (#841 C5)', () => {
  const VALIDATION_INPUT_IDS = [
    'input-shot-length-min',
    'input-shot-length-max',
    'input-depth-change-max',
    'input-azimuth-diff',
    'input-pitch-diff',
    'input-inclination-depth-diff',
  ] as const;

  const VALIDATION_RESET_IDS = [
    'setting-shot-length-min-reset',
    'setting-shot-length-max-reset',
    'setting-depth-change-max-reset',
    'setting-azimuth-diff-reset',
    'setting-pitch-diff-reset',
    'setting-inclination-depth-diff-reset',
  ] as const;

  const customValidation = {
    ...defaultConfig.validation,
    warn_shot_length_min: 1.5,
    warn_shot_length_max: 45,
    warn_depth_change_per_shot_max: 8,
    azimuth_diff_threshold: 12,
    pitch_diff_threshold: 11,
    inclination_depth_diff_threshold: 14,
  };

  it('disables name, elevation, validation inputs/resets, and Save with reason on a newer-build read-only file', async () => {
    const fileReason =
      'This project was made with a newer version of Stalagmight, so it is open read-only. Update Stalagmight to change it.';
    useProjectStore.setState({
      project: baseProject({ validation: customValidation }),
      fileReadOnlyReason: 'requires zz-future',
    });
    const showToast = vi.fn();
    useUIStore.setState({ showToast, toasts: [] });

    render(<Dialog />);
    expect(await screen.findByTestId('project-settings-readonly-notice')).toHaveTextContent(fileReason);
    expect(screen.getByTestId('project-settings-name')).toBeDisabled();
    expect(screen.getByTestId('project-settings-name')).toHaveAttribute('title', fileReason);
    expect(screen.getByTestId('project-settings-elevation')).toBeDisabled();
    expect(screen.getByTestId('project-settings-elevation')).toHaveAttribute('title', fileReason);

    const saveButton = screen.getByTestId('project-settings-save');
    expect(saveButton).toHaveAttribute('aria-disabled', 'true');
    expect(saveButton).not.toBeDisabled();

    // Clicking Save shows one blocked notice and sends no mutation.
    await userEvent.click(saveButton);
    expect(updateProjectSettings).not.toHaveBeenCalled();
    expect(setSurfaceElevation).not.toHaveBeenCalled();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(fileReason, 'edit-disabled', 'warning');

    // Validation tab stays inspectable, but every input and Reset button is disabled.
    await userEvent.click(screen.getByTestId('project-settings-tab-validation'));
    for (const id of VALIDATION_INPUT_IDS) {
      const input = screen.getByTestId(id);
      expect(input, id).toBeDisabled();
      expect(input, id).toHaveAttribute('title', fileReason);
    }
    for (const id of VALIDATION_RESET_IDS) {
      const reset = screen.getByTestId(id);
      expect(reset, id).toBeDisabled();
      expect(reset, id).toHaveAttribute('title', fileReason);
    }
  });

  it('disables validation inputs/resets and Save on a read-only linked SpeleoDB project, and enables them when editing', async () => {
    const speleoReason = 'This project is open read-only - click Start editing to take the write lock.';
    useProjectStore.setState({ project: baseProject({ validation: customValidation }) });
    useSpeleoStore.setState({ link: { editState: 'read-only' } as never, projectLinkKind: 'remote' });
    const showToast = vi.fn();
    useUIStore.setState({ showToast, toasts: [] });

    const { rerender } = render(<Dialog />);
    expect(await screen.findByTestId('project-settings-readonly-notice')).toHaveTextContent(speleoReason);
    expect(screen.getByTestId('project-settings-elevation')).toHaveAttribute('title', speleoReason);
    expect(screen.getByTestId('project-settings-save')).toHaveAttribute('aria-disabled', 'true');

    await userEvent.click(screen.getByTestId('project-settings-tab-validation'));
    for (const id of VALIDATION_INPUT_IDS) {
      expect(screen.getByTestId(id), id).toBeDisabled();
    }
    for (const id of VALIDATION_RESET_IDS) {
      expect(screen.getByTestId(id), id).toBeDisabled();
    }

    await userEvent.click(screen.getByTestId('project-settings-save'));
    expect(updateProjectSettings).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(speleoReason, 'edit-disabled', 'warning');

    // Acquiring the write lock enables validation, elevation, and Save (name stays remote-managed).
    useSpeleoStore.setState({ link: { editState: 'editing' } as never, projectLinkKind: 'remote' });
    rerender(<Dialog />);
    expect(screen.queryByTestId('project-settings-readonly-notice')).toBeNull();
    expect(screen.getByTestId('project-settings-save')).not.toHaveAttribute('aria-disabled');
    expect(screen.getByTestId('project-settings-save')).toBeEnabled();
    for (const id of VALIDATION_INPUT_IDS) {
      expect(screen.getByTestId(id), id).toBeEnabled();
    }
    for (const id of VALIDATION_RESET_IDS) {
      expect(screen.getByTestId(id), id).toBeEnabled();
    }
  });

  it('on a late loss of SpeleoDB write lock while open, locks controls, keeps staged draft, and blocks Save with one notice', async () => {
    const speleoReason = 'This project is open read-only - click Start editing to take the write lock.';
    useSpeleoStore.setState({ link: { editState: 'editing' } as never, projectLinkKind: 'remote' });
    const showToast = vi.fn();
    useUIStore.setState({ showToast, toasts: [] });

    const { rerender } = render(<Dialog />);
    const elevationInput = await screen.findByTestId('project-settings-elevation');
    fireEvent.change(elevationInput, { target: { value: '75' } });
    expect(elevationInput).toHaveValue(75);

    // Background status refresh reports lost lock before user clicks Save.
    useSpeleoStore.setState({ link: { editState: 'read-only' } as never, projectLinkKind: 'remote' });
    rerender(<Dialog />);

    expect(screen.getByTestId('project-settings-readonly-notice')).toHaveTextContent(speleoReason);
    expect(elevationInput).toBeDisabled();
    expect(elevationInput).toHaveValue(75);
    expect(screen.getByTestId('project-settings-save')).toHaveAttribute('aria-disabled', 'true');

    await userEvent.click(screen.getByTestId('project-settings-save'));
    expect(setSurfaceElevation).not.toHaveBeenCalled();
    expect(closeDialog).not.toHaveBeenCalled();
    expect(showToast).toHaveBeenCalledWith(speleoReason, 'edit-disabled', 'warning');
  });

  it('clears a late refusal banner if SpeleoDB editing rights return while the dialog stays open', async () => {
    setSurfaceElevation = vi.fn(
      async (): Promise<CommandResult> =>
        ({
          success: false,
          error: 'EDIT_DISABLED: Set entrance elevation is disabled: this SpeleoDB project is open read-only.',
        }) as CommandResult,
    );
    useProjectStore.setState({ setSurfaceElevation });
    useSpeleoStore.setState({ link: { editState: 'editing' } as never, projectLinkKind: 'remote' });

    const { rerender } = render(<Dialog />);
    const input = await screen.findByTestId('project-settings-elevation');
    fireEvent.change(input, { target: { value: '55' } });
    await userEvent.click(screen.getByTestId('project-settings-save'));
    expect(screen.getByTestId('project-settings-readonly-notice')).toBeVisible();

    // Store reconciles to read-only, then later status refresh restores editing.
    useSpeleoStore.setState({ link: { editState: 'read-only' } as never, projectLinkKind: 'remote' });
    rerender(<Dialog />);
    expect(screen.getByTestId('project-settings-readonly-notice')).toBeVisible();

    useSpeleoStore.setState({ link: { editState: 'editing' } as never, projectLinkKind: 'remote' });
    rerender(<Dialog />);
    expect(screen.queryByTestId('project-settings-readonly-notice')).toBeNull();
  });
});
