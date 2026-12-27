import { act, render, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectMetadata } from '../../../types/project';
import type { SurveyGeometry } from '../../../types/survey';

const mocks = vi.hoisted(() => {
  const layerUpdates: unknown[][] = [];
  const selectedUpdates: Array<Set<string>> = [];
  const precisionUpdates: unknown[] = [];
  let hasDataValue = false;
  const popupRemovals: number[] = [];
  let popupCounter = 0;
  let mapCreateCount = 0;
  let mapRemoveCount = 0;

  class FakeSurveyLayer {
    update(systems: unknown[]) {
      layerUpdates.push(systems);
      hasDataValue = systems.length > 0;
    }
    hasData() {
      return hasDataValue;
    }
    setSelectedSystems(ids: Set<string>) {
      selectedUpdates.push(new Set(ids));
    }
    applyThemeColors() {}
    setPrecision(p: unknown) {
      precisionUpdates.push(p);
    }
    setSearchFilter() {}
    setVisible() {}
    destroy() {}
  }

  class FakeLngLatBounds {
    private sw: [number, number];
    private ne: [number, number];
    constructor(sw: [number, number], ne: [number, number]) {
      this.sw = sw;
      this.ne = ne;
    }
    getSouthWest() {
      return { lng: this.sw[0], lat: this.sw[1] };
    }
    getNorthEast() {
      return { lng: this.ne[0], lat: this.ne[1] };
    }
    getCenter() {
      return { lng: (this.sw[0] + this.ne[0]) / 2, lat: (this.sw[1] + this.ne[1]) / 2 };
    }
    contains([lng, lat]: [number, number]) {
      return lng >= this.sw[0] && lng <= this.ne[0] && lat >= this.sw[1] && lat <= this.ne[1];
    }
  }

  class FakeMarker {
    private el: HTMLElement;
    constructor(opts: { element: HTMLElement }) {
      this.el = opts.element;
    }
    setLngLat() {
      return this;
    }
    addTo(map: { getContainer: () => HTMLElement }) {
      map.getContainer().appendChild(this.el);
      return this;
    }
    remove() {
      this.el.remove();
    }
    getElement() {
      return this.el;
    }
  }

  class FakePopup {
    private id = ++popupCounter;
    private closeCb?: () => void;
    setLngLat() {
      return this;
    }
    setDOMContent() {
      return this;
    }
    addTo() {
      return this;
    }
    on(event: string, cb: () => void) {
      if (event === 'close') this.closeCb = cb;
      return this;
    }
    remove() {
      popupRemovals.push(this.id);
      this.closeCb?.();
    }
  }

  class FakeMap {
    private container: HTMLElement;
    private listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    dragRotate = { disable: () => {} };
    touchPitch = { disable: () => {} };
    touchZoomRotate = { disableRotation: () => {} };
    keyboard = { disable: () => {} };
    doubleClickZoom = { disable: () => {} };

    constructor(opts: { container: HTMLElement }) {
      this.container = opts.container;
      mapCreateCount += 1;
    }
    addControl() {}
    on(event: string, cb: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      list.push(cb);
      this.listeners.set(event, list);
      if (event === 'load') {
        queueMicrotask(() => cb());
      }
    }
    off(event: string, cb: (...args: unknown[]) => void) {
      const list = this.listeners.get(event) ?? [];
      this.listeners.set(
        event,
        list.filter((item) => item !== cb),
      );
    }
    once() {}
    fitBounds() {}
    setMaxBounds() {}
    setMinZoom() {}
    getBounds() {
      return new FakeLngLatBounds([-88, 20], [-87, 21]);
    }
    getCenter() {
      return { lng: -87.46, lat: 20.21 };
    }
    getZoom() {
      return 12;
    }
    getContainer() {
      return this.container;
    }
    getSource() {
      return null;
    }
    getLayer() {
      return undefined;
    }
    getStyle() {
      return { layers: [] };
    }
    addSource() {}
    addLayer() {}
    removeLayer() {}
    removeSource() {}
    triggerRepaint() {}
    remove() {
      mapRemoveCount += 1;
    }
  }

  return {
    layerUpdates,
    selectedUpdates,
    precisionUpdates,
    popupRemovals,
    getMapCreateCount: () => mapCreateCount,
    getMapRemoveCount: () => mapRemoveCount,
    reset() {
      layerUpdates.length = 0;
      selectedUpdates.length = 0;
      precisionUpdates.length = 0;
      hasDataValue = false;
      popupRemovals.length = 0;
      popupCounter = 0;
      mapCreateCount = 0;
      mapRemoveCount = 0;
    },
    FakeSurveyLayer,
    FakeLngLatBounds,
    FakeMarker,
    FakePopup,
    FakeMap,
  };
});

