import { useMemo } from 'react';
import { useProjectStore } from '../../store/projectStore';
import { findLineById, findShotGlobalIndex } from '../../types/survey-index';
import { getShot, type SurveyData } from '../../types/survey-data';
import type { Line, Shot } from '../../types/project';
import { lazyShotCredits } from '../../utils/projectPeople';

export interface DetailShot {
  shot: Shot;
  shotIndex: number;
}

/** One selected shot with its position and survey credit. Legacy projects
 * can have only the eager array while the survey data is being loaded. */
export function detailShot(line: Line, id: number, data: SurveyData | null): DetailShot | undefined {
  const meta = findLineById(data?.lines, line.id);
  if (meta && data) {
    const g = findShotGlobalIndex(data, line.id, id);
    if (g === null) return undefined;
    const shotIndex = g - meta.shotOffset;
    const at = lazyShotCredits(line);
    if (!at) {
      const shot = line.shots[shotIndex];
      return shot?.id === id ? { shotIndex, shot } : undefined;
    }
    const shot = getShot(data, g);
    const credit = at(shotIndex);
    if (credit) shot.credit = credit;
    return { shot, shotIndex };
  }
  const shotIndex = line.shots.findIndex((shot) => shot.id === id);
  return shotIndex < 0 ? undefined : { shotIndex, shot: line.shots[shotIndex]! };
}

export function useDetailShot(line: Line | undefined, id: number | undefined) {
  const data = useProjectStore((s) => s.surveyData);
  return useMemo(() => line && id !== undefined ? detailShot(line, id, data) : undefined, [line, id, data]);
}
