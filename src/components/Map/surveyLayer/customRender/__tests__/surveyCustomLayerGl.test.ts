import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import { SurveyGhostLayer } from '../surveyGhostLayer';
import { buildGhostBuffers } from '../ghostTessellate';
import { SurveyCustomLayer, type CustomRenderData } from '../surveyCustomLayer';
import { buildLineBuffers, buildCircleBuffers, buildStationLookup, projectStationsRel } from '../tessellate';
import { emptySurveyData, type SurveyData } from '../../../../../types/survey-data';
import type { Rgba8 } from '../colorPack';
import { FakeGl, FakeWebGLBuffer, asGl } from './fakeGl';

/** One line, 3 stations, 2 valid shots -> 2 line segments + 3 circles. */
function makeSurvey(): SurveyData {
  const d = emptySurveyData();
  d.lines = [
    {
      id: 1, name: 'A', color: '#ff0000',
      direction: 'in' as never, quality: 0, next_shot_id: 2, shotOffset: 0, shotCount: 2,
    },
  ];
  d.shotCount = 2;
  d.shotIds = new Uint32Array([0, 1]);
  d.shotLineIds = new Uint32Array([1, 1]);
  d.shotFlags = new Uint8Array([0, 0]);
  d.stationCount = 3;
  d.stationLineIds = new Uint32Array([1, 1, 1]);
  d.stationIndices = new Uint32Array([0, 1, 2]);
  d.stationCoords = new Float64Array([0, 0, 0, 10, 0, -1, 10, 10, -2]);
  d.stationFlags = new Uint8Array([0, 0, 0]);
  return d;
}

/** Real tessellated buffers + the style sizes the controller derives. */
function makeData(): CustomRenderData {
  const d = makeSurvey();
  const lookup = buildStationLookup(d);
  const rel = projectStationsRel(d, null, 0, 0);
  const color = (): Rgba8 => [1, 2, 3, 255];
  return {
    anchorX: 0,
    anchorY: 0,
    line: buildLineBuffers(d, rel, lookup, color),
    circle: buildCircleBuffers(d, rel, color, color),
    lineHalfWidthPx: 1,
    circleRadiusPx: 4,
    circleStrokePx: 1,
    aaPx: 1,
    lineHoverWidthMul: 2,
    lineSelectWidthMul: 1.5,
    circleHoverSizeMul: 1.5,
    circleSelectSizeMul: 1.25,
  };
}

const fakeMap = {} as unknown as MaplibreMap;

/** render() reads only defaultProjectionData.mainMatrix (mercator -> clip). */
const renderOptions = {
  defaultProjectionData: {
    mainMatrix: [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1],
  },
} as unknown as CustomRenderMethodInput;

