/**
 * 20-sky-atmosphere / sky-glsl
 *
 * One analytic sky, shared by three consumers so they can never disagree:
 *   1. the sky dome mesh (what the camera sees)
 *   2. the equirect bake that feeds PMREM (what every PBR material reflects)
 *   3. the depth-fog post pass (aerial perspective fades objects into the sky
 *      that is *directly behind them*, which is what sells distance)
 *
 * Everything here is a plain GLSL string; the module owns the uniform objects
 * and passes the SAME uniform object references into every material, so one
 * write updates all three consumers.
 */

/** Uniform block. Declared once, included by every consumer. */
export const SKY_UNIFORMS_GLSL = /* glsl */`
uniform vec3  uSunDir;        // unit vector toward the sun (may be below horizon)
uniform vec3  uZenith;        // linear radiance straight up
uniform vec3  uHorizon;       // linear radiance at the horizon, away from the sun
uniform vec3  uHorizonHot;    // linear radiance at the horizon, toward the sun
uniform vec3  uGroundCol;     // below-horizon fill
uniform vec3  uGlowCol;       // colour of the scattering glow around the sun
uniform vec3  uDiscCol;       // sun disc radiance (HDR, drives bloom)
uniform vec3  uHazeCol;       // marine-layer / cloud radiance
uniform vec4  uGradient;      // x zenith->horizon exp, y band ceiling (sin el), z tight-glow exp, w azimuth exp
uniform vec4  uGlow;          // x tight strength, y mie strength, z mie g, w hot-band floor
uniform vec4  uSunShape;      // x cos(outer), y cos(inner), z disc visibility, w below-horizon fade depth (sin el)
uniform vec4  uHaze;          // x band strength, y band height, z cloud cover, w cloud scale
uniform float uStars;
uniform float uSkyTime;
`;

/**
 * The sky itself.
 *
 *   skyRadiance(dir, sunScale)  linear radiance, sunScale 0 kills the disc
 *                               (used by the fog pass — you do not want the sun
 *                               disc smeared onto every distant building).
 */
export const SKY_FUNCS_GLSL = /* glsl */`
float skyHash21(vec2 p) {
  p = fract(p * vec2(127.31, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float skyNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  float a = skyHash21(i);
  float b = skyHash21(i + vec2(1.0, 0.0));
  float c = skyHash21(i + vec2(0.0, 1.0));
  float d = skyHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float skyFbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  for (int i = 0; i < 5; i++) {
    v += a * skyNoise(p);
    p = p * 2.02 + vec2(13.7, 7.3);
    a *= 0.5;
  }
  return v;
}

float skyHG(float c, float g) {
  float g2 = g * g;
  return (1.0 - g2) / (12.566370614 * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}

vec3 skyRadiance(vec3 rawDir, float sunScale) {
  vec3 d = normalize(rawDir);
  float y = d.y;
  float up = clamp(y, 0.0, 1.0);
  float cg = dot(d, uSunDir);

  // Toward-the-sun weight, used to bias the warm horizon into the sun's azimuth
  // instead of ringing the whole compass with orange.
  float azW = pow(clamp(cg * 0.5 + 0.5, 0.0, 1.0), uGradient.w);

  // Vertical gradient: deep overhead -> pale/warm at the horizon.
  float g = pow(1.0 - up, uGradient.x);
  vec3 col = mix(uZenith, uHorizon, g);

  // The warm band along the horizon. A smoothstep with an explicit ceiling, not
  // a power of (1-up): the reference dusk sky is unambiguously blue above about
  // 18 degrees and unambiguously brown below 8, and a power curve cannot do
  // both — it either leaks warmth into the zenith or never fully commits to
  // brown at the bottom.
  float band = pow(smoothstep(uGradient.y, 0.0, up), 1.35);
  col = mix(col, uHorizonHot, band * mix(uGlow.w, 1.0, azW));

  // Scattering around the sun: a tight core, a Mie halo, and a medium lobe.
  // The pedestal of each Henyey-Greenstein lobe is subtracted off — leave it in
  // and the "halo" quietly tints the entire dome, which turns a deep blue dusk
  // zenith into flat maroon.
  float tight = pow(clamp(cg, 0.0, 1.0), uGradient.z);
  float mieN = max(skyHG(cg, uGlow.z) - skyHG(0.30, uGlow.z), 0.0);
  float wideN = max(skyHG(cg, 0.55) - skyHG(0.10, 0.55), 0.0);
  col += uGlowCol * (tight * uGlow.x + mieN * uGlow.y + wideN * uGlow.y * 0.40);

  // Marine layer: a lumpy bright band sitting on the horizon. Parametrised by
  // azimuth/elevation (not a projected plane) so it cannot blow up at y -> 0.
  float azimuth = atan(d.z, d.x);
  vec2 bandUv = vec2(azimuth * 2.6, y * 9.0);
  float bn = skyFbm(bandUv * 1.6 + vec2(uSkyTime * 0.010, uSkyTime * 0.004));
  float layer = smoothstep(uHaze.y, -0.02, y) * uHaze.x * (0.30 + 1.25 * bn * bn);
  layer = clamp(layer, 0.0, 1.0);
  col = mix(col, uHazeCol * (0.80 + 0.55 * azW), layer);

  // Cloud deck. Plane projection, clamped so the near-horizon frequencies stay
  // sane, faded out low where the marine layer takes over.
  if (uHaze.z > 0.001) {
    float hi = smoothstep(0.03, 0.30, y);
    vec2 pp = clamp(d.xz / max(y, 0.05), -26.0, 26.0) * uHaze.w;
    float cn = skyFbm(pp + vec2(uSkyTime * 0.02, uSkyTime * 0.008));
    float cover = smoothstep(0.42, 0.86, cn) * uHaze.z * hi;
    vec3 cloudCol = uHazeCol * (0.92 + 0.75 * azW);
    col = mix(col, cloudCol, clamp(cover, 0.0, 1.0));
  }

  // Stars, only once the sun is properly down.
  if (uStars > 0.001) {
    vec3 sp = d * 190.0;
    vec3 id = floor(sp);
    vec3 f = fract(sp) - 0.5;
    float h = fract(sin(dot(id, vec3(12.9898, 78.233, 37.719))) * 43758.5453);
    float mag = fract(h * 91.7);
    float pick = step(0.9955, h);
    float star = pick * smoothstep(0.30, 0.02, length(f)) * (0.35 + 0.9 * mag);
    col += vec3(0.78, 0.85, 1.0) * star * uStars * smoothstep(0.02, 0.34, y);
  }

  // Sun disc last, so nothing tints it.
  float disc = smoothstep(uSunShape.x, uSunShape.y, cg);
  col += uDiscCol * disc * uSunShape.z * sunScale;

  // Below the horizon the dome becomes ground haze: this hides the disc once the
  // sun has set and keeps the skyline from glowing from beneath.
  //
  // At twilight the falloff has to be SLOW. This function is also what the
  // aerial-perspective pass converges distant geometry onto, and a street's
  // vanishing point sits a few degrees BELOW eye level — with the old 3-degree
  // cliff, every distant surface down the road resolved to flat ground colour
  // and the sunset band died two degrees under the horizontal. That is what
  // turned a twilight into grey milk at the one place in frame where it should
  // be brightest. uSunShape.w fades it over ~11 degrees once the sun is down,
  // which lets the warm band survive along the road while still extinguishing
  // the dome long before anything renders under it. With the sun UP the fade
  // stays tight (the band there is a bright sky, and letting it leak below the
  // horizontal would wash out the far end of a daylight street).
  float below = smoothstep(-0.075 * uSunShape.w, -uSunShape.w, y);
  col = mix(col, uGroundCol, below);

  return max(col, vec3(0.0));
}
`;

