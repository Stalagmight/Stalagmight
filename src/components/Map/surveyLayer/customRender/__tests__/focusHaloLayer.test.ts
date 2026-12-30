import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import { FocusHaloLayer, type FocusHaloRenderData, type HaloCanvas } from '../focusHaloLayer';
import { buildFocusHaloBuffers, type HaloGroup, type HaloStyle } from '../focusHaloTessellate';
import { FakeGl, asGl } from './fakeGl';

const map = {} as unknown as MaplibreMap;
const options = {
  defaultProjectionData: { mainMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1] },
} as unknown as CustomRenderMethodInput;

const style = (over: Partial<HaloStyle> = {}): HaloStyle => ({
  casingPx: 2, rimPx: 1, glowPx: 8, glowAlpha: 0.6, pulses: true,
  gap: [0, 0, 0], casing: [1, 1, 1], accent: [1, 0.5, 0], ...over,
});
const station = (over: Partial<HaloStyle> = {}): HaloGroup => ({
  segments: [], points: [{ center: [0, 0], inner: 7 }], style: style(over),
});
const shot = (over: Partial<HaloStyle> = {}): HaloGroup => ({
  segments: [{ a: [0, 0], b: [1, 0], inner: 3, innerA: 7, innerB: 7, moveB: true }], points: [], style: style(over),
});
const data = (groups: HaloGroup[], canvas: HaloCanvas = 'dark'): FocusHaloRenderData => ({
  buffers: buildFocusHaloBuffers(groups), dpr: 2, canvas,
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

  it('draws glow, rim, casing, gap: only the glow unions, and FUNC_ADD is left behind', () => {
    const gl = new FakeGl();
    mount(gl, data([station()])).render();
    expect(gl.draws.map((d) => d.equation)).toEqual([gl.MAX, gl.FUNC_ADD, gl.FUNC_ADD, gl.FUNC_ADD]);
    expect(gl.equation).toBe(gl.FUNC_ADD);
    // Device px (dpr 2) beyond the gap: glow and rim end 3 px out, the casing 2, the gap at its own edge.
    expect(gl.draws.map((d) => d.uniforms.u_grow)).toEqual([[6], [6], [4], [0]]);
    expect(gl.draws.map((d) => d.uniforms.u_spread![0]! > 0)).toEqual([true, false, false, false]);
    expect(gl.draws.slice(1).map((d) => d.uniforms.u_color)).toEqual([[1, 0.5, 0, 1], [1, 1, 1, 1], [0, 0, 0, 1]]);
  });

  it('a style without a rim (the hover) skips that pass', () => {
    const gl = new FakeGl();
    mount(gl, data([station({ rimPx: 0 })])).render();
    expect(gl.draws.map((d) => d.uniforms.u_grow)).toEqual([[4], [4], [0]]);
  });

  it('darkens with MIN on a light canvas', () => {
    const gl = new FakeGl();
    mount(gl, data([station()], 'light')).render();
    expect(gl.draws.map((d) => d.equation)).toEqual([gl.MIN, gl.FUNC_ADD, gl.FUNC_ADD, gl.FUNC_ADD]);
    expect(gl.draws.map((d) => d.uniforms.u_darken)).toEqual([[1], [0], [0], [0]]);
  });

  it('over imagery puts a dark shade, reaching farther, under the light glow', () => {
    const gl = new FakeGl();
    const { layer, render } = mount(gl, data([station()], 'imagery'));
    layer.setPulse({ strength: 1, ring: 0.5 });
    render();
    const [shade, glow] = gl.draws;
    expect(gl.draws.map((d) => d.equation)).toEqual([gl.MIN, gl.MAX, gl.FUNC_ADD, gl.FUNC_ADD, gl.FUNC_ADD]);
    expect(Math.max(...shade!.uniforms.u_color!.slice(0, 3))).toBeLessThan(0.1);
    expect(glow!.uniforms.u_color!.slice(0, 3)).toEqual([1, 0.5, 0]);
    expect(shade!.uniforms.u_spread![0]).toBeGreaterThan(glow!.uniforms.u_spread![0]!);
    // The ring gets the same treatment: a wider dark one under the light one.
    expect(shade!.uniforms.u_ring![0]).toBe(glow!.uniforms.u_ring![0]);
    expect(shade!.uniforms.u_ring![1]).toBeGreaterThan(glow!.uniforms.u_ring![1]!);
  });

  it('pulses only the groups that ask for it, and only their glow and rim', () => {
    const gl = new FakeGl();
    const { layer, render } = mount(gl, data([station(), station({ pulses: false })]));
    render();
    const steady = gl.draws.splice(0).map((d) => d.uniforms);
    layer.setPulse({ strength: 1, ring: 0.5 });
    render();
    const peak = gl.draws.splice(0).map((d) => d.uniforms);
    expect(peak[0]!.u_spread![0]).toBeGreaterThan(steady[0]!.u_spread![0]!);
    expect(peak[0]!.u_color![3]).toBeGreaterThan(steady[0]!.u_color![3]!);
    expect(steady[0]!.u_ring).toEqual([0, 0, 0]);
    expect(peak[0]!.u_ring![2]).toBeGreaterThan(0);
    expect(peak[1]!.u_grow![0]).toBeGreaterThan(steady[1]!.u_grow![0]!); // the rim
    expect(peak.slice(2, 4)).toEqual(steady.slice(2, 4)); // casing and gap hold still
    expect(peak.slice(4)).toEqual(steady.slice(4)); // and so does the other group
  });

  it('draws each group from its own slice of the shared buffers', () => {
    const gl = new FakeGl();
    mount(gl, data([shot(), station(), shot()])).render();
    const slices = [[0, 6], [0, 6], [24, 6]].flatMap((slice) => Array.from({ length: 4 }, () => slice));
    expect(gl.draws.map((d) => [d.offset, d.count])).toEqual(slices);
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
    expect(fresh.count('drawElements')).toBe(4);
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
    expect(gl.draws.map((d) => d.attribs)).toEqual([7, 4, 7, 4, 7, 4, 7, 4]);
    expect(gl.enabledAttribs.size).toBe(0);
  });

  it('does not draw with the slots another layer left enabled', () => {
    const gl = new FakeGl();
    const { render } = mount(gl, data([station()]));
    // The survey layer's ten, whose buffers an edit has deleted since.
    for (let slot = 0; slot < 10; slot++) gl.enableVertexAttribArray(slot);
    render();
    expect(gl.draws.map((d) => d.attribs)).toEqual([4, 4, 4, 4]);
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