describe('SurveyCustomLayer resolves GL locations once at link time (#339)', () => {
  beforeEach(() => {
    // The layer instanceof-guards both globals; neither exists in node.
    vi.stubGlobal('WebGL2RenderingContext', FakeGl);
    vi.stubGlobal('WebGLBuffer', FakeWebGLBuffer);
    vi.spyOn(console, 'info').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('queries every location in onAdd and none while drawing', () => {
    const gl = new FakeGl();
    const data = makeData();
    // The controller's real sequence: construct with the initial data, addLayer
    // runs onAdd (link + upload), a later sync() calls update().
    const layer = new SurveyCustomLayer('custom-survey', data);
    layer.onAdd(fakeMap, asGl(gl));
    expect(layer.isDisabled()).toBe(false);
    // 8 line + 9 circle uniforms, 10 line + 9 circle attributes.
    expect(gl.count('getUniformLocation')).toBe(17);
    expect(gl.count('getAttribLocation')).toBe(19);

    // A data update re-uploads buffers; the cache belongs to the program, so it
    // must NOT be rebuilt here.
    layer.update(data);
    expect(gl.count('getUniformLocation')).toBe(17);
    expect(gl.count('getAttribLocation')).toBe(19);

    for (let i = 0; i < 3; i++) layer.render(asGl(gl), renderOptions);
    expect(gl.count('getUniformLocation')).toBe(17);
    expect(gl.count('getAttribLocation')).toBe(19);
    // Each frame still draws both programs and binds every attribute.
    expect(gl.count('drawElements')).toBe(6);
    expect(gl.count('useProgram')).toBe(6);
    expect(gl.count('vertexAttribPointer')).toBe(3 * 19);
  });

  // The edit path re-uploads the circle draw order outside render(). The
  // ELEMENT_ARRAY_BUFFER binding is VAO state, so that write must go through
  // COPY_WRITE_BUFFER, or it swaps the index buffer of whatever VAO MapLibre
  // left bound.
  it('re-uploads the draw orders without touching the element-array binding', () => {
    const gl = new FakeGl();
    const data = makeData();
    const layer = new SurveyCustomLayer('custom-survey', data);
    layer.onAdd(fakeMap, asGl(gl));
    const bindsBefore = gl.bufferBinds.length;
    data.circle.indices.reverse();
    layer.uploadCircleIndices();
    const binds = gl.bufferBinds.slice(bindsBefore);
    expect(binds.some((b) => b.target === gl.ELEMENT_ARRAY_BUFFER)).toBe(false);
    expect(binds.map((b) => b.target)).toEqual([gl.COPY_WRITE_BUFFER, gl.COPY_WRITE_BUFFER]);
    expect(binds[0]!.buffer).toBeInstanceOf(FakeWebGLBuffer);
    expect(binds[1]!.buffer).toBeNull(); // unbound after the write
    expect(gl.subDataCalls).toEqual([{ target: gl.COPY_WRITE_BUFFER, offset: 0, data: data.circle.indices }]);

    // The line order, the same way, into the line index buffer.
    const before = gl.bufferBinds.length;
    layer.uploadLineIndices();
    const lineBinds = gl.bufferBinds.slice(before);
    expect(lineBinds.map((b) => b.target)).toEqual([gl.COPY_WRITE_BUFFER, gl.COPY_WRITE_BUFFER]);
    expect(lineBinds[0]!.buffer).not.toBe(binds[0]!.buffer); // not the circle buffer
    expect(gl.subDataCalls[1]).toEqual({ target: gl.COPY_WRITE_BUFFER, offset: 0, data: data.line.indices });
  });

  it('sub-uploads only endpoint colors and fills during preview', () => {
    const gl = new FakeGl();
    const data = makeData();
    const layer = new SurveyCustomLayer('custom-survey', data);
    layer.onAdd(fakeMap, asGl(gl));
    const allocations = gl.count('bufferData');
    layer.updatePreviewColors();
    expect(gl.count('bufferData')).toBe(allocations);
    expect(gl.subDataCalls.map((call) => call.data)).toEqual([
      data.line.colorFrom, data.line.colorTo, data.circle.fill,
    ]);
    expect(gl.subDataCalls[2]!.data).toBe(data.circle.fill);
  });

  function makeGhostData() {
    return {
      ...makeData(),
      ...buildGhostBuffers({
        features: [
          { emit: 'point', coords: [[0, 0]], movingEnd: 'uniform', properties: { kind: 'station', color: '#ffffff' } },
          { emit: 'line', coords: [[0, 0], [1, 1]], movingEnd: 'uniform', properties: { kind: 'shot', color: '#ffffff' } },
        ],
      }, { colorFor: () => [1, 2, 3, 255], strokeColor: [0, 0, 0, 255], fillAlpha: 1, widthMulFor: () => 1 }),
    };
  }

  it('reuses ghost programs between drags and draws nothing while idle', () => {
    const gl = new FakeGl();
    const data = makeGhostData();
    const layer = new SurveyGhostLayer('ghost', data);
    layer.onAdd(fakeMap, asGl(gl));
    layer.setOffset(5, 6);
    layer.render(asGl(gl), renderOptions);
    layer.setGeometry(null);
    expect(gl.count('deleteBuffer')).toBe(17);
    expect(gl.count('deleteProgram')).toBe(0);
    layer.render(asGl(gl), renderOptions);
    expect(gl.count('drawElements')).toBe(2);
    layer.setGeometry(data);
    layer.render(asGl(gl), renderOptions);
    expect(gl.count('drawElements')).toBe(4);
    expect(gl.count('createProgram')).toBe(2);
    layer.onRemove(fakeMap, asGl(gl));
    expect(gl.count('deleteProgram')).toBe(2);
  });

  it('checks all five frames for GL errors again on the second drag', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const gl = new FakeGl();
    const disable = vi.fn();
    const layer = new SurveyGhostLayer('ghost', makeGhostData(), disable);
    layer.onAdd(fakeMap, asGl(gl));
    for (let i = 0; i < 6; i++) layer.render(asGl(gl), renderOptions);
    expect(gl.count('getError')).toBe(5);

    layer.setGeometry(null);
    layer.setGeometry(makeGhostData());
    for (let i = 0; i < 4; i++) layer.render(asGl(gl), renderOptions);
    vi.spyOn(gl, 'getError').mockReturnValueOnce(0x0505); // GL_OUT_OF_MEMORY
    layer.render(asGl(gl), renderOptions);
    expect(disable).toHaveBeenCalledWith('gl-error-0x505');
    expect(layer.isDisabled()).toBe(true);
    expect(gl.count('createProgram')).toBe(2);
  });

  it('frees both programs on remove, after which render draws nothing', () => {
    const gl = new FakeGl();
    const layer = new SurveyCustomLayer('custom-survey', makeData());
    layer.onAdd(fakeMap, asGl(gl));
    layer.render(asGl(gl), renderOptions);
    expect(gl.count('drawElements')).toBe(2);

    layer.onRemove(fakeMap, asGl(gl));
    expect(gl.count('deleteProgram')).toBe(2);

    layer.render(asGl(gl), renderOptions);
    expect(gl.count('drawElements')).toBe(2);
  });
});
