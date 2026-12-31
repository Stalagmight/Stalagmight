/** The shortest a band may be drawn, in CSS pixels, on a level shot. */
export const MIN_BAND_PX = 12;

/**
 * Length in meters of one band of the ruler's scale bar: the shortest of
 * 1, 2, 5, 10, 20, 50, ... that still draws at least {@link MIN_BAND_PX} long
 * at `pxPerMeter` CSS pixels per meter.
 */
export function rulerBandMeters(pxPerMeter: number): number {
  const shortest = MIN_BAND_PX / pxPerMeter;
  if (!Number.isFinite(shortest) || shortest <= 1) return 1;
  // The tolerance keeps a step that fits exactly from rounding up to the next.
  const fits = (step: number): boolean => step >= shortest * (1 - 1e-6);
  let decade = 1;
  while (!fits(decade * 10)) decade *= 10;
  return [1, 2, 5, 10].map((m) => m * decade).find(fits)!;
}
