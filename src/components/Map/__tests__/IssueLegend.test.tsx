/**
 * The Survey Issues legend: the colour ramp while Survey Issues paints the map,
 * the optional key while Errors labels are on, nothing otherwise.
 */
import { describe, it, expect, vi } from 'vitest';
import userEvent from '@testing-library/user-event';
import { fireEvent, render, screen, within } from '@testing-library/react';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: '3rdParty', init: () => undefined },
}));

import { IssueLegend, otherLegendSelector } from '../IssueLegend';

describe('IssueLegend', () => {
  it('renders nothing when neither part is wanted', () => {
    render(<IssueLegend showRamp={false} showKey={false} />);
    expect(screen.queryByTestId('issue-legend')).toBeNull();
  });

  it('shows the ramp from agree (bottom) through the warning threshold to error (top)', () => {
    render(<IssueLegend showRamp showKey={false} />);
    const card = within(screen.getByTestId('issue-legend'));
    expect(card.getByTestId('issue-legend-ramp')).toBeInTheDocument();
    expect(card.getByTestId('issues-legend-settings-button')).toBeInTheDocument();
    expect(card.queryByTestId('issue-legend-key-toggle')).toBeNull();
    expect(screen.queryByTestId('issue-legend-key')).toBeNull();
    const ticks = card.getByTestId('issue-legend-ramp').querySelectorAll('span');
    expect([...ticks].map((tick) => tick.dataset.testid)).toEqual([
      'issue-legend-error', 'issue-legend-warning', 'issue-legend-clear',
    ]);
    const stops = [...document.querySelectorAll('stop')].map((s) => s.getAttribute('stop-color'));
    expect(stops[0]).toBe('#ef4444');
    expect(stops[stops.length - 1]).toBe('#22c55e');
  });

  it.each([true, false])('starts collapsed and toggles only the key (ramp: %s)', async (showRamp) => {
    const user = userEvent.setup();
    const { rerender } = render(<IssueLegend showRamp={showRamp} showKey />);
    const card = within(screen.getByTestId('issue-legend'));
    const toggle = card.getByRole('button', { name: 'map.issueLegend.showKey' });
    expect(card.getByTestId('issues-legend-settings-button')).toBeInTheDocument();
    expect(toggle).toHaveAttribute('title', 'map.issueLegend.showKey');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    expect(card.queryByTestId('issue-legend-key')).toBeNull();
    const rowTitle = card.getByText(showRamp ? 'map.issueLegend.title' : 'map.issueLegend.keyTitle');
    expect(rowTitle.parentElement).toContainElement(toggle);

    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('map.issueLegend.hideKey');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const target = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(target).toContainElement(card.getByTestId('issue-legend-key'));
    const heading = card.getByText('map.issueLegend.keyTitle');
    if (showRamp) expect(target).toContainElement(heading);
    else expect(heading).toBe(rowTitle);
    expect(card.queryByTestId('issue-legend-ramp') !== null).toBe(showRamp);
    await user.click(toggle);
    expect(card.queryByTestId('issue-legend-key')).toBeNull();

    await user.keyboard('{Enter}');
    expect(card.getByTestId('issue-legend-key')).toBeVisible();
    await user.keyboard('{Escape}');
    expect(toggle).toHaveFocus();
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    await user.keyboard(' ');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');

    rerender(<IssueLegend showRamp={showRamp} showKey={false} />);
    expect(screen.queryByTestId('issue-legend-key-toggle')).toBeNull();
    rerender(<IssueLegend showRamp={showRamp} showKey />);
    expect(screen.getByTestId('issue-legend-key-toggle')).toHaveAttribute('aria-expanded', 'false');
  });

  it('lets presses and drag releases reach document listeners while keeping wheel events off the map', async () => {
    const user = userEvent.setup();
    const wheel = vi.fn();
    const pointerDown = vi.fn();
    const pointerUp = vi.fn();
    render(
      <div onWheel={wheel}>
        <IssueLegend showRamp showKey />
      </div>,
    );
    document.addEventListener('pointerdown', pointerDown);
    document.addEventListener('pointerup', pointerUp);
    try {
      const toggle = screen.getByTestId('issue-legend-key-toggle');
      await user.click(toggle);
      expect(pointerDown).toHaveBeenCalledOnce();
      expect(pointerUp).toHaveBeenCalledOnce();
      fireEvent.pointerUp(screen.getByTestId('issue-legend'));
      expect(pointerUp).toHaveBeenCalledTimes(2);
      fireEvent.wheel(toggle);
      expect(wheel).not.toHaveBeenCalled();
    } finally {
      document.removeEventListener('pointerdown', pointerDown);
      document.removeEventListener('pointerup', pointerUp);
    }
  });

  it.each(['issue-legend', 'issue-legend-key-toggle'])('dismisses the open cog on a click on %s', async (id) => {
    const user = userEvent.setup();
    render(<IssueLegend showRamp showKey />);
    await user.click(screen.getByTestId('issues-legend-settings-button'));
    expect(screen.getByTestId('color-scale-popover-issues')).toBeVisible();
    await user.click(screen.getByTestId(id));
    expect(screen.queryByTestId('color-scale-popover-issues')).toBeNull();
  });

  it('gives the open cog first Escape, then the key, then the map', async () => {
    const user = userEvent.setup();
    const mapEscape = vi.fn();
    render(
      <div onKeyDown={(e) => { if (e.key === 'Escape') mapEscape(); }}>
        <IssueLegend showRamp showKey />
      </div>,
    );
    await user.click(screen.getByTestId('issues-legend-settings-button'));
    await user.tab();
    expect(screen.getByTestId('issue-legend-key-toggle')).toHaveFocus();
    await user.keyboard(' ');
    expect(screen.getByTestId('color-scale-popover-issues')).toBeVisible();
    expect(screen.getByTestId('issue-legend-key')).toBeVisible();

    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('color-scale-popover-issues')).toBeNull();
    expect(screen.getByTestId('issue-legend-key')).toBeVisible();
    mapEscape.mockClear();
    await user.keyboard('{Escape}');
    expect(screen.queryByTestId('issue-legend-key')).toBeNull();
    expect(mapEscape).not.toHaveBeenCalled();
    await user.keyboard('{Escape}');
    expect(mapEscape).toHaveBeenCalledOnce();
  });

  it.each(['depth', 'distance', 'gas'])('clears the whole %s legend, including any external cog', (kind) => {
    const selector = otherLegendSelector({
      depth: kind === 'depth', distance: kind === 'distance', distanceReady: true, gas: kind === 'gas', gasReady: true,
    });
    render(
      <div data-legend-slot={kind === 'gas' ? undefined : ''}><div data-testid={`${kind}-legend`} /></div>,
    );
    const neighbor = screen.getByTestId(`${kind}-legend`);
    Object.defineProperty(kind === 'gas' ? neighbor : neighbor.parentElement, 'offsetWidth', { value: 120 });
    render(<IssueLegend showRamp={false} showKey besideSelector={selector} />);
    const slot = screen.getByTestId('issue-legend-slot');
    expect(slot).toHaveStyle({ left: '138px' });
    fireEvent.click(screen.getByTestId('issue-legend-key-toggle'));
    expect(slot).toHaveStyle({ left: '138px' });
  });

  it('keys every Errors label abbreviation, and the closure label', () => {
    render(<IssueLegend showRamp={false} showKey />);
    fireEvent.click(screen.getByTestId('issue-legend-key-toggle'));
    const key = screen.getByTestId('issue-legend-key');
    for (const k of ['azimuth', 'inclination', 'inclinationDepth', 'length']) {
      expect(key).toHaveTextContent(`map.errorLabels.abbrev.${k}`);
      expect(key).toHaveTextContent(`map.issueLegend.key.${k}`);
    }
    expect(key).toHaveTextContent('map.errorLabels.abbrev.closure');
    expect(key).toHaveTextContent('map.issueLegend.key.closure');
  });
});
