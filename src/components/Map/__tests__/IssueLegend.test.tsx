/**
 * The Survey Issues legend: the colour ramp while Survey Issues paints the map,
 * the Errors labels key while those labels are on, nothing otherwise.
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
    const top = (id: string) => parseFloat(screen.getByTestId(id).style.top);
    expect(top('issue-legend-error')).toBeLessThan(top('issue-legend-warning'));
    expect(top('issue-legend-warning')).toBeLessThan(top('issue-legend-clear'));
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

    await user.click(toggle);
    expect(toggle).toHaveAccessibleName('map.issueLegend.hideKey');
    expect(toggle).toHaveAttribute('aria-expanded', 'true');
    const target = document.getElementById(toggle.getAttribute('aria-controls')!);
    expect(target).toContainElement(card.getByTestId('issue-legend-key'));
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

  it('keeps toggle gestures and Escape off the map', () => {
    const map = vi.fn();
    render(
      <div onPointerDown={map} onPointerUp={map} onMouseDown={map} onClick={map} onWheel={map} onKeyDown={map}>
        <IssueLegend showRamp showKey />
      </div>,
    );
    const toggle = screen.getByTestId('issue-legend-key-toggle');
    fireEvent.pointerDown(toggle);
    fireEvent.mouseDown(toggle);
    fireEvent.pointerUp(toggle);
    fireEvent.click(toggle);
    fireEvent.wheel(toggle);
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(map).not.toHaveBeenCalled();
    fireEvent.keyDown(toggle, { key: 'Escape' });
    expect(map).toHaveBeenCalledOnce();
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
