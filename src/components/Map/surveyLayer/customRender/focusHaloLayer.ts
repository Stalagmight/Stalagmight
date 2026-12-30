/**
 * MapLibre `CustomLayerInterface` of the focus halo, a sibling of
 * `surveyMeasurePathLayer.ts` with the same GL discipline (WebGL2, first-frames
 * `getError()` self-disable). Per group it draws, outside in, the accent glow,
 * an accent rim, the opaque casing and the gap; the survey layer above then
 * paints the feature, in its own data color, into the gap.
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
  bindVec3,
  bindFloat,
} from './glProgram';

/** Clean frames to validate with `gl.getError()` (a pipeline stall each). */
const MAX_CHECKED_FRAMES = 5;

/** Peak of a beat, relative to the steady glow: how much farther it reaches,
 *  and the strength it rises to. */
const PEAK_GLOW_REACH = 2;
const PEAK_GLOW_ALPHA = 1;
/** How much wider (CSS px) the rim is then. */
const PEAK_RIM_PX = 1.25;
/** Under the glow over imagery: a shade, so the light parts of the halo stand
 *  out on sand or roofs, where a glow alone cannot be seen. It reaches past the
 *  glow by the given px. */
const SHADE_COLOR: HaloRgb = [0.03, 0.03, 0.04];
const SHADE_ALPHA = 0.85;
const SHADE_EXTRA_PX = 5;
/** The ring of a beat (CSS px): how far it travels from the rim, half its width,
 *  and its strength as it leaves. */
const RING_TRAVEL_PX = 32;
const RING_HALF_WIDTH_PX = 1.25;
const RING_ALPHA = 0.95;

export interface FocusHaloRenderData {
  buffers: FocusHaloBuffers;
  /** devicePixelRatio the CSS-px style sizes are scaled by. */
  dpr: number;
  /** What the halo is drawn on. Imagery holds dark and bright spots side by
   *  side, so there the glow gets a shade under it. */
  canvas: HaloCanvas;
}

export type HaloCanvas = 'dark' | 'light' | 'imagery';

export const HALO_LINE_UNIFORMS = [
  'u_matrix', 'u_viewport', 'u_grow', 'u_spread', 'u_px', 'u_offset_px', 'u_color', 'u_darken',
] as const;
export const HALO_LINE_ATTRIBS = [
  'a_pos_a', 'a_pos_b', 'a_endpoint', 'a_side', 'a_inner', 'a_move_a', 'a_move_b',
] as const;
export const HALO_CIRCLE_UNIFORMS = [...HALO_LINE_UNIFORMS, 'u_ring'] as const;
export const HALO_CIRCLE_ATTRIBS = ['a_center', 'a_corner', 'a_inner', 'a_move'] as const;

type BufferName =
  | 'posA' | 'posB' | 'endpoint' | 'side' | 'lineInner' | 'moveA' | 'moveB' | 'lineIndex'
  | 'center' | 'corner' | 'circleInner' | 'move' | 'circleIndex';

/** One draw of one group, in CSS px: a solid shape `grow` px outside the gap, or
 *  one that fades out over the next `spread` px. */
