/**
 * GLSL ES 3.00 sources for the FOCUS-HALO layer: the outline around the
 * selected / hovered station, shot or line, drawn UNDER the survey geometry.
 *
 * Every pass is one shape (the capsule of `shaders.ts`, or a disc) in one
 * uniform color. `u_spread` = 0 fills it solid to `u_radius` with an AA edge
 * (casing, gap); `u_spread` > 0 fades it out over that many px beyond
 * `u_radius` (glow). `u_offset_px` is the live drag delta, as in
 * `ghostShaders.ts`. All px are DEVICE pixels.
 */

/**
 * `haloColor` encodes one coverage value for the blend the pass uses. The glow
 * unions overlapping shapes with MAX, so a joint is no brighter than the shape
 * body. MAX cannot show anything on a light canvas, so there the glow uses MIN
 * and fades from white (`u_darken` = 1), which MIN leaves alone.
 */
const HALO_FRAGMENT_COMMON = `uniform float u_radius;
uniform float u_spread;
uniform float u_aa;
uniform vec4 u_color;
uniform float u_darken;
float haloCoverage(float dist) {
  if (u_spread <= 0.0) return clamp((u_radius - dist) / u_aa + 0.5, 0.0, 1.0);
  float t = clamp(1.0 - (dist - u_radius) / u_spread, 0.0, 1.0);
  return t * t * (3.0 - 2.0 * t);
}
vec4 haloColor(float coverage) {
  float a = u_color.a * coverage;
  vec4 lighten = vec4(u_color.rgb * a, a);
  vec4 darken = vec4(mix(vec3(1.0), u_color.rgb, a), 1.0);
  return mix(lighten, darken, u_darken);
}`;

export const HALO_LINE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_radius;
uniform float u_spread;
uniform float u_aa;
uniform vec2 u_offset_px;
in vec2 a_pos_a;
in vec2 a_pos_b;
in float a_endpoint;
in float a_side;
in float a_move_a;
in float a_move_b;
out float v_perp;
out float v_along;
out float v_len;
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
  float outset = u_radius + u_spread + u_aa;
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
out vec4 fragColor;
void main() {
  // Capsule SDF: distance to the segment [0, v_len].
  float dist = length(vec2(v_along - clamp(v_along, 0.0, v_len), v_perp));
  fragColor = haloColor(haloCoverage(dist));
}`;

export const HALO_CIRCLE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_radius;
uniform float u_spread;
uniform float u_aa;
uniform vec2 u_offset_px;
uniform vec3 u_ring;
in vec2 a_center;
in vec2 a_corner;
in float a_move;
out vec2 v_offset;
void main() {
  vec4 c = u_matrix * vec4(a_center, 0.0, 1.0);
  vec2 sc = c.xy / c.w + vec2(1.0, -1.0) * (a_move * u_offset_px) / u_viewport * 2.0;
  float ext = max(u_radius + u_spread, u_ring.x + u_ring.y) + u_aa;
  vec2 offsetPx = a_corner * ext;
  gl_Position = vec4((sc + offsetPx / u_viewport * 2.0) * c.w, c.z, c.w);
  v_offset = offsetPx;
}`;

/** `u_ring` = (radius px, half width px, alpha) of the ring that leaves a
 *  selected station on every pulse; alpha 0 = no ring. */
export const HALO_CIRCLE_FRAGMENT_SRC = `#version 300 es
precision highp float;
${HALO_FRAGMENT_COMMON}
uniform vec3 u_ring;
in vec2 v_offset;
out vec4 fragColor;
void main() {
  float d = length(v_offset);
  float ring = clamp((u_ring.y - abs(d - u_ring.x)) / u_aa + 0.5, 0.0, 1.0) * u_ring.z;
  fragColor = haloColor(max(haloCoverage(d), ring));
}`;
