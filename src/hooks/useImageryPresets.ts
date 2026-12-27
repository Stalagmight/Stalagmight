import { useEffect, useState } from 'react';
import { invokeIpc } from '../utils/ipc';
import type { ImageryPresetInfo } from '../types/tile';

/**
 * The known imagery services a user can add with their own key (Mapbox,
 * TomTom, Esri), as the backend defines them (`imagery_services.rs`). They are
 * compiled in, so one answer serves the session.
 */
let presetsRequest: Promise<ImageryPresetInfo[]> | null = null;
let presetsValue: ImageryPresetInfo[] | null = null;

export function loadImageryPresets(): Promise<ImageryPresetInfo[]> {
  if (!presetsRequest) {
    presetsRequest = invokeIpc<ImageryPresetInfo[]>('get_imagery_presets', undefined, {
      purpose: 'list the imagery services a key can be added for',
    })
      .then((value) => {
        presetsValue = value;
        return value;
      })
      .catch((error) => {
        // Asked again on the next mount: a failed call says nothing about
        // which services exist.
        presetsRequest = null;
        throw error;
      });
  }
  return presetsRequest;
}

/** Test seam: forget the session's answer. */
export function resetImageryPresets(): void {
  presetsRequest = null;
  presetsValue = null;
}

/** The presets, or `null` until the backend has answered (or when it failed). */
export function useImageryPresets(): ImageryPresetInfo[] | null {
  const [presets, setPresets] = useState<ImageryPresetInfo[] | null>(presetsValue);
  useEffect(() => {
    if (presetsValue) {
      setPresets(presetsValue);
      return;
    }
    let active = true;
    loadImageryPresets()
      .then((value) => {
        if (active) setPresets(value);
      })
      .catch((error) => {
        console.error('[useImageryPresets] Failed to load imagery presets:', error);
      });
    return () => {
      active = false;
    };
  }, []);
  return presets;
}
