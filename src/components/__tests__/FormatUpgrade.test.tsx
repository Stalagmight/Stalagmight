/**
 * The prompt and banner of an older-format project
 * (docs/plans/2026-12-30_upgrade-gate.md): a clean conversion offers Upgrade
 * or Keep read-only and names where the original is kept; one with a
 * difference no rule explains offers only "Upgrade anyway", which
 * acknowledges it; one linked to SpeleoDB before the server accepts the new
 * format only says why it waits. After the upgrade the banner names the kept
 * original with Show.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const opener = vi.hoisted(() => ({ revealItemInDir: vi.fn() }));
vi.mock('@tauri-apps/plugin-opener', () => opener);

import '../../i18n';
import FormatUpgradeDialog from '../Dialogs/FormatUpgradeDialog';
import { FormatUpgradeBanner } from '../FormatUpgradeBanner';
import { useProjectStore } from '../../store/projectStore';
import { useUIStore } from '../../store/uiStore';
import { FILE_STATUS_CLEARED, FORMAT_UPGRADE_DIALOG } from '../../store/projectFileStatusActions';
import type { FormatUpgradeView } from '../../types/ipc/FormatUpgradeView';

const view = (extra: Partial<FormatUpgradeView> = {}): FormatUpgradeView => ({
  mismatch: null,
  held_by_speleodb: false,
  can_upgrade: true,
  backups_dir: '/data/backups',
  ...extra,
});

const accept = vi.fn();
const closeDialog = vi.fn();
const openDialog = vi.fn();

beforeEach(() => {
  accept.mockReset().mockResolvedValue(true);
  closeDialog.mockReset();
  openDialog.mockReset();
  opener.revealItemInDir.mockReset().mockResolvedValue(undefined);
  useProjectStore.setState({
    ...FILE_STATUS_CLEARED,
    project: { name: 'Cave', file_path: '/a.stalx', created_at: 't0' } as never,
    acceptFormatUpgrade: accept,
  });
  useUIStore.setState({ activeDialog: FORMAT_UPGRADE_DIALOG, closeDialog, openDialog } as never);
});

describe('FormatUpgradeDialog', () => {
  it('offers Upgrade for a clean conversion and names where the original is kept', async () => {
    useProjectStore.setState({ formatUpgrade: view() });
    render(<FormatUpgradeDialog />);

    expect(screen.getByTestId('format-upgrade-kept-where')).toHaveTextContent('/data/backups');
    expect(screen.queryByTestId('format-upgrade-mismatch')).toBeNull();
    expect(screen.getByTestId('format-upgrade-accept')).toHaveTextContent(/^Upgrade$/);

    await userEvent.click(screen.getByTestId('format-upgrade-accept'));

    expect(accept).toHaveBeenCalledWith(false);
  });

  it('gives the dialog slot back when there is nothing left to ask', () => {
    useProjectStore.setState({ formatUpgrade: null });
    render(<FormatUpgradeDialog />);

    expect(closeDialog).toHaveBeenCalled();
  });

  it('keeps it read-only on Keep read-only', async () => {
    useProjectStore.setState({ formatUpgrade: view() });
    render(<FormatUpgradeDialog />);

    await userEvent.click(screen.getByTestId('format-upgrade-keep-read-only'));

    expect(accept).not.toHaveBeenCalled();
    expect(closeDialog).toHaveBeenCalled();
  });

  it('says what differs and accepts only as Upgrade anyway', async () => {
    useProjectStore.setState({
      formatUpgrade: view({ mismatch: 'the conversion found 2 differences from the old version that no conversion rule explains' }),
    });
    render(<FormatUpgradeDialog />);

    expect(screen.getByTestId('format-upgrade-mismatch')).toHaveTextContent('2 differences');
    expect(screen.getByTestId('format-upgrade-accept')).toHaveTextContent('Upgrade anyway');

    await userEvent.click(screen.getByTestId('format-upgrade-accept'));

    expect(accept).toHaveBeenCalledWith(true);
  });

  it('only says why a SpeleoDB project waits', () => {
    useProjectStore.setState({ formatUpgrade: view({ held_by_speleodb: true, can_upgrade: false }) });
    render(<FormatUpgradeDialog />);

    expect(screen.getByTestId('format-upgrade-waits')).toHaveTextContent('SpeleoDB');
    expect(screen.queryByTestId('format-upgrade-accept')).toBeNull();
    expect(screen.getByTestId('format-upgrade-close')).toBeInTheDocument();
  });

  it('shows a refusal and stays open', async () => {
    accept.mockRejectedValue(new Error('UPGRADE_REFUSED: the file changed'));
    useProjectStore.setState({ formatUpgrade: view() });
    render(<FormatUpgradeDialog />);

    await userEvent.click(screen.getByTestId('format-upgrade-accept'));

    expect(await screen.findByTestId('format-upgrade-error')).toHaveTextContent('the file changed');
    expect(closeDialog).not.toHaveBeenCalled();
  });
});

describe('FormatUpgradeBanner', () => {
  it('keeps an Upgrade button while read-only', async () => {
    useProjectStore.setState({ formatUpgrade: view() });
    render(<FormatUpgradeBanner />);

    await userEvent.click(screen.getByTestId('format-upgrade-banner-upgrade'));

    expect(openDialog).toHaveBeenCalledWith(FORMAT_UPGRADE_DIALOG);
  });

  it('has no Upgrade button while SpeleoDB has not accepted the new format', () => {
    useProjectStore.setState({ formatUpgrade: view({ held_by_speleodb: true, can_upgrade: false }) });
    render(<FormatUpgradeBanner />);

    expect(screen.getByTestId('format-upgrade-banner')).toHaveTextContent('SpeleoDB');
    expect(screen.queryByTestId('format-upgrade-banner-upgrade')).toBeNull();
  });

  it('names the kept original, shows it, and dismisses', async () => {
    useProjectStore.setState({ formatUpgradeKept: '/data/backups/cave.pre-v2.stalx' });
    render(<FormatUpgradeBanner />);

    expect(screen.getByTestId('format-upgrade-kept-path')).toHaveTextContent('/data/backups/cave.pre-v2.stalx');
    await userEvent.click(screen.getByTestId('format-upgrade-kept-show'));
    expect(opener.revealItemInDir).toHaveBeenCalledWith('/data/backups/cave.pre-v2.stalx');

    await userEvent.click(screen.getByTestId('format-upgrade-kept-dismiss'));
    expect(useProjectStore.getState().formatUpgradeKept).toBeNull();
  });
});
