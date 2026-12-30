/**
 * Unit tests for LineStartField and LineStartNote: inline map-pick trigger,
 * dropdown options (immediate pick vs deferred placement vs not joined), and
 * rendering of picked map points.
 */
import { useState } from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import '../../../i18n';
import { useProjectStore } from '../../../store/projectStore';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { stationIndexOf } from '../../../utils/stationSearch';
import type { LineStart } from '../../../utils/newLineStart';
import { LINES, STATIONS } from '../../DataWorkspace/__tests__/dataFixtures';
import { LineStartField, LineStartNote } from '../LineStartField';

const survey = surveyDataFromLegacy(LINES, STATIONS);
const stations = stationIndexOf(survey, LINES);

beforeEach(() => {
  useProjectStore.setState({ project: { lines: LINES } as never, surveyData: survey, stations: STATIONS, config: null });
});

describe('LineStartField', () => {
  it('triggers onPickOnMap immediately from the inline crosshair button and dropdown item', () => {
    const onChange = vi.fn();
    const onPickOnMap = vi.fn();
    render(
      <LineStartField
        value={{ kind: 'station', stationId: 13 }}
        onChange={onChange}
        onPickOnMap={onPickOnMap}
        stations={stations}
        depthIn={2}
        wide={true}
      />,
    );

    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(onPickOnMap).toHaveBeenCalledTimes(1);
    expect(onPickOnMap).toHaveBeenCalledWith({ kind: 'station', stationId: 13 });

    fireEvent.mouseDown(screen.getByTestId('line-start-field'));
    const pickNowOption = screen.getByTestId('line-start-pick-map-option');
    expect(pickNowOption).toHaveTextContent('Pick start on map now...');
    expect(screen.getByTestId('line-start-map')).toHaveTextContent('Place line on map after entering shots...');
    fireEvent.click(pickNowOption);
    expect(onPickOnMap).toHaveBeenCalledTimes(2);
    expect(onChange).not.toHaveBeenCalled();
  });

  it('triggers onPickOnMap with the previous start even after typing cleared controlled value to null', () => {
    const onPickOnMap = vi.fn();
    let currentValue: LineStart | null = { kind: 'station', stationId: 13 };
    function Controlled() {
      const [val, setVal] = useState<LineStart | null>({ kind: 'station', stationId: 13 });
      currentValue = val;
      return (
        <LineStartField
          value={val}
          onChange={setVal}
          onPickOnMap={onPickOnMap}
          stations={stations}
          depthIn={2}
          wide={true}
        />
      );
    }
    render(<Controlled />);

    // Typing clears controlled `value` to null; clicking pick-on-map must still pass `before.current`.
    const startInput = screen.getByTestId('line-start-input');
    fireEvent.change(startInput, { target: { value: 'unknown' } });
    expect(currentValue).toBeNull();
    fireEvent.click(screen.getByTestId('line-start-pick-map'));
    expect(onPickOnMap).toHaveBeenCalledWith({ kind: 'station', stationId: 13 });
  });

  it('restores the previous controlled value when Escape cancels typing', () => {
    function Controlled() {
      const [val, setVal] = useState<LineStart | null>({ kind: 'station', stationId: 13 });
      return (
        <LineStartField
          value={val}
          onChange={setVal}
          onPickOnMap={vi.fn()}
          stations={stations}
          depthIn={2}
          wide={true}
        />
      );
    }
    render(<Controlled />);

    const startInput = screen.getByTestId('line-start-input');
    fireEvent.change(startInput, { target: { value: 'still-unknown' } });
    fireEvent.keyDown(startInput, { key: 'Escape' });
    expect(startInput).toHaveValue('Main / 3');
  });

  it('displays a picked map point in the field and note', () => {
    const point: LineStart = { kind: 'point', position: { x: 12.345, y: -4.5 } };
    render(
      <>
        <LineStartField value={point} onChange={vi.fn()} onPickOnMap={vi.fn()} stations={stations} depthIn={2} wide={true} />
        <LineStartNote start={point} stations={stations} depthIn={2} wide={true} returnsToData={false} />
      </>,
    );

    expect(screen.getByTestId('line-start-input')).toHaveValue('Map point (12.35, -4.50 m)');
    expect(screen.getByTestId('line-start-note')).toHaveTextContent(
      'Starts at (12.35, -4.50 m), joined to nothing. You can move or merge it later.',
    );
  });

  it('disables the inline crosshair button when disabled', () => {
    const onPickOnMap = vi.fn();
    render(
      <LineStartField
        value={null}
        onChange={vi.fn()}
        onPickOnMap={onPickOnMap}
        stations={stations}
        depthIn={undefined}
        wide={true}
        disabled={true}
      />,
    );

    const btn = screen.getByTestId('line-start-pick-map');
    expect(btn).toBeDisabled();
    fireEvent.click(btn);
    expect(onPickOnMap).not.toHaveBeenCalled();
  });
});
