import type { Line, Shot } from '../../types/project';
import { isVirtualKind, lineShotCount, shotKindFromFlags, type LineMetadata, type SurveyData } from '../../types/survey-data';
import { countsTowardLength } from '../../utils/shotKind';

/** Jump shots count towards surveyed length. The virtual shot tally includes
 * both Jumps and References, but only References contribute to the excluded length. */
export function lineMeasurements(line: Line, meta: LineMetadata | undefined, data: SurveyData | null) {
  let length = 0;
  let lengthShotCount = 0;
  let referenceCount = 0;
  let referenceLength = 0;
  const add = (kind: Shot['kind'], meters: number) => {
    if (countsTowardLength(kind)) {
      length += meters;
      lengthShotCount++;
    } else referenceLength += meters;
    if (isVirtualKind(kind)) referenceCount++;
  };
  if (meta && data) {
    const end = meta.shotOffset + meta.shotCount;
    for (let i = meta.shotOffset; i < end; i++) add(shotKindFromFlags(data.shotFlags[i]!), data.shotLength[i]!);
  } else {
    for (const shot of line.shots) add(shot.kind, shot.length);
  }
  const shotCount = lineShotCount(meta && data ? meta : line);
  return { length, shotCount, lengthShotCount, referenceCount, referenceLength };
}
