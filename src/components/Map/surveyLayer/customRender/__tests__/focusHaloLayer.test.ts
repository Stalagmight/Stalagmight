import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import { FocusHaloLayer, type FocusHaloRenderData } from '../focusHaloLayer';
import { buildFocusHaloBuffers, type HaloGroup, type HaloStyle } from '../focusHaloTessellate';
import { FakeGl, asGl } from './fakeGl';

const map = {} as unknown as MaplibreMap;
const options = {
  defaultProjectionData: { mainMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
} as unknown as CustomRenderMethodInput;

const style = (over: Partial<HaloStyle> = {}): HaloStyle => ({
  innerPx: 7, casingPx: 2, glowPx: 8, glowAlpha: 0.6, pulses: true,
  gap: [0, 0, 0], casing: [1, 1, 1], glow: [1, 0.5, 0], ...over,
});
const station = (over: Partial<HaloStyle> = {}): HaloGroup => ({
  segments: [], points: [{ center: [0, 0] }], style: style(over),
});
const shot = (over: Partial<HaloStyle> = {}): HaloGroup => ({
  segments: [{ a: [0, 0], b: [1, 0], moveB: true }], points: [], style: style(over),
});
const data = (groups: HaloGroup[], lightCanvas = false): FocusHaloRenderData => ({
  buffers: buildFocusHaloBuffers(groups), dpr: 2, lightCanvas,
});

function mount(gl: FakeGl, initial: FocusHaloRenderData | null, onSelfDisable = vi.fn()) {
  const layer = new FocusHaloLayer('halo', onSelfDisable);
  layer.setData(initial);
  layer.onAdd(map, asGl(gl));
  return { layer, onSelfDisable, render: () => layer.render(asGl(gl), options) };
}

describe('FocusHaloLayer', () => {
  beforeEach(() => vi.stubGlobal('WebGL2RenderingContext', FakeGl));
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('draws glow, casing, gap: only the glow unions, and FUNC_ADD is left behind', () => {
    const gl = new FakeGl();
    mount(gl, data([station()])).render();
    expect(gl.draws.map((d) => d.equation)).toEqual([gl.MAX, gl.FUNC_ADD, gl.FUNC_ADD]);
    expect(gl.equation).toBe(gl.FUNC_ADD);
    // Device px (dpr 2): glow and casing from the casing's edge, gap inside it.
    expect(gl.draws.map((d) => d.uniforms.u_radius)).toEqual([[18], [18], [14]]);
    expect(gl.draws.map((d) => d.uniforms.u_spread![0]! > 0)).toEqual([true, false, false]);
    expect(gl.draws[1]!.uniforms.u_color).toEqual([1, 1, 1, 1]);
    expect(gl.draws[2]!.uniforms.u_color).toEqual([0, 0, 0, 1]);
  });

  it('darkens with MIN on a light canvas', () => {
    const gl = new FakeGl();
    mount(gl, data([station()], true)).render();
    expect(gl.draws.map((d) => d.equation)).toEqual([gl.MIN, gl.FUNC_ADD, gl.FUNC_ADD]);
    expect(gl.draws.map((d) => d.uniforms.u_darken)).toEqual([[1], [0], [0]]);
  });

  it('pulses only the groups that ask for it, and only their glow', () => {
    const gl = new FakeGl();
    const { layer, render } = mount(gl, data([station(), station({ pulses: false })]));
    render();
    const steady = gl.draws.splice(0);
    layer.setPulse({ strength: 1, ring: 0.5 });
    render();
    const peak = gl.draws.splice(0);
    const glow = (draws: typeof peak, group: number) => draws[group * 3]!.uniforms;
    expect(glow(peak, 0).u_spread![0]).toBeGreaterThan(glow(steady, 0).u_spread![0]!);
    expect(glow(peak, 0).u_color![3]).toBeGreaterThan(glow(steady, 0).u_color![3]!);
    expect(glow(steady, 0).u_ring).toEqual([0, 0, 0]);
    expect(glow(peak, 0).u_ring![2]).toBeGreaterThan(0);
    expect(peak.slice(1, 3).map((d) => d.uniforms.u_ring)).toEqual([[0, 0, 0], [0, 0, 0]]);
    expect(glow(peak, 1)).toEqual(glow(steady, 1));
  });

  it('draws each group from its own slice of the shared buffers', () => {
    const gl = new FakeGl();
    mount(gl, data([shot(), station(), shot()])).render();
    const slices = gl.draws.map((d) => [d.offset, d.count]);
    expect(slices).toEqual([[0, 6], [0, 6], [0, 6], [0, 6], [0, 6], [0, 6], [24, 6], [24, 6], [24, 6]]);
  });

  it('uploads once per setData, inside render(), and frees what it replaces', () => {
    const gl = new FakeGl();
    const { layer, render } = mount(gl, data([shot()]));
    expect(gl.count('bufferData')).toBe(0);
    render();
    render();
    const perUpload = gl.count('createBuffer');
    expect(gl.count('deleteBuffer')).toBe(0);
    layer.setData(data([station()]));
    render();
    expect(gl.count('createBuffer')).toBe(2 * perUpload);
    expect(gl.count('deleteBuffer')).toBe(perUpload);
    layer.setData(null);
    const draws = gl.count('drawElements');
    render();
    expect(gl.count('drawElements')).toBe(draws);
    expect(gl.count('deleteBuffer')).toBe(2 * perUpload);
  });

  it('frees everything on remove and comes back on a second add', () => {
    const gl = new FakeGl();
    const { layer, render } = mount(gl, data([shot()]));
    render();
    layer.onRemove(map, asGl(gl));
    layer.onRemove(map, asGl(gl));
    expect(gl.count('deleteBuffer')).toBe(gl.count('createBuffer'));
    expect(gl.count('deleteProgram')).toBe(2);
    const fresh = new FakeGl();
    layer.onAdd(map, asGl(fresh));
    layer.render(asGl(fresh), options);
    expect(fresh.count('drawElements')).toBe(3);
  });

  it('passes the drag offset through and flags only the moving end', () => {
    const gl = new FakeGl();
    const payload = data([shot()]);
    const { layer, render } = mount(gl, payload);
    layer.setOffset(12, -4);
    render();
    expect(gl.draws[0]!.uniforms.u_offset_px).toEqual([12, -4]);
    expect([...payload.buffers.moveA]).toEqual([0, 0, 0, 0]);
    expect([...payload.buffers.moveB]).toEqual([1, 1, 1, 1]);
  });

  it('leaves no attribute slot of one shape enabled for the other', () => {
    const gl = new FakeGl();
    mount(gl, data([{ ...shot(), points: station().points }])).render();
    // Line, circle, per pass: only the running program's own inputs are enabled.
    expect(gl.draws.map((d) => d.attribs)).toEqual([6, 3, 6, 3, 6, 3]);
    expect(gl.enabledAttribs.size).toBe(0);
  });

  it('disables itself on a link failure or a GL error', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const broken = new FakeGl();
    broken.linkOk = false;
    expect(mount(broken, data([shot()])).layer.getDisabledReason()).toBe('program-link-failed');

    const gl = new FakeGl();
    const { layer, render, onSelfDisable } = mount(gl, data([shot()]));
    gl.error = 0x502;
    render();
    expect(onSelfDisable).toHaveBeenCalledWith('gl-error-0x502');
    expect(layer.isDisabled()).toBe(true);
    const draws = gl.count('drawElements');
    render();
    expect(gl.count('drawElements')).toBe(draws);
  });
});
