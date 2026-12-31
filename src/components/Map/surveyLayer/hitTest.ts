/**
 * Parametric position of (px,py) projected onto the segment (x1,y1)-(x2,y2),
 * clamped to [0,1] (0 = first endpoint, 1 = second). A degenerate (zero-length)
 * segment returns 0. Used both for hit distance and to locate the fractional
 * point on a shot when the ruler snaps to a shot (#26).
 */
export function projectParamOnSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const C = x2 - x1;
  const D = y2 - y1;
  const lenSq = C * C + D * D;
  if (lenSq === 0) return 0;
  const t = ((px - x1) * C + (py - y1) * D) / lenSq;
  return t < 0 ? 0 : t > 1 ? 1 : t;
}

export function distanceToLineSegment(
  px: number,
  py: number,
  x1: number,
  y1: number,
  x2: number,
  y2: number
): number {
  const t = projectParamOnSegment(px, py, x1, y1, x2, y2);
  const xx = x1 + t * (x2 - x1);
  const yy = y1 + t * (y2 - y1);
  return Math.sqrt((px - xx) ** 2 + (py - yy) ** 2);
}

