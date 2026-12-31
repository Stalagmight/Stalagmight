import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { useProjectStore } from '../../store/projectStore';
import type { StationRef } from '../../types/project';
import { stationIndexOf } from '../../utils/stationSearch';
import { StationCombobox } from '../common/StationCombobox';

/** Narrower than New Line's list: no depth column, and the panel sits by the map's edge. */
const LIST_MIN_WIDTH = 300;

/**
 * A Plan panel field that sets one route pin (the origin or the endpoint) by
 * typing the station's name - the keyboard and screen-reader way to do what a
 * map click or the station's right-click menu does. It always starts empty: the
 * readout beside it already names the current pin, and a pick hands the ref to
 * the same store setter the station's Plan menu calls.
 */
export function PlanStationField({
  label,
  testIdPrefix,
  onPick,
}: {
  label: string;
  testIdPrefix: string;
  onPick: (ref: StationRef) => void;
}) {
  const { surveyData, lines } = useProjectStore(
    useShallow((s) => ({ surveyData: s.surveyData, lines: s.project?.lines })),
  );
  const stations = useMemo(
    () => (surveyData && surveyData.stationCount > 0 ? stationIndexOf(surveyData, lines) : null),
    [surveyData, lines],
  );
  return (
    <StationCombobox
      label={label}
      labelClassName="block text-xs opacity-70 mb-0.5"
      testIdPrefix={testIdPrefix}
      messages="gasPanel.stationSearch"
      stations={stations}
      shown=""
      onPick={(station) => onPick(station.ref)}
      listMinWidth={LIST_MIN_WIDTH}
      blurOnIdleEscape
      // A pin moves only on Enter or a click on a row: Tab, a click on Reset or
      // on the map must not move it on the way out.
      settleOnBlur={false}
      disabled={!stations}
    />
  );
}
