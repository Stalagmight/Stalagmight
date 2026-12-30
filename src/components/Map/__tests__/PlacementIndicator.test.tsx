/**
 * The placement banner (#920): it has to say what Escape really does. "Esc for
 * more placement options" was shown to a New Line, whose Escape only goes back
 * to the form.
 */
import { beforeEach, describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import type { PlacementModeState } from '../../../store/uiStore';
import { accessibleText } from '../../../test/accessibleText';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { LINES, STATIONS } from '../../DataWorkspace/__tests__/dataFixtures';
import { PlacementIndicator } from '../PlacementIndicator';

const placement = (patch: Partial<PlacementModeState> = {}): PlacementModeState => ({
  lineData: { name: 'Traverse 51' } as never,
  alignStationIndex: 0,
  cursorPosition: null,
  snappedToStation: null,
  ...patch,
});
const text = () => accessibleText(screen.getByTestId('placement-mode-indicator'));

beforeEach(() => {
  useProjectStore.setState({ project: { lines: LINES } as never, surveyData: surveyDataFromLegacy(LINES, STATIONS), stations: STATIONS });
});

describe('PlacementIndicator', () => {
  it('tells a New Line what a click does and that Escape goes back to the form', () => {
    render(<PlacementIndicator placement={placement({ purpose: 'new-line' })} />);
    expect(text()).toContain('Place Traverse 51: click a station to join it, or open space.');
    expect(text()).toContain('Back to the form (shots are kept)');
    expect(text()).not.toContain('placement options');
  });

  it('names the station a snap would join', () => {
    render(<PlacementIndicator placement={placement({ purpose: 'new-line', snappedToStation: { line_id: 1, station_index: 3 } })} />);
    expect(text()).toContain('click to join Main / 3.');
    expect(text()).toContain('Back to the form');
  });

  it('keeps the wizard text for a MNemo placement, whose Escape does reopen its options', () => {
    render(<PlacementIndicator placement={placement({ purpose: 'dmp-import' })} />);
    expect(text()).toContain('Esc for more placement options');
    expect(text()).not.toContain('Back to the form');
  });

  it('says only that the line is being added once it is dropped', () => {
    render(<PlacementIndicator placement={placement({ purpose: 'new-line', committing: true, snappedToStation: { line_id: 1, station_index: 3 } })} />);
    expect(text()).toBe('Place Traverse 51: Adding to the project...');
  });

  it('guides immediate start picking and names the snapped station', () => {
    const { rerender } = render(<PlacementIndicator placement={placement({ purpose: 'pick-start' })} />);
    expect(text()).toContain('Pick start for Traverse 51: click a station or point on the map.');
    expect(text()).toContain('Back to the form');
    expect(text()).not.toContain('placement options');

    rerender(
      <PlacementIndicator
        placement={placement({ purpose: 'pick-start', snappedToStation: { line_id: 1, station_index: 3 } })}
      />,
    );
    expect(text()).toContain('click to join Main / 3.');
    expect(text()).toContain('Back to the form');

    rerender(<PlacementIndicator placement={placement({ purpose: 'pick-start', committing: true })} />);
    expect(text()).toBe('Pick start for Traverse 51: Returning to the form...');
  });
});
