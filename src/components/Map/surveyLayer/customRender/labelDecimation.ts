/**
 * Zoom-band label decimation planning (#customRender labels).
 *
 * The stock shot- and station-label layers thin labels by a zoom-banded
 * `['%', ['get', 'index' | 'globalOrdinal'], N]` filter (SurveyLayer.tsx), with
 * the station layer additionally always showing the first station of each
 * line (`isFirstInLine`). Line names and comments are NOT decimated.
 *
 * REVEAL-ZOOM REWORK (deliberate stock-parity break): the stock bands are
 * `5 -> 2 -> 1`, which are NON-NESTED - `{index % 5 == 0}` is NOT a subset of
 * `{index % 2 == 0}` (index 5, 15, 25 ... are kept at z15 but vanish at z16),
 * so the visible set is not monotone in zoom. That non-monotonicity is part of
 * the user's "labels disappear when I zoom in" complaint. We replace the bands
 * with the NESTED power-of-two chain `4 -> 2 -> 1`: `{o % 4 == 0}` ⊆
 * `{o % 2 == 0}` ⊆ `{all}`, so once a label passes decimation it never fails at
 * a higher zoom. 4 is the nested modulus closest to the stock 5 (density 0.25 vs
 * 0.2; the next nested step, 8, would be far too sparse at 0.125).
 *
 * Instead of a per-frame `mod(ordinal, N)` in the shader, decimation is folded
 * into the per-label REVEAL ZOOM (`labelReveal.ts`): {@link decimationAdmitZoom}
 * is the minimum zoom at which a label passes the nested filter, and the reveal
 * pass takes the max of it and the collision-clearance zoom. The shader then
 * only compares the live zoom against the baked `a_reveal_zoom` - one float, no
 * modulus, monotone by construction. See §5/§6 of the design.
 */
import { LABEL_KIND, type LabelKind } from './labelShaders';

/** Zoom at/above which the MID decimation band starts (`% 2`), matching the
 *  stock `[16, 18)` boundary. */
export const DECIM_BAND_MID_ZOOM = 16;
/** Zoom at/above which the FINE band starts (`% 1` = show all), matching the
 *  stock `>= 18` boundary. */
export const DECIM_BAND_FINE_ZOOM = 18;

/** Whether a kind is decimated at all (only shot + station labels are). */
export function kindDecimates(kind: LabelKind): boolean {
  return kind === LABEL_KIND.SHOT_LABEL || kind === LABEL_KIND.STATION_LABEL;
}

/**
 * Nested-decimation TIER of an ordinal (coarser tier = smaller number = appears
 * at a lower zoom):
 *   - tier 0: `o % 4 == 0` -> present from the coarse band (the kind's minzoom)
 *   - tier 1: `o % 2 == 0` (but not `% 4`) -> appears at the mid band (z16)
 *   - tier 2: odd -> appears only at the fine band (z18)
 * The tier is monotone in zoom because the moduli are nested. Used both as the
 * decimation-admission floor ({@link decimationAdmitZoom}) and as the PRIMARY
 * zoom-independent collision-priority key (coarser tier placed first), so a
 * finer-tier label can never evict a coarser one it arrives after.
 */
export function decimationTier(ordinal: number): 0 | 1 | 2 {
  if (ordinal % 4 === 0) return 0;
  if (ordinal % 2 === 0) return 1;
  return 2;
}

/**
 * The minimum zoom at which a label passes decimation - the floor of its reveal
 * zoom (`labelReveal.ts` takes `max(admitZoom, collisionClearanceZoom)`). A
 * first-in-line station label and every non-decimating kind (line names,
 * comments) are admitted at the kind's `minzoom`; otherwise the nested tier sets
 * the band edge: tier 0 -> minzoom, tier 1 -> z16, tier 2 -> z18. Monotone by
 * construction: a higher tier only ever RAISES the floor, never lowers it, so
 * once admitted a label stays admitted at every higher zoom.
 */
export function decimationAdmitZoom(
  kind: LabelKind,
  ordinal: number,
  firstInLine: boolean,
  minzoom: number,
): number {
  if (firstInLine || !kindDecimates(kind)) return minzoom;
  switch (decimationTier(ordinal)) {
    case 0:
      return minzoom;
    case 1:
      return Math.max(minzoom, DECIM_BAND_MID_ZOOM);
    default:
      return Math.max(minzoom, DECIM_BAND_FINE_ZOOM);
  }
}