/** Vertex shader for the camera-locked sky dome: local position IS the direction. */
export const DOME_VERT_GLSL = /* glsl */`
varying vec3 vDir;
void main() {
  vDir = position;
  gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
}
`;

export const DOME_FRAG_GLSL = /* glsl */`
varying vec3 vDir;
${SKY_UNIFORMS_GLSL}
${SKY_FUNCS_GLSL}
void main() {
  gl_FragColor = vec4(skyRadiance(vDir, 1.0), 1.0);
  // These two are no-ops when this module's composer owns the frame (rendering
  // into a linear HDR target), and do the ACES + sRGB encode when it does not
  // — e.g. ?nopost=1, or if the post chain failed to build. Without them the
  // dome writes raw radiance straight at the canvas and the sky renders black.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/** Fullscreen equirect bake -> PMREM source. */
export const EQUIRECT_VERT_GLSL = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const EQUIRECT_FRAG_GLSL = /* glsl */`
varying vec2 vUv;
uniform float uEnvSunClamp;
uniform float uEnvSaturation;
uniform vec3  uEnvTint;
${SKY_UNIFORMS_GLSL}
${SKY_FUNCS_GLSL}
void main() {
  // three's equirect sampling: u = atan(d.z, d.x) mapped to [0,1] with +0.5,
  // v = asin(d.y) mapped so v=1 is up. Match it exactly or reflections rotate.
  float phi = (vUv.x - 0.5) * 6.283185307;
  float theta = (vUv.y - 0.5) * 3.141592653;
  vec3 d = vec3(cos(theta) * cos(phi), sin(theta), cos(theta) * sin(phi));
  vec3 c = skyRadiance(d, 1.0);
  // Pull some saturation out of the environment. A physically pure blue sky IBL
  // renders every daylight shadow navy; the reference's shadowed asphalt is a
  // warm neutral, because in a real street half the fill is bounce off sunlit
  // surfaces, which this single-bounce sky map has no way to know about.
  float lum = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(lum), c, uEnvSaturation);
  // ...and desaturating alone only gets you a GREY shadow. Reference 01's
  // shaded brick measures R-B -7 and its shaded kerb +26, i.e. the fill in a
  // sunlit street is warm-neutral, not neutral: the bounce that fills a shadow
  // has already been multiplied by a sunlit wall. uEnvTint is that missing
  // bounce — a hue, applied after the desaturation so it survives it.
  c *= uEnvTint;
  // A raw HDR sun disc in the PMREM turns into fireflies on every rough metal in
  // the city; clamp it but keep it far brighter than the sky so speculars aim.
  gl_FragColor = vec4(min(max(c, vec3(0.0)), vec3(uEnvSunClamp)), 1.0);
}
`;
