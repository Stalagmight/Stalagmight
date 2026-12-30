/**
 * GLSL ES 3.00 sources for the FOCUS-HALO layer: the outline around the
 * selected / hovered station, shot or line, drawn UNDER the survey geometry.
 *
 * Each feature carries the radius of the gap it sits in (`a_inner`, CSS px), so
 * the outline hugs a thin stroke and a wide station marker alike. A pass grows
 * that shape by `u_grow` and fills it in one color: solid with an AA edge
 * (`u_spread` = 0: rim, casing, gap), or fading out over `u_spread` px beyond it
 * (glow, shade). `u_offset_px` is the live drag delta, as in `ghostShaders.ts`.
 * `u_px` is the device px per CSS px, which is also the AA width; every other px
 * uniform is in DEVICE pixels.
 */
import { glslFloat } from './shaders';

/** Reach (CSS px) of the curve that blends a stroke's outline into the wider one
 *  around the station marker at its end. */
const FILLET_PX = 6;

/**
 * `haloColor` encodes one coverage value for the blend the pass uses. Fading
 * passes union overlapping shapes with MAX, so a joint is no brighter than the
 * shape body. MAX can only lighten; a pass that has to darken (`u_darken` = 1)
 * uses MIN and fades from white, which MIN leaves alone.
 */
const HALO_FRAGMENT_COMMON = `uniform float u_grow;
uniform float u_spread;
uniform float u_px;
uniform vec4 u_color;
uniform float u_darken;
// d: px outside the feature's gap (negative inside it).
float haloCoverage(float d) {
  float edge = d - u_grow;
  if (u_spread <= 0.0) return clamp(0.5 - edge / u_px, 0.0, 1.0);
  float t = clamp(1.0 - edge / u_spread, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec4 haloColor(float coverage) {
  float a = u_color.a * coverage;
  vec4 over = vec4(u_color.rgb * a, a);
  vec4 darken = vec4(mix(vec3(1.0), u_color.rgb, a), 1.0);
  return mix(over, darken, u_darken);
}`;

export const HALO_LINE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_grow;
uniform float u_spread;
uniform float u_px;
uniform vec2 u_offset_px;
in vec2 a_pos_a;
in vec2 a_pos_b;
in float a_endpoint;
in float a_side;
in vec3 a_inner;
in float a_move_a;
in float a_move_b;
out float v_perp;
out float v_along;
out float v_len;
flat out vec3 v_inner;
void main() {
  vec4 pa = u_matrix * vec4(a_pos_a, 0.0, 1.0);
  vec4 pb = u_matrix * vec4(a_pos_b, 0.0, 1.0);
  // Screen +y is DOWN, NDC +y is UP, so the drag delta flips y.
  vec2 sa = pa.xy / pa.w + vec2(1.0, -1.0) * (a_move_a * u_offset_px) / u_viewport * 2.0;
  vec2 sb = pb.xy / pb.w + vec2(1.0, -1.0) * (a_move_b * u_offset_px) / u_viewport * 2.0;
  vec4 baseA = vec4(sa * pa.w, pa.z, pa.w);
  vec4 baseB = vec4(sb * pb.w, pb.z, pb.w);
  // Guard a zero-length segment so the direction is never NaN.
  vec2 segPx = (sb - sa) * u_viewport * 0.5;
  float segLen = length(segPx);
  vec2 dir = (segLen > 0.0001) ? (segPx / segLen) : vec2(1.0, 0.0);
  vec2 normal = vec2(-dir.y, dir.x);
  vec4 base = (a_endpoint < 0.5) ? baseA : baseB;
  v_inner = a_inner * u_px;
  // The widest of stroke and markers, plus the most the fillet can add to it.
  float reach = max(v_inner.x, max(v_inner.y, v_inner.z)) + ${glslFloat(FILLET_PX / 2)} * u_px;
  float outset = reach + u_grow + u_spread + u_px;
  float capSign = (a_endpoint < 0.5) ? -1.0 : 1.0;
  vec2 offsetPx = normal * a_side * outset + dir * capSign * outset;
  vec2 offsetClip = offsetPx / u_viewport * 2.0 * base.w;
  gl_Position = vec4(base.xy + offsetClip, base.z, base.w);
  v_perp = a_side * outset;
  v_along = ((a_endpoint < 0.5) ? 0.0 : segLen) + capSign * outset;
  v_len = segLen;
}`;

export const HALO_LINE_FRAGMENT_SRC = `#version 300 es
precision highp float;
${HALO_FRAGMENT_COMMON}
in float v_perp;
in float v_along;
in float v_len;
flat in vec3 v_inner;
out vec4 fragColor;
// Union of two outlines, with the notch between them rounded off.
float smoothUnion(float a, float b) {
  float k = ${glslFloat(FILLET_PX)} * u_px;
  float h = max(k - abs(a - b), 0.0) / k;
  return min(a, b) - h * h * k * 0.25;
}
void main() {
  // Capsule SDF: distance to the segment [0, v_len].
  float d = length(vec2(v_along - clamp(v_along, 0.0, v_len), v_perp)) - v_inner.x;
  // A marker narrower than the stroke is inside it already.
  if (v_inner.y > v_inner.x) d = smoothUnion(d, length(vec2(v_along, v_perp)) - v_inner.y);
  if (v_inner.z > v_inner.x) d = smoothUnion(d, length(vec2(v_along - v_len, v_perp)) - v_inner.z);
  fragColor = haloColor(haloCoverage(d));
}`;

export const HALO_CIRCLE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_grow;
uniform float u_spread;
uniform float u_px;
uniform vec2 u_offset_px;
uniform vec3 u_ring;
in vec2 a_center;
in vec2 a_corner;
in float a_inner;
in float a_move;
out vec2 v_offset;
flat out float v_inner;
void main() {
  vec4 c = u_matrix * vec4(a_center, 0.0, 1.0);
  vec2 sc = c.xy / c.w + vec2(1.0, -1.0) * (a_move * u_offset_px) / u_viewport * 2.0;
  v_inner = a_inner * u_px;
  float ext = v_inner + max(u_grow + u_spread, u_ring.x + u_ring.y) + u_px;
  vec2 offsetPx = a_corner * ext;
  gl_Position = vec4((sc + offsetPx / u_viewport * 2.0) * c.w, c.z, c.w);
  v_offset = offsetPx;
}`;

/** `u_ring` = (px outside the gap, half width px, alpha) of the ring that leaves
 *  a selected station on every pulse; alpha 0 = no ring. */
export const HALO_CIRCLE_FRAGMENT_SRC = `#version 300 es
precision highp float;
${HALO_FRAGMENT_COMMON}
uniform vec3 u_ring;
in vec2 v_offset;
flat in float v_inner;
out vec4 fragColor;
void main() {
  float d = length(v_offset) - v_inner;
  float ring = clamp((u_ring.y - abs(d - u_ring.x)) / u_px + 0.5, 0.0, 1.0) * u_ring.z;
  fragColor = haloColor(max(haloCoverage(d), ring));
}`;
