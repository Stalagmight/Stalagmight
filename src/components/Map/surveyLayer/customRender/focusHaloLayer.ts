/**
 * MapLibre `CustomLayerInterface` of the focus halo, a sibling of
 * `surveyMeasurePathLayer.ts` with the same GL discipline (WebGL2, first-frames
 * `getError()` self-disable). Per group it draws the accent glow, the opaque
 * casing and the background-colored gap; the survey layer above then paints the
 * feature, in its own data color, into the gap.
 */
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MaplibreMap } from 'maplibre-gl';
import type { FocusHaloBuffers, HaloRange, HaloRgb } from './focusHaloTessellate';
import { STEADY_FRAME, type PulseFrame } from './focusHaloPulse';
import { composeAnchorMatrix } from './mercator';
import {
  HALO_CIRCLE_FRAGMENT_SRC,
  HALO_CIRCLE_VERTEX_SRC,
  HALO_LINE_FRAGMENT_SRC,
  HALO_LINE_VERTEX_SRC,
} from './focusHaloShaders';
import {
  type ProgramBundle,
  type UniformMap,
  linkProgramBundle,
  deleteProgramBundle,
  bindVec2,
  bindFloat,
} from './glProgram';

/** Clean frames to validate with `gl.getError()` (a pipeline stall each). */
const MAX_CHECKED_FRAMES = 5;

/** Peak of a beat, relative to the steady glow: how much farther it reaches,
 *  and the strength it rises to. */
const PEAK_GLOW_REACH = 2;
const PEAK_GLOW_ALPHA = 1;
/** The ring of a beat (CSS px): how far it travels from the casing, half its
 *  width, and its strength as it leaves. */
const RING_TRAVEL_PX = 32;
const RING_HALF_WIDTH_PX = 1.25;
const RING_ALPHA = 0.95;

export interface FocusHaloRenderData {
  buffers: FocusHaloBuffers;
  /** devicePixelRatio the CSS-px style sizes are scaled by. */
  dpr: number;
  /** The map canvas is light, so the glow darkens it (see `haloColor`). */
  lightCanvas: boolean;
}

export const HALO_LINE_UNIFORMS = [
  'u_matrix', 'u_viewport', 'u_radius', 'u_spread', 'u_aa', 'u_offset_px', 'u_color', 'u_darken',
] as const;
export const HALO_LINE_ATTRIBS = [
  'a_pos_a', 'a_pos_b', 'a_endpoint', 'a_side', 'a_move_a', 'a_move_b',
] as const;
export const HALO_CIRCLE_UNIFORMS = [...HALO_LINE_UNIFORMS, 'u_ring'] as const;
export const HALO_CIRCLE_ATTRIBS = ['a_center', 'a_corner', 'a_move'] as const;

type BufferName =
  | 'posA' | 'posB' | 'endpoint' | 'side' | 'moveA' | 'moveB' | 'lineIndex'
  | 'center' | 'corner' | 'move' | 'circleIndex';

/** One draw of one group: a solid shape, or a glow when `spread` > 0. */
interface HaloPass {
  radius: number;
  spread: number;
  color: HaloRgb;
  alpha: number;
  darken: boolean;
  ring: readonly [number, number, number];
}

const NO_RING = [0, 0, 0] as const;

/** The two programs use different attribute slots. One left enabled still points
 *  at the other shape's buffer, shorter than this draw or already deleted, which
 *  a strict driver rejects. */
function disableAttribs(gl: WebGL2RenderingContext, attribs: Record<string, number>): void {
  for (const loc of Object.values(attribs)) if (loc >= 0) gl.disableVertexAttribArray(loc);
}

export class FocusHaloLayer implements CustomLayerInterface {
  readonly type = 'custom' as const;
  readonly renderingMode = '2d' as const;

  private gl: WebGL2RenderingContext | null = null;
  private lineBundle: ProgramBundle<typeof HALO_LINE_UNIFORMS, typeof HALO_LINE_ATTRIBS> | null = null;
  private circleBundle: ProgramBundle<typeof HALO_CIRCLE_UNIFORMS, typeof HALO_CIRCLE_ATTRIBS> | null = null;
  private gpu: Record<BufferName, WebGLBuffer> | null = null;
  private disabledReason: string | null = null;
  private checkedFrames = 0;

