/**
 * GLSL ES 3.00 shader sources for the ruler's measured path: capsules for the
 * shots and discs for the ends, each pass in one flat color. `u_band` limits a
 * line pass to the hollow bands of the scale bar, counted in meters of cave
 * line from the start of the measurement (`a_from_a`).
 *
 * Positions are anchor-relative mercator (see `mercator.ts`), so a zoom needs
 * no rebuild. The capsule extrusion and edge feather match `shaders.ts`
 * (adapted from MapLibre GL JS line shaders, BSD-3-Clause; see that file). All
 * px are DEVICE pixels; `u_viewport` is `[drawingBufferWidth, drawingBufferHeight]`.
 */

export const MEASURE_LINE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_half_width;
uniform float u_aa;
in vec2 a_pos_a;
in vec2 a_pos_b;
in float a_endpoint;
in float a_side;
in vec2 a_from_a;
out vec2 v_from_a;
out float v_perp;
out float v_along;
out float v_len;
void main() {
  vec4 pa = u_matrix * vec4(a_pos_a, 0.0, 1.0);
  vec4 pb = u_matrix * vec4(a_pos_b, 0.0, 1.0);
  vec2 sa = pa.xy / pa.w;
  vec2 sb = pb.xy / pb.w;
  // Screen-pixel A->B vector, unit direction, and perpendicular normal. Guard a
  // zero-length (coincident-endpoint) segment so normalize() never yields NaN.
  vec2 segPx = (sb - sa) * u_viewport * 0.5;
  float segLen = length(segPx);
  vec2 dir = (segLen > 0.0001) ? (segPx / segLen) : vec2(1.0, 0.0);
  vec2 normal = vec2(-dir.y, dir.x);
  vec4 base = (a_endpoint < 0.5) ? pa : pb;
  float outset = u_half_width + u_aa;
  // Round caps: extrude by outset ALONG the segment past each endpoint (A verts
  // backward, B verts forward) plus the perpendicular width offset, so the
  // fragment's capsule SDF has room to round the ends. Vertex count unchanged.
  float capSign = (a_endpoint < 0.5) ? -1.0 : 1.0;
  vec2 offsetPx = normal * a_side * outset + dir * capSign * outset;
  vec2 offsetClip = offsetPx / u_viewport * 2.0 * base.w;
  gl_Position = vec4(base.xy + offsetClip, base.z, base.w);
  v_perp = a_side * outset;
  v_along = ((a_endpoint < 0.5) ? 0.0 : segLen) + capSign * outset;
  v_len = segLen;
  v_from_a = a_from_a;
}`;

export const MEASURE_LINE_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform float u_half_width;
uniform float u_aa;
uniform vec4 u_color;
// Band length in meters; 0 draws the whole path.
uniform float u_band;
in vec2 v_from_a;
in float v_perp;
in float v_along;
in float v_len;
out vec4 fragColor;
void main() {
  float outset = u_half_width + u_aa;
  // Capsule SDF: distance to the segment [0, v_len]; past an endpoint it is the
  // radial distance to that endpoint, rounding the cap with the same feather.
  float alongClamp = clamp(v_along, 0.0, v_len);
  float dist = length(vec2(v_along - alongClamp, v_perp));
  float alpha = clamp(min(dist + u_aa, outset - dist) / u_aa, 0.0, 1.0);
  if (u_band > 0.0) {
    // Keep only the hollow bands: every second one, the first being solid.
    float len = max(v_len, 0.0001);
    float metersPerPx = max((v_from_a.y - v_from_a.x) / len, 0.000001);
    // Count on through the round cap, so it matches the shot it overlaps.
    float fromA = v_from_a.x + v_along * metersPerPx;
    float toCenter = abs(mod(fromA - 0.5 * u_band, 2.0 * u_band) - u_band);
    float insidePx = (0.5 * u_band - toCenter) / metersPerPx;
    alpha *= clamp(insidePx / u_aa + 0.5, 0.0, 1.0);
    // A steep shot is short on the plan: once its bands would blur, stay solid.
    alpha *= smoothstep(1.5, 3.0, u_band / metersPerPx / u_aa);
  }
  float a = u_color.a * alpha;
  fragColor = vec4(u_color.rgb * a, a);
}`;

export const MEASURE_CIRCLE_VERTEX_SRC = `#version 300 es
precision highp float;
uniform mat4 u_matrix;
uniform vec2 u_viewport;
uniform float u_radius;
uniform float u_aa;
in vec2 a_center;
in vec2 a_corner;
out vec2 v_offset;
void main() {
  vec4 c = u_matrix * vec4(a_center, 0.0, 1.0);
  float ext = u_radius + u_aa;
  vec2 offsetPx = a_corner * ext;
  vec2 offsetClip = offsetPx / u_viewport * 2.0 * c.w;
  gl_Position = vec4(c.xy + offsetClip, c.z, c.w);
  v_offset = offsetPx;
}`;

export const MEASURE_CIRCLE_FRAGMENT_SRC = `#version 300 es
precision highp float;
uniform float u_radius;
uniform float u_aa;
uniform vec4 u_color;
in vec2 v_offset;
out vec4 fragColor;
void main() {
  float d = length(v_offset);
  // Filled disc with the same last-u_aa-px edge feather the bulk stations use.
  float alpha = clamp((u_radius - d) / u_aa + 0.5, 0.0, 1.0);
  float a = u_color.a * alpha;
  fragColor = vec4(u_color.rgb * a, a);
}`;
