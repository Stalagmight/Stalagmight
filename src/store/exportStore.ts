import { create } from 'zustand';
import type { ExportImageOptions, ImageFormat } from '../types/commands';
import type { ExportConfig } from '../types/config';

export type ExportType = 'data' | 'image';
export type DataFormat = 'csv' | 'json' | 'tml';

/**
 * The shipped image-export options. Mirrors the backend `ExportImageOptions::default`
 * (PNG / 300 DPI / threshold 2 / labels on) with colors off - coloring is
 * opt-in and raster-only (SVG stays monochrome). Station ID and name labels are opt-in too.
 * Settings > Export replaces some of them: start an export from
 * `imageDefaults` in the store, not from this.
 */
export const DEFAULT_IMAGE_OPTIONS: ExportImageOptions = {
  format: 'png',
  dpi: 300,
  branching_threshold: 2,
  show_penetration_labels: true,
  color_mode: 'none',
  // `depth_shallow` / `depth_deep` are deliberately absent: they are optional on
  // the generated type and are stamped per call by `withThemeDepthRamp`, which
  // reads the live theme tokens. A default here would be a second source of
  // truth for the ramp and would be the stale one.
  show_station_labels: false,
  // Station names instead of IDs; exclusive with the IDs (setStationLabelOption).
  show_station_names: false,
  show_line_names: false,
  show_station_comments: false,
  show_shot_comments: false,
  show_shot_data: false,
};

/** The image options Settings > Export decides. */
const SETTINGS_OPTIONS = ['format', 'dpi', 'show_penetration_labels'] as const;
type SettingsOption = (typeof SETTINGS_OPTIONS)[number];

const IMAGE_FORMATS: readonly ImageFormat[] = ['png', 'svg', 'pdf'];

/** What an image export starts with under these settings. */
function imageDefaultsFrom(settings: ExportConfig): ExportImageOptions {
  return {
    ...DEFAULT_IMAGE_OPTIONS,
    format: IMAGE_FORMATS.find((f) => f === settings.default_image_format) ?? DEFAULT_IMAGE_OPTIONS.format,
    dpi: settings.default_dpi,
    show_penetration_labels: settings.default_include_labels,
  };
}

/**
 * Shared Export-mode UI state. Lets the inline `ExportControls` in the Export
 * workspace-mode panel and the large WYSIWYG preview in the map area read/write
 * the same options. The modal Export dialog keeps its OWN local state instead
 * (so it always opens on the data/CSV default its e2e suite asserts) and takes
 * only `imageDefaults` from here.
 *
 * Defaults to the image type because Export mode is map-centric: entering it
 * should immediately show the map preview.
 *
 * ## It is per-PROJECT state, and so it resets on a project transition
 *
 * This store outlives the project the options were chosen for: nothing in
 * `loadProject`, `createProject` or `closeProject` used to touch it, and
 * `setAppMode` explicitly does not either. So a 600-DPI PNG framed for one
 * survey stayed selected when the next one opened, and the Export-mode preview
 * rendered a different cave at settings nobody chose for it. `reset` is called
 * from `uiStore.applyDisplaySettings` (the load/create funnel, beside
 * `useGasPlanStore.getState().reset()` and for the same reason) and from
 * `projectStore`'s `clearOpenProjectState` (close and delete).
 *
 * NOT from `speleoTreeReplacement.ts`, the third transition funnel, and the
 * asymmetry with the gas store there is deliberate: that path swaps the survey
 * tree of the project that is already open, and a gas plan has to reset because
 * it points at stations that no longer exist. An export option points at
 * nothing - it is a rendering choice about whatever is open - so resetting it
 * there would discard the user's framing for no reason.
 */
interface ExportState {
  exportType: ExportType;
  dataFormat: DataFormat;
  imageOptions: ExportImageOptions;
  /** What an image export starts with: the shipped options under Settings > Export. */
  imageDefaults: ExportImageOptions;
  /** The options Settings > Export decides that were changed for the open project. */
  chosenOptions: ReadonlySet<SettingsOption>;
  setExportType: (t: ExportType) => void;
  setDataFormat: (f: DataFormat) => void;
  setImageOptions: (o: ExportImageOptions) => void;
  /**
   * Take the saved Settings > Export values. The options in use follow them,
   * except the ones in `chosenOptions`.
   */
  applySettings: (settings: ExportConfig) => void;
  /** Back to `imageDefaults`. Called on every project transition - see above. */
  reset: () => void;
}

/**
 * The value slice, as a factory rather than a frozen object.
 *
 * `imageOptions` is replaced wholesale by `setImageOptions`, never mutated, so a
 * shared constant would be safe today - but `reset` is the one caller that
 * exists to un-do a user's edits, and having it hand back a fresh object is the
 * difference between a rule and a coincidence of the setters' current shape.
 * Mirrors `gasPlanStore.ts`'s `initialState()`, which `reset` there also spreads.
 */
const initialState = (
  imageDefaults: ExportImageOptions,
): Pick<ExportState, 'exportType' | 'dataFormat' | 'imageOptions' | 'chosenOptions'> => ({
  exportType: 'image',
  dataFormat: 'csv',
  imageOptions: { ...imageDefaults },
  chosenOptions: new Set(),
});

export const useExportStore = create<ExportState>((set) => ({
  ...initialState(DEFAULT_IMAGE_OPTIONS),
  imageDefaults: DEFAULT_IMAGE_OPTIONS,
  setExportType: (exportType) => set({ exportType }),
  setDataFormat: (dataFormat) => set({ dataFormat }),
  setImageOptions: (imageOptions) =>
    set((s) => ({
      imageOptions,
      chosenOptions: new Set([
        ...s.chosenOptions,
        ...SETTINGS_OPTIONS.filter((key) => imageOptions[key] !== s.imageOptions[key]),
      ]),
    })),
  applySettings: (settings) =>
    set((s) => {
      const imageDefaults = imageDefaultsFrom(settings);
      // Every saved setting re-reads the whole config. Keep the same objects when
      // none of these moved, or the preview would render again for nothing.
      if (SETTINGS_OPTIONS.every((key) => imageDefaults[key] === s.imageDefaults[key])) return s;
      const follow = <K extends SettingsOption>(key: K): ExportImageOptions[K] =>
        s.chosenOptions.has(key) ? s.imageOptions[key] : imageDefaults[key];
      return {
        imageDefaults,
        imageOptions: {
          ...s.imageOptions,
          format: follow('format'),
          dpi: follow('dpi'),
          show_penetration_labels: follow('show_penetration_labels'),
        },
      };
    }),
  reset: () => set((s) => initialState(s.imageDefaults)),
}));
