/**
 * Recover the shortest decimal number that rounds to the same IEEE 754 float32
 * (`55.849998474121094` -> `55.85`, `8.300000190734863` -> `8.3`).
 *
 * The binary survey SoA (`SurveyData`) packs shot measurements into `Float32Array`
 * slots to keep memory compact for large caves. Without this recovery step,
 * formatting `55.85` at 1 decimal place produces `55.8` (instead of `55.9`), and
 * editing an unrelated field in a shot dialog can write the quantized float32 noise
 * back to the `f64` `.stalx` file. Non-finite values (`NaN`, `Infinity`) pass
 * through unchanged.
 */
export function f32(v: number): number {
  if (!Number.isFinite(v)) return v;
  for (let p = 1; p <= 9; p++) {
    const n = Number(v.toPrecision(p));
    if (Math.fround(n) === v) return n;
  }
  return v;
}
