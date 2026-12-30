import { describe, it, expect, vi, beforeEach } from 'vitest';

const { invokeMock } = vi.hoisted(() => ({
  invokeMock: vi.fn().mockResolvedValue(undefined),
}));

vi.mock('@tauri-apps/api/core', () => ({
  invoke: invokeMock,
}));

import { useUIStore } from '../uiStore';
import { useProjectStore } from '../projectStore';
import type { Config } from '../../types/config';

describe('configPanelsSync (#671)', () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
    useProjectStore.setState({
      config: {
        panels: {
          sections_panel_width: 240,
          detail_panel_width: 320,
          data_table_height: 220,
          wizard_map_panel_width: 400,
          sections_panel_open: true,
          sections_panel_mode: 'pin',
          detail_panel_open: true,
          detail_panel_mode: 'pin',
          data_table_open: false,
          data_table_mode: 'hover',
        },
      } as unknown as Config,
    });
  });

  it('keeps projectStore.config.panels in sync when savePanelSizes persists a resized width', async () => {
    await useUIStore.getState().savePanelSizes('sections', 380);
    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(380);
    expect(invokeMock).toHaveBeenCalledWith('update_panel_sizes', { sectionsPanelWidth: 380 });
  });

  it('keeps projectStore.config.panels in sync when savePanelLayout persists open/mode changes', async () => {
    useUIStore.setState({
      sectionsPanelOpen: false,
      sectionsPanelMode: 'hover',
      detailPanelOpen: true,
      detailPanelMode: 'pin',
      dataTableOpen: true,
      dataTableMode: 'pin',
    });
    await useUIStore.getState().savePanelLayout();
    expect(useProjectStore.getState().config?.panels).toMatchObject({
      sections_panel_open: false,
      sections_panel_mode: 'hover',
      detail_panel_open: true,
      detail_panel_mode: 'pin',
      data_table_open: true,
      data_table_mode: 'pin',
    });
  });

  it('rolls back optimistic panel width if update_panel_sizes rejects', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    invokeMock.mockRejectedValueOnce(new Error('disk full'));
    await useUIStore.getState().savePanelSizes('sections', 380);
    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(240);
    errSpy.mockRestore();
  });

  it('does not let an older rejected panel write overwrite a newer successful write', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let rejectFirst!: (err: Error) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectFirst = reject; }))
      .mockResolvedValueOnce(undefined);

    const first = useUIStore.getState().savePanelSizes('sections', 350);
    const second = useUIStore.getState().savePanelSizes('sections', 390);
    await second;
    rejectFirst(new Error('stale failure'));
    await first;

    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(390);
    errSpy.mockRestore();
  });

  it('restores last confirmed value (240, never optimistic 350) when two overlapping writes both reject in either order', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    // Order 1: first rejects, then second rejects
    let rejectA!: (err: Error) => void;
    let rejectB!: (err: Error) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectA = reject; }))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectB = reject; }));

    const pA = useUIStore.getState().savePanelSizes('sections', 350);
    const pB = useUIStore.getState().savePanelSizes('sections', 390);
    rejectA(new Error('fail 1'));
    await pA;
    rejectB(new Error('fail 2'));
    await pB;
    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(240);

    // Order 2: second rejects first, then first rejects
    let rejectC!: (err: Error) => void;
    let rejectD!: (err: Error) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectC = reject; }))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectD = reject; }));

    const pC = useUIStore.getState().savePanelSizes('sections', 350);
    const pD = useUIStore.getState().savePanelSizes('sections', 390);
    rejectD(new Error('fail 2 first'));
    await pD;
    rejectC(new Error('fail 1 second'));
    await pC;
    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(240);

    errSpy.mockRestore();
  });

  it('restores the earlier confirmed write (350) when write 1 succeeds while write 2 is pending and write 2 rejects', async () => {
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    let resolveFirst!: () => void;
    let rejectSecond!: (err: Error) => void;
    invokeMock
      .mockImplementationOnce(() => new Promise<void>((resolve) => { resolveFirst = resolve; }))
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { rejectSecond = reject; }));

    const first = useUIStore.getState().savePanelSizes('sections', 350);
    const second = useUIStore.getState().savePanelSizes('sections', 390);
    resolveFirst();
    await first;
    rejectSecond(new Error('second failed'));
    await second;

    expect(useProjectStore.getState().config?.panels.sections_panel_width).toBe(350);
    errSpy.mockRestore();
  });
});
