/**
 * The Plan panel's type-to-search origin and endpoint fields: the keyboard
 * path to the pins a map click or the station menu sets. Every case drives
 * the field with keys only (no pointer), and the pick must land through the
 * store setter the station's Plan menu and a map click both reach
 * (`applyGasPlanClick` in useMapTools). Only Enter or a row click picks.
 *
 * Injections: removing either `PlanStationField` from GasPlanPanel fails its
 * cases (no field); handing the endpoint field `setOrigin` fails the endpoint
 * cases; dropping `blurOnIdleEscape` fails the second-Escape case; turning
 * `settleOnBlur` back on fails both leaving-the-field cases.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen } from '@testing-library/react';

vi.mock('../DivePlanBar', () => ({ DivePlanBar: () => null }));

import '../../../i18n';
import { GasPlanPanel } from '../GasPlanPanel';
import { useGasPlanStore } from '../../../store/gasPlanStore';
import { useProjectStore } from '../../../store/projectStore';
import { defaultConfig, type Config } from '../../../types/config';
import { surveyDataFromLegacy } from '../../../types/survey-data';
import { stationById, stationIndexOf } from '../../../utils/stationSearch';
import { LINES, STATIONS, makeProject, ref } from '../../DataWorkspace/__tests__/dataFixtures';

const survey = surveyDataFromLegacy(LINES, STATIONS);
const index = stationIndexOf(survey, LINES);
/** The real setters, put back after a case swaps in spies. */
const { setOrigin, setEndpoint } = useGasPlanStore.getState();

beforeEach(() => {
  useGasPlanStore.setState({
    setOrigin,
    setEndpoint,
    originChosen: true,
    originPickArmed: false,
    origin: null,
    endpoint: null,
    waypoints: [],
    markedPoints: [],
    cylinders: [],
    gasConfig: structuredClone(defaultConfig.gas),
    reachField: null,
    stageDropOverrides: [],
    hydrated: true,
  });
  useProjectStore.setState({
    config: structuredClone(defaultConfig) as Config,
    project: makeProject(),
    surveyData: survey,
    stations: STATIONS,
  });
});

const input = (prefix: string) => screen.getByTestId(`${prefix}-input`) as HTMLInputElement;

function typeAndEnter(prefix: string, text: string) {
  const field = input(prefix);
  field.focus();
  fireEvent.change(field, { target: { value: text } });
  fireEvent.keyDown(field, { key: 'Enter' });
}

describe('Plan endpoint search', () => {
  it('sets the endpoint through the map click setter when Enter takes the station the text names', () => {
    const endpointSpy = vi.fn();
    const originSpy = vi.fn();
    useGasPlanStore.setState({ setEndpoint: endpointSpy, setOrigin: originSpy });
    render(<GasPlanPanel />);

    typeAndEnter('gas-endpoint-search', 'Main / 3');

    expect(endpointSpy).toHaveBeenCalledTimes(1);
    expect(endpointSpy).toHaveBeenCalledWith(ref(1, 3));
    expect(originSpy).not.toHaveBeenCalled();
  });

  it('walks the matches with the arrow keys and commits the highlighted one', () => {
    render(<GasPlanPanel />);
    const field = input('gas-endpoint-search');
    field.focus();
    fireEvent.change(field, { target: { value: 'Main' } });
    fireEvent.keyDown(field, { key: 'ArrowDown' });
    fireEvent.keyDown(field, { key: 'ArrowDown' });

    // Two steps down is the SECOND row, not merely some row.
    const options = screen.getAllByRole('option');
    expect(options.length).toBeGreaterThan(2);
    const second = options[1]!;
    expect(field).toHaveAttribute('aria-activedescendant', second.id);
    expect(second).toHaveAttribute('aria-selected', 'true');
    const stationId = Number(second.dataset.testid!.replace('gas-endpoint-search-station-', ''));
    const expected = stationById(index, stationId)!.ref;

    fireEvent.keyDown(field, { key: 'Enter' });

    expect(useGasPlanStore.getState().endpoint).toEqual(expected);
    expect(screen.queryByTestId('gas-endpoint-search-list')).toBeNull();
    // The field empties again; the readout beside it names the pick.
    expect(field).toHaveValue('');
    expect(document.activeElement).toBe(field);
  });

  it('closes the list on the first Escape and leaves the field on the second, changing no pin', () => {
    useGasPlanStore.setState({ endpoint: ref(2, 1) });
    render(<GasPlanPanel />);
    const field = input('gas-endpoint-search');
    field.focus();
    fireEvent.change(field, { target: { value: 'Branch' } });
    expect(screen.getByTestId('gas-endpoint-search-list')).toBeInTheDocument();

    fireEvent.keyDown(field, { key: 'Escape' });
    expect(screen.queryByTestId('gas-endpoint-search-list')).toBeNull();
    expect(field).toHaveValue('');
    expect(document.activeElement).toBe(field);

    fireEvent.keyDown(field, { key: 'Escape' });
    expect(document.activeElement).not.toBe(field);
    expect(useGasPlanStore.getState().endpoint).toEqual(ref(2, 1));
  });

  it('leaving the field moves no pin, even when the text names one station outright', () => {
    const endpointSpy = vi.fn();
    const originSpy = vi.fn();
    useGasPlanStore.setState({ setEndpoint: endpointSpy, setOrigin: originSpy });
    render(<GasPlanPanel />);
    const field = input('gas-endpoint-search');
    field.focus();
    fireEvent.change(field, { target: { value: 'Main / 3' } });

    act(() => field.blur());

    expect(endpointSpy).not.toHaveBeenCalled();
    expect(originSpy).not.toHaveBeenCalled();
    expect(field).toHaveValue('');
  });

  it('leaving the field after an ambiguous name leaves no problem line behind', () => {
    render(<GasPlanPanel />);
    const field = input('gas-endpoint-search');
    field.focus();
    fireEvent.change(field, { target: { value: 'Main' } });

    act(() => field.blur());

    expect(screen.queryByTestId('gas-endpoint-search-problem')).toBeNull();
    expect(field).toHaveAttribute('aria-invalid', 'false');
    expect(field).toHaveValue('');
  });

  it('names its purpose to assistive tech', () => {
    render(<GasPlanPanel />);
    expect(screen.getByRole('combobox', { name: 'Set endpoint' })).toBe(input('gas-endpoint-search'));
    expect(screen.getByRole('combobox', { name: 'Set origin' })).toBe(input('gas-origin-search'));
  });
});

describe('Plan origin search', () => {
  it('sets the origin through the origin setter, not the endpoint one', () => {
    const endpointSpy = vi.fn();
    const originSpy = vi.fn();
    useGasPlanStore.setState({ setEndpoint: endpointSpy, setOrigin: originSpy });
    render(<GasPlanPanel />);

    typeAndEnter('gas-origin-search', 'Main / 3');

    expect(originSpy).toHaveBeenCalledTimes(1);
    expect(originSpy).toHaveBeenCalledWith(ref(1, 3));
    expect(endpointSpy).not.toHaveBeenCalled();
  });

  it('lands the origin and disarms an armed map pick, as a map click would', () => {
    useGasPlanStore.setState({ originPickArmed: true });
    render(<GasPlanPanel />);

    typeAndEnter('gas-origin-search', 'Main / 3');

    const gas = useGasPlanStore.getState();
    expect(gas.origin).toEqual(ref(1, 3));
    expect(gas.originPickArmed).toBe(false);
    expect(gas.endpoint).toBeNull();
    expect(screen.getByTestId('gas-origin-readout')).toHaveTextContent('Main / 3');
  });
});
