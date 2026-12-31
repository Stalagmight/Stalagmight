import { relativeLuminance } from '../utils/colors';

/**
 * WCAG contrast ratio between two colors, 1:1 (identical) to 21:1
 * (black/white).
 */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [relativeLuminance(a), relativeLuminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