vi.mock('maplibre-gl', async (importOriginal) => ({
  ...(await importOriginal<typeof import('maplibre-gl')>()),
  Map: mocks.FakeMap,
  LngLatBounds: mocks.FakeLngLatBounds,
  Marker: mocks.FakeMarker,
  Popup: mocks.FakePopup,
}));

vi.mock('../GlobalSurveyLayer', () => ({
  default: mocks.FakeSurveyLayer,
  generateSystemColor: () => '#38bdf8',
}));

vi.mock('../../../utils/mapDragRelease', () => ({
  attachDragReleaseForwarder: () => () => {},
}));

import '../../../i18n';
import GlobalViewMap from '../GlobalViewMap';
import { useGlobalViewStore } from '../../../store/globalViewStore';

const ALPHA = '/caves/alpha.stalx';

const alphaProject: ProjectMetadata = {
  name: 'Alpha Cave',
  location: 'Yucatan',
  file_path: ALPHA,
  modified_at: '2026-11-21T12:00:00.000Z',
  line_count: 3,
  station_count: 6,
  total_length: 80,
  gps_center: [-87.46, 20.21],
  gps_bounds: null,
  is_remote: false,
};

const sampleGeom: SurveyGeometry = {
  origin: [-87.46, 20.21],
  shots: [
    { from: [-87.46, 20.21], to: [-87.459, 20.21], kind: 'Normal', line_id: 0 },
  ],
};

beforeEach(() => {
  mocks.reset();
  localStorage.clear();
  useGlobalViewStore.setState({
    generation: 0,
    fileGenerations: new Map(),
    invalidationVersion: 0,
    geometryStates: new Map(),
    geometryData: new Map(),
    selectedSystemIds: new Set(),
  });
});

