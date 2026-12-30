import { useMemo } from 'react';
import { useTranslation } from 'react-i18next';
import { useIdentityLabels } from '../../../hooks/useIdentityLabels';
import { useProjectStore } from '../../../store/projectStore';
import { useUIStore } from '../../../store/uiStore';
import type { StationRef } from '../../../types/project';
import { lineShotCount } from '../../../types/survey-data';
import { splitSecondHalfColor } from '../../../utils/colors';
import { findLineById, findStation } from '../../../utils/findStation';
import { stationGlobalIndexOf } from '../../../utils/stationIdentity';
import { getThemeColor } from '../../../utils/themeColors';
import { deleteDrawing, type DeleteDrawing } from './deleteDrawingGeometry';
import type { DeleteChoice, DeleteOutcomes, DeleteTarget } from './deleteOutcome';

/** A station's `[x, y, z]` in the open project (metres east, north, down). */
export function useStationAt(): (ref: StationRef) => readonly [number, number, number] | null {
  const surveyData = useProjectStore((s) => s.surveyData);
  const stations = useProjectStore((s) => s.stations);
  return useMemo(
    () => (ref: StationRef) => {
      if (surveyData) {
        const g = stationGlobalIndexOf(surveyData, ref);
        if (g === null) return null;
        const [x, y, z] = surveyData.stationCoords.subarray(3 * g, 3 * g + 3);
        return [x!, y!, z!];
      }
      const at = findStation(stations, ref.line_id, ref.station_index)?.coordinates;
      return at ? [at.x, at.y, at.z] : null;
    },
    [surveyData, stations],
  );
}

/** The sketches of both choices of deleting `target`, from the open project
 *  as it is drawn on the map and the backend's outcomes. */
export function useDeleteDrawings(
  target: DeleteTarget | null,
  outcomes: DeleteOutcomes,
  metres: (value: number) => string,
): Partial<Record<DeleteChoice, DeleteDrawing | null>> {
  const { t } = useTranslation();
  const labels = useIdentityLabels();
  const lines = useProjectStore((s) => s.project?.lines);
  const theme = useUIStore((s) => s.resolvedTheme);
  const at = useStationAt();
  const { shift, split } = outcomes;
  return useMemo(() => {
    if (!target) return {};
    const colorOf = (lineId: number) => findLineById(lines, lineId)?.color ?? getThemeColor('--cc-station-default');
    const slot = (index: number) => ({ line_id: target.lineId, station_index: index });
    const input = {
      target,
      outcomes: { ...(shift ? { shift } : {}), ...(split ? { split } : {}) },
      at: (ref: StationRef) => {
        const p = at(ref);
        return p && ([p[0], p[1]] as const);
      },
      name: labels.stationPill,
      others: (ref: StationRef) => labels.stationSlots(ref).filter((s) => s.line_id !== ref.line_id),
      shotsOf: (lineId: number) => {
        const line = findLineById(lines, lineId);
        return line ? lineShotCount(line) : 0;
      },
      lineName: labels.lineName,
      colorOf,
      secondColor: splitSecondHalfColor(lines, colorOf(target.lineId), theme),
      gapText: (width: number) => t('dialogs.deleteShots.gap', { width: metres(width) }),
      gapDepth: Math.abs((at(slot(target.end + 1))?.[2] ?? 0) - (at(slot(target.start))?.[2] ?? 0)),
    };
    return { shift: deleteDrawing(input, 'shift'), split: deleteDrawing(input, 'split') };
  }, [target, shift, split, lines, theme, at, labels, metres, t]);
}
