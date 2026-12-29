import { useEffect } from 'react';
import {
  getUiScale,
  refreshUiScale,
  setUiScale,
  UI_SCALE_STEP,
  UI_SCALE_DEFAULT,
} from '../utils/uiScale';

/**
 * Whole-UI zoom via Ctrl+= / Ctrl+- / Ctrl+0, persisted across launches.
 *
 * Uses Tauri's native webview page zoom (correct hit-testing, unlike CSS `zoom`).
 * The map's own `=`/`-` zoom is untouched - those are bound without a modifier,
 * so Ctrl-modified presses fall through to this handler. Requires the
 * `core:webview:allow-set-webview-zoom` capability. The Settings → Display
 * "UI scale" slider drives the same {@link setUiScale}.
 *
 * What actually reaches the webview is the preference capped to the window, so a
 * high scale in a small window cannot shrink the CSS viewport below the layout's
 * floor (#429). That cap is a function of the window size, so it is recomputed on
 * every resize - and releases again, back up to the untouched preference, as soon
 * as the window can carry it.
 */
export function useUiScale(): void {
  useEffect(() => {
    // Restore the saved scale on startup (webview zoom resets to 1 each launch).
    refreshUiScale();

    const onResize = () => refreshUiScale();
    window.addEventListener('resize', onResize);

    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;

      let next: number | null = null;
      if (event.key === '=' || event.key === '+') next = getUiScale() + UI_SCALE_STEP;
      else if (event.key === '-' || event.key === '_') next = getUiScale() - UI_SCALE_STEP;
      else if (event.key === '0') next = UI_SCALE_DEFAULT;
      if (next === null) return;

      event.preventDefault();
      setUiScale(next);
    };

    // Windows WebView2 enables `IsPinchZoomEnabled` (#833) so precision-touchpad
    // pinch gestures reach MapLibre as synthetic `ctrlKey` wheel events. Any
    // `ctrlKey` wheel event outside MapLibre's `.maplibregl-canvas-container`
    // (sidebars, toolbars, dialogs, or wheel-stopping popovers like
    // `LegendCogPopover`) is prevented in capture phase so a child's
    // `stopPropagation()` cannot leak page-scale zoom to WebView2. Events
    // inside `.maplibregl-canvas-container` reach MapLibre untouched first,
    // with the bubble-phase listener as a safety net if unconsumed.
    const onWheelCapture = (event: WheelEvent) => {
      if (!event.ctrlKey) return;
      if (event.target instanceof Element && event.target.closest('.maplibregl-canvas-container')) {
        return;
      }
      event.preventDefault();
    };
    const onWheelBubble = (event: WheelEvent) => {
      if (event.ctrlKey) {
        event.preventDefault();
      }
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('wheel', onWheelCapture, { capture: true, passive: false });
    window.addEventListener('wheel', onWheelBubble, { passive: false });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('wheel', onWheelCapture, { capture: true });
      window.removeEventListener('wheel', onWheelBubble);
      window.removeEventListener('resize', onResize);
    };
  }, []);
}
