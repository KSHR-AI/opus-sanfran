/**
 * 20-sky-atmosphere / post
 *
 * The frame: scene -> HDR target -> depth fog -> bloom -> tonemap + grade.
 *
 * Written by hand rather than assembled out of EffectComposer passes for two
 * reasons: the fog pass needs the scene's depth texture (composer ping-pong
 * targets share one), and the tonemap has to happen exactly once, in a place
 * this module controls, because everything else in the city is graded by it.
 *
 * Anti-aliasing is supersampling: the scene renders 1.4-2x oversized and the
 * composite pass resolves it with a bilinear tap that lands exactly between
 * texels. Jagged rooflines against a smooth dusk gradient are the loudest
 * "this is a toy" tell there is, and MSAA + a depth texture is a resolve path
 * that quietly breaks on some drivers.
 */

import { FullScreenQuad } from 'three/addons/postprocessing/Pass.js';
import { SKY_UNIFORMS_GLSL, SKY_FUNCS_GLSL } from './sky-glsl.js';

const QUAD_VERT = /* glsl */`
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

/* --------------------------------------------------------------- fog pass -- */

const FOG_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform mat4 uProjInv;
uniform mat4 uCamToWorld;
uniform vec3 uCamPos;
uniform vec4 uFogA;      // x aerial density, y aerial start, z marine density, w marine falloff
uniform vec4 uFogB;      // x max aerial, y marine base height, z noise scale, w max marine
uniform vec4 uFogC;      // x marine start distance, y marine fade length
uniform vec4 uAO;        // x strength, y world radius, z bias, w falloff power
uniform mat4 uProj;
uniform vec2 uResolution;
uniform float uFogTime;
${SKY_UNIFORMS_GLSL}
${SKY_FUNCS_GLSL}

vec3 viewFromDepth(vec2 uv, float depth) {
  vec4 ndc = vec4(uv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0);
  vec4 v = uProjInv * ndc;
  return v.xyz / v.w;
}

// 12 points on a spiral, pushed into the hemisphere with increasing radius so
// the near field is sampled densely and the far field still reaches.
const vec3 AO_KERNEL[12] = vec3[12](
  vec3( 0.5381, 0.1856, 0.4319), vec3(-0.1379, 0.2486, 0.4430),
  vec3(-0.3371, 0.5679, 0.0057), vec3(-0.6999,-0.0451, 0.0019),
  vec3( 0.0689,-0.1598, 0.8547), vec3( 0.0560, 0.0069, 0.1843),
  vec3(-0.0146, 0.1402, 0.0762), vec3( 0.0100,-0.1924, 0.0344),
  vec3(-0.3577,-0.5301, 0.4358), vec3(-0.3169, 0.1063, 0.0158),
  vec3( 0.0103,-0.5869, 0.0046), vec3(-0.0897,-0.4940, 0.3287)
);

float ambientOcclusion(vec2 uv, float depth, vec3 P) {
  // Normal from the depth gradient. Faceted at silhouettes, but the range check
  // below throws away exactly the samples where that would show.
  vec3 N = normalize(cross(dFdx(P), dFdy(P)));
  if (N.z < 0.0) N = -N;

  float ang = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.545) * 6.2831853;
  float ca = cos(ang), sa = sin(ang);
  vec3 rv = normalize(vec3(ca, sa, 0.35));
  vec3 T = normalize(rv - N * dot(rv, N));
  vec3 B = cross(N, T);
  float radius = uAO.y;

  float occ = 0.0;
  for (int i = 0; i < 12; i++) {
    vec3 k = AO_KERNEL[i];
    vec3 sp = P + (T * k.x + B * k.y + N * k.z) * radius;
    vec4 cl = uProj * vec4(sp, 1.0);
    if (cl.w <= 0.0) continue;
    vec2 suv = (cl.xy / cl.w) * 0.5 + 0.5;
    if (suv.x < 0.0 || suv.x > 1.0 || suv.y < 0.0 || suv.y > 1.0) continue;
    float sd = texture2D(tDepth, suv).x;
    if (sd >= 0.9999995) continue;
    float sz = viewFromDepth(suv, sd).z;
    float range = smoothstep(0.0, 1.0, radius / max(abs(P.z - sz), 1e-3));
    occ += step(sp.z + uAO.z, sz) * range;
  }
  return 1.0 - pow(occ / 12.0, uAO.w) * uAO.x;
}

void main() {
  vec4 src = texture2D(tDiffuse, vUv);
  float d = texture2D(tDepth, vUv).x;
  if (d >= 0.9999995) { gl_FragColor = src; return; }   // sky already IS atmosphere

  vec4 ndc = vec4(vUv * 2.0 - 1.0, d * 2.0 - 1.0, 1.0);
  vec4 vpos = uProjInv * ndc;
  vpos /= vpos.w;
  if (uAO.x > 0.001) src.rgb *= ambientOcclusion(vUv, d, vpos.xyz);
  vec3 world = (uCamToWorld * vec4(vpos.xyz, 1.0)).xyz;
  vec3 delta = world - uCamPos;
  float dist = length(delta);
  vec3 dir = delta / max(dist, 1e-4);

  // Aerial perspective: distant surfaces converge on the radiance of the sky
  // directly behind them, which is what makes a skyline sit *in* the air
  // instead of being pasted on it.
  float run = max(dist - uFogA.y, 0.0);
  float aerial = (1.0 - exp(-run * uFogA.x)) * uFogB.x;

  // Marine layer: analytic integral of an exponential height fog along the ray,
  // then broken up with noise so the bank rolls instead of filtering the frame.
  float k = uFogA.w;
  float c = uFogA.z * exp(-k * (uCamPos.y - uFogB.y));
  float t = k * dir.y * dist;
  float integ = (abs(t) < 1e-4) ? dist : dist * (1.0 - exp(-t)) / t;
  float marine = 1.0 - exp(-c * max(integ, 0.0));
  vec2 np = (uCamPos.xz + dir.xz * min(dist, 1200.0)) * uFogB.z;
  float n = skyFbm(np + vec2(uFogTime * 0.020, uFogTime * 0.008));
  // Hold the bank off the near field. Physically the fog is here too, but a
  // street ten metres away that is 20% sky-coloured just reads as washed-out;
  // the marine layer's job is to eat the hills, not the kerb.
  marine *= smoothstep(uFogC.x, uFogC.x + uFogC.y, dist);
  marine = clamp(marine * (0.45 + 1.1 * n), 0.0, uFogB.w);

  vec3 skyCol = skyRadiance(dir, 0.0);
  vec3 col = mix(src.rgb, skyCol, clamp(aerial, 0.0, 1.0));
  vec3 marineCol = mix(uHazeCol, skyCol, 0.45);
  col = mix(col, marineCol, marine);

  gl_FragColor = vec4(col, src.a);
}
`;