  private data: FocusHaloRenderData | null = null;
  /** `data` has not reached the GPU. Uploads wait for `render()`, where no
   *  MapLibre vertex-array object is bound that an index upload would alter. */
  private stale = false;
  private pulse: PulseFrame = STEADY_FRAME;
  private offsetX = 0;
  private offsetY = 0;

  constructor(
    readonly id: string,
    private readonly onSelfDisable: ((reason: string) => void) | null = null,
  ) {}

  isDisabled(): boolean {
    return this.disabledReason !== null;
  }

  getDisabledReason(): string | null {
    return this.disabledReason;
  }

  /** Swap the drawn halos, or draw nothing (null). The caller repaints. */
  setData(data: FocusHaloRenderData | null): void {
    this.data = data;
    this.stale = true;
  }

  setPulse(frame: PulseFrame): void {
    this.pulse = frame;
  }

  /** Live drag delta in DEVICE px; only vertices flagged as moving follow it. */
  setOffset(dx: number, dy: number): void {
    this.offsetX = dx;
    this.offsetY = dy;
  }

  onAdd(_map: MaplibreMap, gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    if (typeof WebGL2RenderingContext === 'undefined' || !(gl instanceof WebGL2RenderingContext)) {
      this.disabledReason = 'webgl2-unavailable';
      return;
    }
    this.gl = gl;
    this.disabledReason = null;
    this.checkedFrames = 0;
    this.stale = true;
    this.lineBundle = linkProgramBundle(
      gl, HALO_LINE_VERTEX_SRC, HALO_LINE_FRAGMENT_SRC, HALO_LINE_UNIFORMS, HALO_LINE_ATTRIBS, '[focusHalo]',
    );
    this.circleBundle = linkProgramBundle(
      gl, HALO_CIRCLE_VERTEX_SRC, HALO_CIRCLE_FRAGMENT_SRC, HALO_CIRCLE_UNIFORMS, HALO_CIRCLE_ATTRIBS, '[focusHalo]',
    );
    if (!this.lineBundle || !this.circleBundle) this.disabledReason = 'program-link-failed';
  }

  private upload(gl: WebGL2RenderingContext): void {
    this.freeGpu();
    this.stale = false;
    if (!this.data) return;
    const { line, circle, moveA, moveB, move } = this.data.buffers;
    const make = (target: number, data: ArrayBufferView): WebGLBuffer => {
      const buf = gl.createBuffer()!;
      gl.bindBuffer(target, buf);
      gl.bufferData(target, data, gl.STATIC_DRAW);
      return buf;
    };
    const vertex = (data: Float32Array): WebGLBuffer => make(gl.ARRAY_BUFFER, data);
    const index = (data: Uint32Array): WebGLBuffer => make(gl.ELEMENT_ARRAY_BUFFER, data);
    this.gpu = {
      posA: vertex(line.posA),
      posB: vertex(line.posB),
      endpoint: vertex(line.endpoint),
      side: vertex(line.side),
      moveA: vertex(moveA),
      moveB: vertex(moveB),
      lineIndex: index(line.indices),
      center: vertex(circle.center),
      corner: vertex(circle.corner),
      move: vertex(move),
      circleIndex: index(circle.indices),
    };
  }

  render(gl: WebGLRenderingContext | WebGL2RenderingContext, options: CustomRenderMethodInput): void {
    if (this.isDisabled() || !(gl instanceof WebGL2RenderingContext)) return;
    if (this.stale) this.upload(gl);
    const data = this.data;
    const mainMatrix = options.defaultProjectionData.mainMatrix as ArrayLike<number> | undefined;
    if (!data || !this.gpu || !mainMatrix) return;
    const matrix = composeAnchorMatrix(mainMatrix, data.buffers.anchorX, data.buffers.anchorY);

    gl.enable(gl.BLEND);
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    for (const range of data.buffers.ranges) this.drawGroup(gl, matrix, range, data);
    this.checkFrameError(gl);
  }

