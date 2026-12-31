import { themeTokens } from '../theme/tokens';
import type { DisplayConfig, LineColorsConfig } from './ipc.generated';
import { defaultConfig } from './ipc/defaultConfig';

export { defaultConfig };

export type {
  LengthUnit,
  AngleUnit,
  DecimalPrecision,
  ShortcutFeedback,
  ThemeMode,
  ColorTheme,
  AppearanceConfig,
  ImportConfig,
  OverlapMode,
  Config,
  GeneralConfig,
  UnitsConfig,
  DisplayConfig,
  LineColorsConfig,
  GpsOrigin,
  StationConfig,
  ShotConfig,
  MapSnapConfig,
  MapAnimationConfig,
  DebugConfig,
  MapDebugConfig,
  MapConfig,
  MapControlsConfig,
  ValidationConfig,
  ClosureAdjustmentConfig,
  PlacementSuggestionConfig,
  ExportConfig,
  LoggingConfig,
  ShortcutsConfig,
  PanelsConfig,
  CacheConfig,
  GlobalViewConfig,
  SyntacticHighlightingConfig,
  SyntacticHighlightLevel,
  SyntacticHighlightPreset,
} from './ipc.generated';

/**
 * Light-theme display defaults. Used when "Reset to defaults" is triggered
 * while a light-CANVAS theme is active. Colors are chosen for visibility on
 * the light map canvas (`--cc-map-background`), which is what they are drawn on.
 */
export const lightDisplayDefaults: DisplayConfig = {
  grid_color: '#c1a07a',
  grid_spacing: 10,
  font_size: 12,
  font_color: themeTokens.light['--cc-text-primary'],
};

/**
 * Light-theme line color palette. Darker/more saturated colors that are
 * visually distinct on light backgrounds. Every entry must clear 3:1 against the
 * light canvas (`#faf7f2`); the guard in `__tests__/config.test.ts` measures it.
 */
export const lightLineColorDefaults: LineColorsConfig = {
  palette: [
    '#1a8a7d',
    '#c0392b',
    '#2e7d6e',
    '#b94a4a',
    '#6b4fa0',
    '#c4587a',
    '#2f7d9e',
    // #357 item 9: was `#c7873a`, which measured 2.83:1 on `#faf7f2` - the one
    // entry of this "light" palette that was itself below the floor. Same hue,
    // darker: 4.14:1.
    '#a86a1e',
  ],
};

/**
 * Themes whose MAP CANVAS is light, so map-drawn defaults must be dark ink.
 *
 * Keyed on `--cc-map-background`, NOT on the chrome: `solarized_light` and
 * `catppuccin_latte` are chrome-only light themes that deliberately leave the
 * map-visualization tokens unset (see `mapVizTokenNames`), so their canvas is
 * `:root`'s dark `#1a1a2e` and the DARK defaults are the correct ones for them.
 * Treating them as light handed them `#6b4fa0` at 2.64:1 on that dark canvas.
 * `mapCanvasFor` below derives the same split from the tokens, and the test
 * "light-canvas themes are exactly the ones with a light map background" pins
 * this set against it so the two cannot drift.
 */
const LIGHT_CANVAS_THEMES = new Set(['light', 'kaleido_eink']);

/**
 * The map canvas a theme actually paints on. Chrome-only themes inherit `:root`'s
 * dark canvas because they declare no `--cc-map-background` of their own.
 */
export function mapCanvasFor(resolvedTheme: string): string {
  const tokens = (themeTokens as Record<string, Record<string, string> | undefined>)[resolvedTheme];
  return tokens?.['--cc-map-background'] ?? themeTokens.dark['--cc-map-background'];
}

/**
 * Get theme-appropriate display defaults.
 * Returns light-theme defaults for light-CANVAS themes, dark defaults otherwise.
 */
export function getThemedDisplayDefaults(resolvedTheme: string): DisplayConfig {
  if (LIGHT_CANVAS_THEMES.has(resolvedTheme)) {
    return { ...lightDisplayDefaults };
  }
  return { ...defaultConfig.display };
}

/**
 * Get theme-appropriate line color defaults.
 * Returns light-theme palette for light-CANVAS themes, dark palette otherwise.
 */
export function getThemedLineColorDefaults(resolvedTheme: string): LineColorsConfig {
  if (LIGHT_CANVAS_THEMES.has(resolvedTheme)) {
    return { palette: [...lightLineColorDefaults.palette] };
  }
  return { palette: [...defaultConfig.line_colors.palette] };
}