/* ------------------------------------------------------------- bloom pass -- */

const BRIGHT_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uTexel;
uniform vec3 uKnee;   // x threshold, y knee, z clamp
void main() {
  vec3 c = vec3(0.0);
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, -0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 0.5, -0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-0.5,  0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 0.5,  0.5)).rgb;
  c *= 0.25;
  c = min(c, vec3(uKnee.z));
  float l = max(c.r, max(c.g, c.b));
  float w = clamp((l - uKnee.x) / max(uKnee.y, 1e-4), 0.0, 1.0);
  gl_FragColor = vec4(c * w * w, 1.0);
}
`;

const DOWN_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;
uniform vec2 uTexel;
void main() {
  vec3 c = texture2D(tDiffuse, vUv).rgb * 0.25;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-1.0, -1.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 1.0, -1.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-1.0,  1.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 1.0,  1.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-1.0,  0.0)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 1.0,  0.0)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 0.0, -1.0)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + uTexel * vec2( 0.0,  1.0)).rgb * 0.0625;
  gl_FragColor = vec4(c, 1.0);
}
`;

const UP_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tDiffuse;   // the smaller mip being spread
uniform vec2 uTexel;
uniform float uRadius;
void main() {
  vec2 o = uTexel * uRadius;
  vec3 c = texture2D(tDiffuse, vUv).rgb * 0.25;
  c += texture2D(tDiffuse, vUv + vec2(-o.x, -o.y)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + vec2( 0.0, -o.y)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + vec2( o.x, -o.y)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + vec2(-o.x,  0.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + vec2( o.x,  0.0)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + vec2(-o.x,  o.y)).rgb * 0.0625;
  c += texture2D(tDiffuse, vUv + vec2( 0.0,  o.y)).rgb * 0.125;
  c += texture2D(tDiffuse, vUv + vec2( o.x,  o.y)).rgb * 0.0625;
  gl_FragColor = vec4(c, 1.0);
}
`;

/* --------------------------------------------------------- composite pass -- */

const COMPOSITE_FRAG = /* glsl */`
precision highp float;
varying vec2 vUv;
uniform sampler2D tScene;
uniform sampler2D tBloom;
uniform vec2 uSceneTexel;
uniform float uExposure;
uniform float uBloom;
uniform float uAspect;
uniform float uTime;
uniform vec3 uLift;
uniform vec4 uGrade;   // x saturation, y S-curve amount, z grain, w gain
uniform vec3 uVignette; // x inner, y outer, z darkness
uniform vec2 uShadow;   // x shadow gain, y knee luminance

vec3 acesFilm(vec3 color) {
  const mat3 IN = mat3(
    vec3(0.59719, 0.07600, 0.02840),
    vec3(0.35458, 0.90834, 0.13383),
    vec3(0.04823, 0.01566, 0.83777));
  const mat3 OUT = mat3(
    vec3( 1.60475, -0.10208, -0.00327),
    vec3(-0.53108,  1.10813, -0.07276),
    vec3(-0.07367, -0.00605,  1.07602));
  color *= uExposure / 0.6;
  color = IN * color;
  vec3 a = color * (color + 0.0245786) - 0.000090537;
  vec3 b = color * (0.983729 * color + 0.4329510) + 0.238081;
  color = OUT * (a / b);
  return clamp(color, 0.0, 1.0);
}

float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

void main() {
  // The scene target is supersampled; a single linear tap at the output pixel
  // centre lands exactly between texels and resolves the box average for free.
  vec3 hdr = texture2D(tScene, vUv).rgb;
  hdr += texture2D(tBloom, vUv).rgb * uBloom;

  vec3 c = acesFilm(hdr);

  float l = dot(c, vec3(0.2126, 0.7152, 0.0722));
  c = mix(vec3(l), c, uGrade.x);

  // Shadow gain. Raising exposure to open up a night street would take the sky
  // with it, and the sky is already matched to the reference to within a few
  // code values — so lift only what is below the knee and leave the gradient
  // and the light sources exactly where they are.
  c *= 1.0 + uShadow.x * (1.0 - smoothstep(0.0, uShadow.y, l));
  // Contrast as an S-curve that fixes both endpoints, NOT (c-0.5)*k+0.5. The
  // linear form drives everything below sRGB #2c negative, and clamping that at
  // zero silently crushes every shadow in the frame to pure black — which is
  // exactly the failure reference 06 does not have.
  c = clamp(c, 0.0, 1.0);
  c = mix(c, c * c * (3.0 - 2.0 * c), uGrade.y);
  c += uLift * (1.0 - smoothstep(0.0, 0.30, l));
  c *= uGrade.w;

  float r = length((vUv - 0.5) * vec2(uAspect, 1.0));
  float v = smoothstep(uVignette.x, uVignette.y, r);
  c *= mix(1.0, uVignette.z, v);

  float g = hash12(gl_FragCoord.xy + vec2(uTime * 37.0, uTime * 17.0)) - 0.5;
  c += g * uGrade.z * (1.0 - l * 0.6);

  c = clamp(c, 0.0, 1.0);
  // Manual sRGB encode: this material renders straight at the canvas and three
  // only injects the colour-space chunk into shaders that ask for it.
  vec3 lo = c * 12.92;
  vec3 hi = 1.055 * pow(max(c, vec3(1e-5)), vec3(0.41666)) - 0.055;
  gl_FragColor = vec4(mix(lo, hi, step(vec3(0.0031308), c)), 1.0);
}
`;

/* --------------------------------------------------------------- assembly -- */

const BLOOM_MIPS = 5;

export function createPost(ctx, skyUniforms, cfg) {
  const { THREE, renderer } = ctx;

  const size = renderer.getDrawingBufferSize(new THREE.Vector2());
  const state = {
    ss: 1,
    w: 0,
    h: 0,
    sceneRT: null,
    fogRT: null,
    mips: [],
    failed: false,
    time: 0,
  };

  const rtOpts = {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.LinearSRGBColorSpace,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    depthBuffer: false,
    stencilBuffer: false,
    generateMipmaps: false,
  };

  function pickSupersample(px) {
    if (px <= 1.45e6) return 2.0;      // 1280x720 and below -> 2x
    if (px <= 2.4e6) return 1.6;
    if (px <= 4.2e6) return 1.25;
    return 1.0;
  }

  const fogMat = new THREE.ShaderMaterial({
    uniforms: {
      ...skyUniforms,
      tDiffuse: { value: null },
      tDepth: { value: null },
      uProjInv: { value: new THREE.Matrix4() },
      uCamToWorld: { value: new THREE.Matrix4() },
      uCamPos: { value: new THREE.Vector3() },
      uFogA: { value: new THREE.Vector4(cfg.aerialDensity, cfg.aerialStart, cfg.marineDensity, cfg.marineFalloff) },
      uFogB: { value: new THREE.Vector4(cfg.aerialMax, cfg.marineBase, cfg.marineNoiseScale, cfg.marineMax) },
      uFogC: { value: new THREE.Vector4(cfg.marineStart, cfg.marineFade, 0, 0) },
      uAO: { value: new THREE.Vector4(cfg.aoStrength, cfg.aoRadius, cfg.aoBias, cfg.aoPower) },
      uProj: { value: new THREE.Matrix4() },
      uResolution: { value: new THREE.Vector2() },
      uFogTime: { value: 0 },
    },
    vertexShader: QUAD_VERT,
    fragmentShader: FOG_FRAG,
    depthTest: false,
    depthWrite: false,
  });

  const brightMat = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uKnee: { value: new THREE.Vector3(cfg.bloomThreshold, cfg.bloomKnee, cfg.bloomClamp) },
    },
    vertexShader: QUAD_VERT, fragmentShader: BRIGHT_FRAG, depthTest: false, depthWrite: false,
  });

  const downMat = new THREE.ShaderMaterial({
    uniforms: { tDiffuse: { value: null }, uTexel: { value: new THREE.Vector2() } },
    vertexShader: QUAD_VERT, fragmentShader: DOWN_FRAG, depthTest: false, depthWrite: false,
  });

  const upMat = new THREE.ShaderMaterial({
    uniforms: {
      tDiffuse: { value: null },
      uTexel: { value: new THREE.Vector2() },
      uRadius: { value: cfg.bloomRadius },
    },
    vertexShader: QUAD_VERT, fragmentShader: UP_FRAG, depthTest: false, depthWrite: false,
    blending: THREE.AdditiveBlending, transparent: true,
  });

  const compMat = new THREE.ShaderMaterial({
    uniforms: {
      tScene: { value: null },
      tBloom: { value: null },
      uSceneTexel: { value: new THREE.Vector2() },
      uExposure: { value: cfg.exposure },
      uBloom: { value: cfg.bloomStrength },
      uAspect: { value: 1 },
      uTime: { value: 0 },
      uLift: { value: new THREE.Vector3().fromArray(cfg.lift) },
      uGrade: { value: new THREE.Vector4(cfg.saturation, cfg.contrast, cfg.grain, cfg.gain) },
      uVignette: { value: new THREE.Vector3().fromArray(cfg.vignette) },
      uShadow: { value: new THREE.Vector2(cfg.shadowGain, cfg.shadowKnee) },
    },
    vertexShader: QUAD_VERT, fragmentShader: COMPOSITE_FRAG, depthTest: false, depthWrite: false,
  });

  const quad = new FullScreenQuad(fogMat);

  function disposeTargets() {
    if (state.sceneRT) { state.sceneRT.depthTexture?.dispose(); state.sceneRT.dispose(); }
    if (state.fogRT) state.fogRT.dispose();
    for (const m of state.mips) m.dispose();
    state.mips = [];
  }

  function resize(baseW, baseH) {
    state.ss = pickSupersample(baseW * baseH);
    const w = Math.max(2, Math.round(baseW * state.ss));
    const h = Math.max(2, Math.round(baseH * state.ss));
    disposeTargets();
    state.w = w; state.h = h;

    const depth = new THREE.DepthTexture(w, h);
    depth.format = THREE.DepthFormat;
    depth.type = THREE.UnsignedIntType;
    depth.minFilter = THREE.NearestFilter;
    depth.magFilter = THREE.NearestFilter;

    state.sceneRT = new THREE.WebGLRenderTarget(w, h, { ...rtOpts, depthBuffer: true, depthTexture: depth });
    state.fogRT = new THREE.WebGLRenderTarget(w, h, rtOpts);

    let mw = Math.max(2, w >> 1);
    let mh = Math.max(2, h >> 1);
    for (let i = 0; i < BLOOM_MIPS; i++) {
      state.mips.push(new THREE.WebGLRenderTarget(mw, mh, rtOpts));
      mw = Math.max(2, mw >> 1);
      mh = Math.max(2, mh >> 1);
    }

    fogMat.uniforms.tDepth.value = depth;
    compMat.uniforms.uAspect.value = baseW / Math.max(1, baseH);
    compMat.uniforms.uSceneTexel.value.set(1 / w, 1 / h);
  }

  function blit(material, target) {
    quad.material = material;
    renderer.setRenderTarget(target);
    renderer.clear(true, false, false);
    quad.render(renderer);
  }

  resize(size.x, size.y);

  const _size = new THREE.Vector2();

  function render(hostCtx, dt) {
    // Read the live ctx rather than the one captured at install: a camera piece
    // is entitled to swap ctx.camera, and the fog pass reconstructs world
    // position from that camera's matrices — using a stale one would fog every
    // pixel at the wrong distance.
    const scene = (hostCtx && hostCtx.scene) || ctx.scene;
    const camera = (hostCtx && hostCtx.camera) || ctx.camera;
    if (state.failed) {
      renderer.setRenderTarget(null);
      renderer.render(scene, camera);
      return;
    }
    const prevAutoClear = renderer.autoClear;
    try {
      // The bloom upsample accumulates additively into targets it must NOT
      // clear first, so every clear in this chain is explicit.
      renderer.autoClear = false;
      renderer.getDrawingBufferSize(_size);
      if (Math.round(_size.x * state.ss) !== state.w || Math.round(_size.y * state.ss) !== state.h) {
        resize(_size.x, _size.y);
      }
      state.time += dt;

      // 1. scene -> HDR + depth
      renderer.setRenderTarget(state.sceneRT);
      renderer.clear();
      renderer.render(scene, camera);

      // 2. aerial perspective + marine layer
      const fu = fogMat.uniforms;
      fu.tDiffuse.value = state.sceneRT.texture;
      fu.uProjInv.value.copy(camera.projectionMatrixInverse);
      fu.uProj.value.copy(camera.projectionMatrix);
      fu.uResolution.value.set(state.w, state.h);
      fu.uCamToWorld.value.copy(camera.matrixWorld);
      fu.uCamPos.value.setFromMatrixPosition(camera.matrixWorld);
      fu.uFogTime.value = state.time;
      blit(fogMat, state.fogRT);

      // 3. bloom: bright pass, downsample chain, additive tent upsample
      brightMat.uniforms.tDiffuse.value = state.fogRT.texture;
      brightMat.uniforms.uTexel.value.set(1 / state.w, 1 / state.h);
      blit(brightMat, state.mips[0]);

      for (let i = 1; i < state.mips.length; i++) {
        const src = state.mips[i - 1];
        downMat.uniforms.tDiffuse.value = src.texture;
        downMat.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
        blit(downMat, state.mips[i]);
      }
      for (let i = state.mips.length - 1; i > 0; i--) {
        const src = state.mips[i];
        upMat.uniforms.tDiffuse.value = src.texture;
        upMat.uniforms.uTexel.value.set(1 / src.width, 1 / src.height);
        quad.material = upMat;
        renderer.setRenderTarget(state.mips[i - 1]);
        quad.render(renderer);           // additive, no clear
      }

      // 4. tonemap + grade + resolve to the canvas
      compMat.uniforms.tScene.value = state.fogRT.texture;
      compMat.uniforms.tBloom.value = state.mips[0].texture;
      compMat.uniforms.uTime.value = state.time;
      quad.material = compMat;
      renderer.setRenderTarget(null);
      renderer.clear(true, true, false);
      quad.render(renderer);
    } catch (err) {
      state.failed = true;
      console.error('[20-sky-atmosphere] post chain failed, falling back to direct render:', err);
      try {
        renderer.setRenderTarget(null);
        renderer.render(scene, camera);
      } catch { /* nothing left to try this frame */ }
    } finally {
      // main.js's error fallback renders straight to whatever target is bound;
      // leaving one of ours bound would silently blank the canvas.
      renderer.setRenderTarget(null);
      renderer.autoClear = prevAutoClear;
    }
  }

  return {
    render,
    state,
    materials: { fogMat, brightMat, downMat, upMat, compMat },
    dispose() {
      disposeTargets();
      // NOT quad.dispose(): FullScreenQuad's geometry is a module-level
      // singleton shared with every other addon pass in the page.
      for (const m of [fogMat, brightMat, downMat, upMat, compMat]) m.dispose();
    },
  };
}