describe('GlobalViewMap geometry invalidation and error stability', () => {
  it('clears the survey layer when the last cached geometry is invalidated and re-triggers batch load', async () => {
    const loadGeometryBatch = vi.fn(async () => {});
    const origBatch = useGlobalViewStore.getState().loadGeometryBatch;
    useGlobalViewStore.setState({
      loadGeometryBatch,
      geometryStates: new Map([[ALPHA, { state: 'loaded', geometry: sampleGeom }]]),
      geometryData: new Map([[ALPHA, sampleGeom]]),
    });

    const projects = [alphaProject];
    try {
      const { rerender } = render(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(1));
      await waitFor(() => expect(mocks.layerUpdates[mocks.layerUpdates.length - 1]).toHaveLength(1));

      // Invalidate the sole cached project -> geometryData becomes empty.
      act(() => {
        useGlobalViewStore.getState().invalidateGeometry(ALPHA);
      });
      rerender(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      // Survey layer cleared the stale rendered lines and viewport loader re-ran.
      await waitFor(() => expect(mocks.layerUpdates[mocks.layerUpdates.length - 1]).toEqual([]));
      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(2));
      expect(loadGeometryBatch).toHaveBeenLastCalledWith([ALPHA]);
    } finally {
      useGlobalViewStore.setState({ loadGeometryBatch: origBatch });
    }
  });

  it('does not re-trigger loadGeometryBatch when geometryStates updates to error for unchanged projects', async () => {
    const loadGeometryBatch = vi.fn(async () => {});
    const origBatch = useGlobalViewStore.getState().loadGeometryBatch;
    useGlobalViewStore.setState({ loadGeometryBatch });

    const projects = [alphaProject];
    try {
      const { rerender } = render(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map([[ALPHA, { state: 'loading' }]])}
        />,
      );

      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(1));

      // Project settles into 'error' with the same `projects` prop -> must NOT re-trigger loadGeometryBatch.
      rerender(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map([[ALPHA, { state: 'error', error: 'Corrupt file' }]])}
        />,
      );

      await new Promise((r) => setTimeout(r, 50));
      expect(loadGeometryBatch).toHaveBeenCalledTimes(1);
    } finally {
      useGlobalViewStore.setState({ loadGeometryBatch: origBatch });
    }
  });

  it('dismisses an open error popup when the project error state is cleared by invalidation', async () => {
    const loadGeometryBatch = vi.fn(async () => {});
    const origBatch = useGlobalViewStore.getState().loadGeometryBatch;
    useGlobalViewStore.setState({
      loadGeometryBatch,
      geometryStates: new Map([[ALPHA, { state: 'error', error: 'Corrupt file' }]]),
      geometryData: new Map(),
    });

    const projects = [alphaProject];
    try {
      const { rerender, getByTestId } = render(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      const markerTestId = `system-marker-${encodeURIComponent(ALPHA)}`;
      await waitFor(() => expect(getByTestId(markerTestId)).toBeInTheDocument());

      // Clicking the error marker opens the error popup.
      getByTestId(markerTestId).click();
      expect(mocks.popupRemovals).toHaveLength(0);

      // Clearing the error state via invalidation dismisses the stale error popup.
      act(() => {
        useGlobalViewStore.getState().invalidateGeometry(ALPHA);
      });
      rerender(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      await waitFor(() => expect(mocks.popupRemovals).toEqual([1]));
    } finally {
      useGlobalViewStore.setState({ loadGeometryBatch: origBatch });
    }
  });

  it('initializes MapLibre when GPS projects transition 0 -> 1 and tears down / re-inits on 1 -> 0 -> 1', async () => {
    const loadGeometryBatch = vi.fn(async () => {});
    const origBatch = useGlobalViewStore.getState().loadGeometryBatch;
    useGlobalViewStore.setState({ loadGeometryBatch });

    const noGpsProject: ProjectMetadata = { ...alphaProject, gps_center: null };
    try {
      const { rerender } = render(
        <GlobalViewMap
          projects={[noGpsProject]}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map()}
        />,
      );

      // Mounted with 0 GPS projects: no MapLibre instance created yet.
      expect(mocks.getMapCreateCount()).toBe(0);
      expect(loadGeometryBatch).not.toHaveBeenCalled();

      // 0 -> 1: e.g. recovering a damaged or pre-GPS project while Map tab is open.
      rerender(
        <GlobalViewMap
          projects={[alphaProject]}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map()}
        />,
      );

      await waitFor(() => expect(mocks.getMapCreateCount()).toBe(1));
      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(1));
      expect(loadGeometryBatch).toHaveBeenLastCalledWith([ALPHA]);

      // 1 -> 0: restoring the sole GPS project to a pre-GPS copy cleans up the map.
      rerender(
        <GlobalViewMap
          projects={[noGpsProject]}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map()}
        />,
      );

      await waitFor(() => expect(mocks.getMapRemoveCount()).toBe(1));

      // 0 -> 1 again: swapping back creates a fresh MapLibre instance and loads geometry.
      rerender(
        <GlobalViewMap
          projects={[alphaProject]}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={new Map()}
          geometryStates={new Map()}
        />,
      );

      await waitFor(() => expect(mocks.getMapCreateCount()).toBe(2));
      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(2));
      // Fresh GlobalSurveyLayer receives current selection and precision once mapLoaded turns true.
      expect(mocks.selectedUpdates.length).toBeGreaterThanOrEqual(2);
      expect(mocks.precisionUpdates.length).toBeGreaterThanOrEqual(2);
    } finally {
      useGlobalViewStore.setState({ loadGeometryBatch: origBatch });
    }
  });

  it('does not re-trigger loadGeometryBatch when clearGeometryCache runs while entering single-system view', async () => {
    const loadGeometryBatch = vi.fn(async () => {});
    const origBatch = useGlobalViewStore.getState().loadGeometryBatch;
    useGlobalViewStore.setState({
      loadGeometryBatch,
      geometryStates: new Map([[ALPHA, { state: 'loaded', geometry: sampleGeom }]]),
      geometryData: new Map([[ALPHA, sampleGeom]]),
    });

    const projects = [alphaProject];
    try {
      const { rerender } = render(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      await waitFor(() => expect(loadGeometryBatch).toHaveBeenCalledTimes(1));

      act(() => {
        useGlobalViewStore.getState().clearGeometryCache();
      });
      rerender(
        <GlobalViewMap
          projects={projects}
          selectedProjectId={null}
          onProjectSelect={() => {}}
          onProjectOpen={() => {}}
          geometryData={useGlobalViewStore.getState().geometryData}
          geometryStates={useGlobalViewStore.getState().geometryStates}
        />,
      );

      await new Promise((r) => setTimeout(r, 50));
      expect(loadGeometryBatch).toHaveBeenCalledTimes(1);
    } finally {
      useGlobalViewStore.setState({ loadGeometryBatch: origBatch });
    }
  });
});