  private drawGroup(
    gl: WebGL2RenderingContext,
    matrix: Float32Array,
    range: HaloRange,
    { dpr, lightCanvas }: FocusHaloRenderData,
  ): void {
    const { innerPx, casingPx, glowPx, glowAlpha, gap, casing, glow, pulses } = range.style;
    const { strength, ring } = pulses ? this.pulse : STEADY_FRAME;
    const solid = { spread: 0, alpha: 1, darken: false, ring: NO_RING };
    const outer = (innerPx + casingPx) * dpr;
    // Ease out: the ring leaves fast and slows down as it fades.
    const travel = 1 - (1 - ring) * (1 - ring);

    gl.blendEquation(lightCanvas ? gl.MIN : gl.MAX);
    gl.blendFunc(gl.ONE, gl.ONE);
    this.draw(gl, matrix, range, dpr, {
      radius: outer,
      spread: glowPx * (1 + (PEAK_GLOW_REACH - 1) * strength) * dpr,
      color: glow,
      alpha: glowAlpha + (PEAK_GLOW_ALPHA - glowAlpha) * strength,
      darken: lightCanvas,
      ring: ring > 0
        ? [outer + travel * RING_TRAVEL_PX * dpr, RING_HALF_WIDTH_PX * dpr, RING_ALPHA * (1 - ring)]
        : NO_RING,
    });
    gl.blendEquation(gl.FUNC_ADD);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    this.draw(gl, matrix, range, dpr, { ...solid, radius: outer, color: casing });
    this.draw(gl, matrix, range, dpr, { ...solid, radius: innerPx * dpr, color: gap });
  }

  private draw(
    gl: WebGL2RenderingContext,
    matrix: Float32Array,
    range: HaloRange,
    aa: number,
    pass: HaloPass,
  ): void {
    const gpu = this.gpu!;
    const setUniforms = (u: UniformMap<typeof HALO_LINE_UNIFORMS>): void => {
      gl.uniformMatrix4fv(u.u_matrix, false, matrix);
      gl.uniform2f(u.u_viewport, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform1f(u.u_radius, pass.radius);
      gl.uniform1f(u.u_spread, pass.spread);
      gl.uniform1f(u.u_aa, aa);
      gl.uniform2f(u.u_offset_px, this.offsetX, this.offsetY);
      gl.uniform4f(u.u_color, ...pass.color, pass.alpha);
      gl.uniform1f(u.u_darken, pass.darken ? 1 : 0);
    };
    const bytes = Uint32Array.BYTES_PER_ELEMENT;
    if (range.lineCount > 0) {
      const { program, uniforms, attribs: a } = this.lineBundle!;
      gl.useProgram(program);
      setUniforms(uniforms);
      bindVec2(gl, a.a_pos_a, gpu.posA);
      bindVec2(gl, a.a_pos_b, gpu.posB);
      bindFloat(gl, a.a_endpoint, gpu.endpoint);
      bindFloat(gl, a.a_side, gpu.side);
      bindFloat(gl, a.a_move_a, gpu.moveA);
      bindFloat(gl, a.a_move_b, gpu.moveB);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.lineIndex);
      gl.drawElements(gl.TRIANGLES, range.lineCount, gl.UNSIGNED_INT, range.lineStart * bytes);
      disableAttribs(gl, a);
    }
    if (range.circleCount > 0) {
      const { program, uniforms, attribs: a } = this.circleBundle!;
      gl.useProgram(program);
      setUniforms(uniforms);
      gl.uniform3f(uniforms.u_ring, ...pass.ring);
      bindVec2(gl, a.a_center, gpu.center);
      bindVec2(gl, a.a_corner, gpu.corner);
      bindFloat(gl, a.a_move, gpu.move);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, gpu.circleIndex);
      gl.drawElements(gl.TRIANGLES, range.circleCount, gl.UNSIGNED_INT, range.circleStart * bytes);
      disableAttribs(gl, a);
    }
  }

  private checkFrameError(gl: WebGL2RenderingContext): void {
    if (this.checkedFrames >= MAX_CHECKED_FRAMES) return;
    const err = gl.getError();
    if (err === gl.NO_ERROR) {
      this.checkedFrames += 1;
      return;
    }
    this.disabledReason = `gl-error-0x${err.toString(16)}`;
    this.onSelfDisable?.(this.disabledReason);
  }

  private freeGpu(): void {
    if (this.gl && this.gpu) for (const buf of Object.values(this.gpu)) this.gl.deleteBuffer(buf);
    this.gpu = null;
  }

  onRemove(_map: MaplibreMap, _gl: WebGLRenderingContext | WebGL2RenderingContext): void {
    this.freeGpu();
    if (this.gl) {
      deleteProgramBundle(this.gl, this.lineBundle);
      deleteProgramBundle(this.gl, this.circleBundle);
    }
    this.lineBundle = null;
    this.circleBundle = null;
    this.gl = null;
    this.stale = true;
  }
}
