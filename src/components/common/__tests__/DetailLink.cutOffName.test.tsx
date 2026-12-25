/**
 * A pill whose name is cut off with an ellipsis says the whole name in its
 * tooltip, before whose station it is; a name that fits adds nothing.
 * jsdom has no layout, so the name's widths are set by hand; the browser
 * geometry is in e2e-playwright/endpoint-pill-row.spec.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));

import '../../../i18n';
import { DetailLink } from '../DetailLink';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import type { Project } from '../../../types/project';

const LONG = 'VeryLongEastEndpoint';

function setNameWidths(pill: HTMLElement, scrollWidth: number, clientWidth: number) {
  const name = pill.querySelector('.sh-lpill-main')!;
  Object.defineProperty(name, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(name, 'clientWidth', { configurable: true, value: clientWidth });
}

beforeEach(() => {
  const lines = [
    { id: 1, name: 'Main', color: '#ffff00', shots: [] },
    { id: 2, name: 'Side', color: '#3b82f6', shots: [] },
  ];
  useProjectStore.setState({ project: { lines } as unknown as Project, stations: [], surveyData: null });
  useUIStore.setState({ syntacticLevel: 'full', resolvedTheme: 'dark' });
});

describe('the tooltip of a cut-off name', () => {
  it('shows the whole name only while the name is cut off', () => {
    render(<DetailLink type="station" target={{ lineId: 1, position: 0 }} displayText={LONG} onSelect={() => {}} />);
    const pill = screen.getByTestId('station-1-0-link');
    setNameWidths(pill, 150, 150);
    fireEvent.mouseEnter(pill);
    expect(pill.getAttribute('title')).toBeNull();

    setNameWidths(pill, 150, 90);
    fireEvent.mouseEnter(pill);
    expect(pill.getAttribute('title')).toBe(LONG);

    // The panel was widened: measured again on the next hover.
    setNameWidths(pill, 150, 150);
    fireEvent.mouseEnter(pill);
    expect(pill.getAttribute('title')).toBeNull();
  });

  it("puts the name before a foreign station's line", () => {
    render(
      <DetailLink type="station" target={{ lineId: 2, position: 0 }} homeLineId={1} displayText={`${LONG} (Main)`} pillLabel={LONG} onSelect={() => {}} />,
    );
    const pill = screen.getByTestId('station-2-0-link');
    expect(pill.getAttribute('title')).toBe('Belongs to Main');
    setNameWidths(pill, 150, 90);
    fireEvent.mouseEnter(pill);
    expect(pill.getAttribute('title')).toBe(`${LONG}\nBelongs to Main`);
  });

  it('works for a line pill', () => {
    render(<DetailLink type="line" target={{ lineId: 1 }} displayText={LONG} onSelect={() => {}} />);
    const pill = screen.getByTestId('line-1-link');
    setNameWidths(pill, 150, 90);
    fireEvent.mouseEnter(pill);
    expect(pill.getAttribute('title')).toBe(LONG);
  });
});