interface HaloPass {
  grow: number;
  spread: number;
  color: HaloRgb;
  alpha: number;
  blend: 'solid' | 'lighten' | 'darken';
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
  private attribSlots = 0;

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
    this.attribSlots = gl.getParameter(gl.MAX_VERTEX_ATTRIBS) as number;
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
    const { line, circle, lineInner, circleInner, moveA, moveB, move } = this.data.buffers;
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
      lineInner: vertex(lineInner),
      moveA: vertex(moveA),
      moveB: vertex(moveB),
      lineIndex: index(line.indices),
      center: vertex(circle.center),
      corner: vertex(circle.corner),
      circleInner: vertex(circleInner),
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
    // The halo is the first survey layer of a frame, so it finds the slots the
    // last frame's layers left enabled. An edit has deleted their buffers by now,
    // and a draw with such a slot fails with an error the next layer to look
    // would take for its own.
    for (let slot = 0; slot < this.attribSlots; slot++) gl.disableVertexAttribArray(slot);
    for (const range of data.buffers.ranges) this.drawGroup(gl, matrix, range, data);
    this.checkFrameError(gl);
  }

  private drawGroup(
    gl: WebGL2RenderingContext,
    matrix: Float32Array,
    range: HaloRange,
    { dpr, canvas }: FocusHaloRenderData,
  ): void {
    const { casingPx, rimPx, glowPx, glowAlpha, gap, casing, accent, pulses } = range.style;
    const { strength, ring } = pulses ? this.pulse : STEADY_FRAME;
    const draw = (pass: HaloPass): void => this.draw(gl, matrix, range, dpr, pass);
    const rim = casingPx + (rimPx > 0 ? rimPx + PEAK_RIM_PX * strength : 0);
    const reach = glowPx * (1 + (PEAK_GLOW_REACH - 1) * strength);
    // Ease out: the ring leaves fast and slows down as it fades.
    const travel = rim + (1 - (1 - ring) * (1 - ring)) * RING_TRAVEL_PX;
    const ringOf = (halfWidth: number, alpha: number): HaloPass['ring'] =>
      ring > 0 ? [travel, halfWidth, alpha * (1 - ring)] : NO_RING;

    if (canvas === 'imagery') {
      draw({
        grow: rim,
        spread: reach + SHADE_EXTRA_PX,
        color: SHADE_COLOR,
        alpha: SHADE_ALPHA,
        blend: 'darken',
        ring: ringOf(RING_HALF_WIDTH_PX + 1.25, SHADE_ALPHA),
      });
    }
    draw({
      grow: rim,
      spread: reach,
      color: accent,
      alpha: glowAlpha + (PEAK_GLOW_ALPHA - glowAlpha) * strength,
      blend: canvas === 'light' ? 'darken' : 'lighten',
      ring: ringOf(RING_HALF_WIDTH_PX, RING_ALPHA),
    });
    const solid = { spread: 0, alpha: 1, blend: 'solid', ring: NO_RING } as const;
    if (rimPx > 0) draw({ ...solid, grow: rim, color: accent });
    draw({ ...solid, grow: casingPx, color: casing });
    draw({ ...solid, grow: 0, color: gap });
  }

  private draw(
    gl: WebGL2RenderingContext,
    matrix: Float32Array,
    range: HaloRange,
    dpr: number,
    pass: HaloPass,
  ): void {
    const gpu = this.gpu!;
    // Fading passes union overlapping shapes; `solid` leaves MapLibre's own blend.
    gl.blendEquation(pass.blend === 'solid' ? gl.FUNC_ADD : pass.blend === 'darken' ? gl.MIN : gl.MAX);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const setUniforms = (u: UniformMap<typeof HALO_LINE_UNIFORMS>): void => {
      gl.uniformMatrix4fv(u.u_matrix, false, matrix);
      gl.uniform2f(u.u_viewport, gl.drawingBufferWidth, gl.drawingBufferHeight);
      gl.uniform1f(u.u_grow, pass.grow * dpr);
      gl.uniform1f(u.u_spread, pass.spread * dpr);
      gl.uniform1f(u.u_px, dpr);
      gl.uniform2f(u.u_offset_px, this.offsetX, this.offsetY);
      gl.uniform4f(u.u_color, ...pass.color, pass.alpha);
      gl.uniform1f(u.u_darken, pass.blend === 'darken' ? 1 : 0);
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
      bindVec3(gl, a.a_inner, gpu.lineInner);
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
      gl.uniform3f(uniforms.u_ring, pass.ring[0] * dpr, pass.ring[1] * dpr, pass.ring[2]);
      bindVec2(gl, a.a_center, gpu.center);
      bindVec2(gl, a.a_corner, gpu.corner);
      bindFloat(gl, a.a_inner, gpu.circleInner);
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
