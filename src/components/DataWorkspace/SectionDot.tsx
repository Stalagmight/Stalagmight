/** A Section's colour dot; an empty dashed ring for the unassigned lines. */
export function SectionDot({ color }: { color?: string | undefined }) {
  return (
    <span
      aria-hidden
      className={`h-2 w-2 shrink-0 rounded-full ${color ? '' : 'border border-dashed border-current'}`}
      style={{ backgroundColor: color }}
    />
  );
}
