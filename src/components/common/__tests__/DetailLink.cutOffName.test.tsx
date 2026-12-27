/**
 * A pill whose name is cut off with an ellipsis says the whole name in its
 * tooltip, before whose station it is; a name that fits adds nothing.
 * The tooltip is right before any hover (WebKitGTK reads it as the pointer
 * enters), so no test here hovers. jsdom has no layout, so the name's widths
 * are set by hand and the observer is called; the browser geometry is in e2e-playwright/endpoint-pill-row.spec.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, render, screen } from '@testing-library/react';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => []) }));

import '../../../i18n';
import { DetailLink } from '../DetailLink';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import type { Project } from '../../../types/project';

const LONG = 'VeryLongEastEndpoint';

let layOut: () => void = () => {};
let observed: Element[] = [];

function setNameWidths(pill: HTMLElement, scrollWidth: number, clientWidth: number) {
  const name = pill.querySelector('.sh-lpill-main')!;
  Object.defineProperty(name, 'scrollWidth', { configurable: true, value: scrollWidth });
  Object.defineProperty(name, 'clientWidth', { configurable: true, value: clientWidth });
  act(() => layOut());
}

beforeEach(() => {
  observed = [];
  vi.stubGlobal(
    'ResizeObserver',
    class {
      constructor(private callback: () => void) {
        layOut = callback;
      }
      // Like the browser's, it reports once as soon as it observes.
      observe(element: Element) {
        observed.push(element);
        this.callback();
      }
      disconnect() {}
    },
  );
  const lines = [
    { id: 1, name: 'Main', color: '#ffff00', shots: [] },
    { id: 2, name: 'Side', color: '#3b82f6', shots: [] },
  ];
  useProjectStore.setState({ project: { lines } as unknown as Project, stations: [], surveyData: null });
  useUIStore.setState({ syntacticLevel: 'full', resolvedTheme: 'dark' });
});

afterEach(() => vi.unstubAllGlobals());

describe('the tooltip of a cut-off name', () => {
  it('shows the whole name only while the name is cut off', () => {
    render(<DetailLink type="station" target={{ lineId: 1, position: 0 }} displayText={LONG} onSelect={() => {}} />);
    const pill = screen.getByTestId('station-1-0-link');
    expect(observed).toEqual([pill.querySelector('.sh-lpill-main')]);
    setNameWidths(pill, 150, 150);
    expect(pill.getAttribute('title')).toBeNull();

    setNameWidths(pill, 150, 90);
    expect(pill.getAttribute('title')).toBe(LONG);

    // The panel was widened.
    setNameWidths(pill, 150, 150);
    expect(pill.getAttribute('title')).toBeNull();
  });

  it("puts the name before a foreign station's line", () => {
    render(
      <DetailLink type="station" target={{ lineId: 2, position: 0 }} homeLineId={1} displayText={`${LONG} (Main)`} pillLabel={LONG} onSelect={() => {}} />,
    );
    const pill = screen.getByTestId('station-2-0-link');
    expect(pill.getAttribute('title')).toBe('Belongs to Main');
    setNameWidths(pill, 150, 90);
    expect(pill.getAttribute('title')).toBe(`${LONG}\nBelongs to Main`);
  });

  it('measures again when the name changes and its room does not', () => {
    const link = (name: string) => (
      <DetailLink type="station" target={{ lineId: 1, position: 0 }} displayText={name} onSelect={() => {}} />
    );
    const { rerender } = render(link(LONG));
    const pill = screen.getByTestId('station-1-0-link');
    setNameWidths(pill, 150, 90);
    expect(pill.getAttribute('title')).toBe(LONG);
    // The new name fits; no resize is reported, only the new observation.
    Object.defineProperty(pill.querySelector('.sh-lpill-main')!, 'scrollWidth', { configurable: true, value: 90 });
    rerender(link('B2'));
    expect(pill.getAttribute('title')).toBeNull();
  });

  it('works for a line pill', () => {
    render(<DetailLink type="line" target={{ lineId: 1 }} displayText={LONG} onSelect={() => {}} />);
    const pill = screen.getByTestId('line-1-link');
    setNameWidths(pill, 150, 90);
    expect(pill.getAttribute('title')).toBe(LONG);
  });
});
