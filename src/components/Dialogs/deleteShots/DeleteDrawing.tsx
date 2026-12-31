import type { DeleteDrawing as Drawing, Point } from './deleteDrawingGeometry';
import { DRAWING_HEIGHT, DRAWING_WIDTH } from './deleteDrawingGeometry';

const round = (n: number) => Math.round(n * 10) / 10;
const pathOf = (points: readonly Point[]) => points.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${round(x)} ${round(y)}`).join('');

/** An arrow head at `to`, 5 px long. */
function headOf(from: Point, to: Point): string {
  const angle = Math.atan2(to[1] - from[1], to[0] - from[0]);
  const wing = (turn: number): Point => [to[0] - 5 * Math.cos(angle + turn), to[1] - 5 * Math.sin(angle + turn)];
  return pathOf([wing(0.5), to, wing(-0.5)]);
}

/**
 * The sketch of one delete choice (`deleteDrawingGeometry.ts`), on the map's own
 * background, where the line colours were picked to read. Hidden from screen
 * readers: the rows under it say what it shows.
 */
export function DeleteDrawing({ drawing, testId }: { drawing: Drawing; testId: string }) {
  return (
    <svg
      viewBox={`0 0 ${DRAWING_WIDTH} ${DRAWING_HEIGHT}`}
      className="block w-full h-auto rounded"
      style={{ background: 'var(--cc-map-background)' }}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      data-testid={testId}
    >
      {drawing.ghosts.map((path, i) => (
        <path key={`ghost-${i}`} d={pathOf(path.points)} stroke={path.color} strokeWidth={1.5} strokeDasharray="1.5 4" opacity={0.6} data-part="ghost" />
      ))}
      {drawing.ghostStations.map(({ at, color }, i) => (
        <circle key={`was-${i}`} cx={round(at[0])} cy={round(at[1])} r={3} stroke={color} strokeWidth={1.2} opacity={0.7} data-part="ghost-station" />
      ))}
      {drawing.stubs.map((path, i) => (
        <path key={`stub-${i}`} d={pathOf(path.points)} stroke={path.color} strokeWidth={2} strokeDasharray="5 4" opacity={0.5} data-part="stub" />
      ))}
      {drawing.paths.map((path, i) => (
        <path key={`path-${i}`} d={pathOf(path.points)} stroke={path.color} strokeWidth={2.2} data-part="line" />
      ))}
      {drawing.stations.map(({ at, color }, i) => (
        <circle key={`station-${i}`} cx={round(at[0])} cy={round(at[1])} r={3.2} fill={color} data-part="station" />
      ))}
      {drawing.arrows.map(({ from, to }, i) => (
        <path key={`arrow-${i}`} d={pathOf([from, to]) + headOf(from, to)} stroke="var(--cc-warning-text)" strokeWidth={1.5} data-part="arrow" />
      ))}
      {drawing.labels.map((label, i) => (
        <text
          key={`label-${i}`}
          x={round(label.x)}
          y={round(label.y)}
          textAnchor={label.anchor}
          fontSize={11}
          fill={label.color ?? (label.muted ? 'var(--cc-text-secondary)' : 'var(--cc-text-primary)')}
          stroke="var(--cc-map-background)"
          strokeWidth={3}
          paintOrder="stroke"
        >
          {label.text}
        </text>
      ))}
    </svg>
  );
}
