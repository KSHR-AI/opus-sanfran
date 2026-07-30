/**
 * 20-sky-atmosphere — all light, and the final image.
 *
 *  - analytic sky dome (hard blue midday / dusk blue->orange / flat overcast)
 *  - sun disc with atmospheric scattering halo
 *  - directional sun + shadow rig, hemisphere + ambient fill
 *  - PMREM environment baked from THIS sky, replacing the host placeholder
 *  - aerial-perspective fog + SF marine layer
 *
 * Every stage installs inside its own try/catch: this module owns the key light
 * for the whole city, so a failure in (say) the environment bake must not cost
 * every other builder their sun.
 */

import {
  DOME_VERT_GLSL, DOME_FRAG_GLSL,
  EQUIRECT_VERT_GLSL, EQUIRECT_FRAG_GLSL,
} from '../lib/20-sky-atmosphere/sky-glsl.js';
import { deriveSkyParams } from '../lib/20-sky-atmosphere/palette.js';
import { createPost } from '../lib/20-sky-atmosphere/post.js';

const S = {
  params: null,
  uniforms: null,
  dome: null,
  sun: null,
  sunTarget: null,
  hemi: null,
  ambient: null,
  fog: null,
  post: null,
  envRT: null,
  pmremRT: null,
  sunDirLight: null,       // clamped direction actually used for the light
  fill: 0.5,
  shadowHalf: 60,
  shadowOn: false,
  focus: null,
  time: 0,
};

const DEG = Math.PI / 180;

/** Same azimuth/elevation convention as the host preset. */
function dirFromAngles(THREE, elevationDeg, azimuthDeg) {
  const el = elevationDeg * DEG;
  const az = azimuthDeg * DEG;
  return new THREE.Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    -Math.cos(el) * Math.cos(az),
  ).normalize();
}

/* ---------------------------------------------------------------- uniforms -- */

function makeUniforms(THREE, p, sunDir) {
  const v3 = (a) => new THREE.Vector3(a[0], a[1], a[2]);
  const outerDeg = 1.15;
  const innerDeg = 0.42;
  return {
    uSunDir: { value: sunDir.clone() },
    uZenith: { value: v3(p.zenith) },
    uHorizon: { value: v3(p.horizon) },
    uHorizonHot: { value: v3(p.hot) },
    uGroundCol: { value: v3(p.ground) },
    uGlowCol: { value: v3(p.glowHue) },
    uDiscCol: { value: v3(p.discCol) },
    uHazeCol: { value: v3(p.haze) },
    uGradient: { value: new THREE.Vector4(p.gradExp, p.bandExp, p.tightExp, p.azExp) },
    uGlow: { value: new THREE.Vector4(p.tightStr, p.mieStr, p.mieG, p.bandFloor) },
    uSunShape: {
      value: new THREE.Vector4(
        Math.cos(outerDeg * DEG), Math.cos(innerDeg * DEG), p.discVisible, p.belowFade,
      ),
    },
    uHaze: { value: new THREE.Vector4(p.hazeStr, p.hazeH, p.cloudCover, p.cloudScale) },
    uStars: { value: p.stars },
    uSkyTime: { value: 0 },
  };
}

/* -------------------------------------------------------------------- sky -- */

function buildDome(ctx, uniforms) {
  const { THREE, scene } = ctx;
  const mat = new THREE.ShaderMaterial({
    uniforms,
    vertexShader: DOME_VERT_GLSL,
    fragmentShader: DOME_FRAG_GLSL,
    side: THREE.BackSide,
    depthWrite: false,
    depthTest: false,
    fog: false,
  });
  const dome = new THREE.Mesh(new THREE.SphereGeometry(500, 64, 40), mat);
  dome.name = 'sky-dome';
  // depthTest is off and renderOrder is far negative, so this is a pure
  // background fill: drawn first, writes no depth, occludes nothing.
  dome.renderOrder = -10000;
  dome.frustumCulled = false;
  dome.matrixAutoUpdate = true;
  scene.add(dome);
  return dome;
}

/** Bake the same sky into an equirect RT -> PMREM -> scene.environment. */
function bakeEnvironment(ctx, uniforms) {
  const { THREE, renderer, scene } = ctx;

  const rt = new THREE.WebGLRenderTarget(1024, 512, {
    type: THREE.HalfFloatType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.LinearSRGBColorSpace,
    depthBuffer: false,
    stencilBuffer: false,
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
  });
  rt.texture.mapping = THREE.EquirectangularReflectionMapping;
  rt.texture.name = 'sky-equirect';

  const mat = new THREE.ShaderMaterial({
    uniforms: {
      ...uniforms,
      uEnvSunClamp: { value: 30.0 },
      // Daylight gets desaturated (see the note in EQUIRECT_FRAG: a pure blue sky
      // IBL paints every shadow navy). Twilight gets the opposite treatment and
      // keeps ALL of its chroma: at dusk the sky is the only thing lighting the
      // upper storeys, and pulling the amber out of the environment is what
      // leaves a street full of warm lamps standing under a colourless sky.
      uEnvSaturation: { value: ctx.preset.sunElevation > 3 ? 0.74 : 1.06 },
    },
    vertexShader: EQUIRECT_VERT_GLSL,
    fragmentShader: EQUIRECT_FRAG_GLSL,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
  quad.frustumCulled = false;
  const bakeScene = new THREE.Scene();
  bakeScene.add(quad);
  const bakeCam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

  const prevTarget = renderer.getRenderTarget();
  renderer.setRenderTarget(rt);
  renderer.clear(true, false, false);
  renderer.render(bakeScene, bakeCam);
  renderer.setRenderTarget(prevTarget);

  const pmrem = new THREE.PMREMGenerator(renderer);
  pmrem.compileEquirectangularShader();
  const env = pmrem.fromEquirectangular(rt.texture);
  pmrem.dispose();

  // Dispose the host's placeholder before replacing it.
  const old = scene.environment;
  scene.environment = env.texture;
  // Twilight presets were authored against a flat placeholder env; a real dusk
  // sky is dim but strongly directional, and it is what puts the sunset back
  // into a wet road. Give the low-sun cases more of it, cap the bright ones.
  const pre = ctx.preset;
  const nightBoost = pre.sunElevation < 3 ? 1.7 : 1.0;
  scene.environmentIntensity = Math.min((pre.environmentIntensity ?? 0.8) * nightBoost, 1.15);
  if (old && old !== env.texture && typeof old.dispose === 'function') old.dispose();

  const oldBg = scene.background;
  // Safety net only: the dome draws over this every frame. It matters if the
  // dome is ever culled, or if someone bypasses this module's render path.
  scene.background = rt.texture;
  if (oldBg && oldBg !== rt.texture && typeof oldBg.dispose === 'function') oldBg.dispose();

  S.envRT = rt;
  S.pmremRT = env;
  return env;
}

/* ----------------------------------------------------------------- lights -- */

function buildLights(ctx, p) {
  const { THREE, scene, preset } = ctx;

  // The presets put the dusk sun 3 degrees BELOW the horizon. A directional
  // light there rakes upward and lights the undersides of everything, which is
  // the single fastest way to make a scene look fake — clamp it just above.
  const lightEl = Math.max(preset.sunElevation, 1.6);
  const dir = dirFromAngles(THREE, lightEl, preset.sunAzimuth);
  S.sunDirLight = dir;

  const sun = new THREE.DirectionalLight(preset.sunColor, preset.sunIntensity);
  sun.position.copy(dir).multiplyScalar(400);
  sun.name = 'sun';

  // Below ~4 degrees nothing in a street receives a coherent shadow anyway, and
  // reference 06 has none — it is silhouettes plus streetlight pools.
  S.shadowOn = preset.sunElevation > 4 && preset.sunIntensity > 0.5;
  const kind = preset.kind;
  S.shadowHalf = kind === 'chase' ? 105 : 62;

  if (S.shadowOn) {
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.bias = -0.0004;
    sun.shadow.normalBias = 0.022;
    const c = sun.shadow.camera;
    c.left = -S.shadowHalf; c.right = S.shadowHalf;
    c.top = S.shadowHalf; c.bottom = -S.shadowHalf;
    c.near = 1; c.far = 1100;
    c.updateProjectionMatrix();
  }
  scene.add(sun);
  scene.add(sun.target);
  S.sun = sun;
  S.sunTarget = sun.target;

  // Sky/ground fill.
  //
  // The presets ask for a LOT of ambient (chase 2.1, overcast 3.4) because the
  // host only had a flat placeholder gradient for an environment — a real
  // PMREM of a bright sky now supplies most of that energy through IBL, so
  // honouring those numbers literally blows every surface to white. Compress
  // the top end and keep the low end (day, dusk) exactly as authored.
  const raw = preset.ambientIntensity ?? 0.5;
  const fill = raw <= 0.6 ? raw : 0.6 + (raw - 0.6) * 0.30;
  S.fill = fill;

  // Average sky radiance over the dome, roughly: the zenith is a poor stand-in
  // for skylight when a sunset band is doing most of the illuminating. Solid
  // angle is concentrated near the horizon, and the twilight band now wraps most
  // of the compass rather than sitting in a lobe around the sun, so `hot` earns
  // close to the same weight as the zenith.
  const avg = p.zenith.map((v, i) => 0.32 * v + 0.38 * p.horizon[i] + 0.30 * p.hot[i]);
  const peak = Math.max(avg[0], avg[1], avg[2], 1e-4);

  // A light's COLOUR must be a hue, not a radiance. Feeding raw dusk radiance
  // (~0.05) in as the colour silently multiplied the whole fill down by 20x and
  // left the night street black; the magnitude belongs in the intensity, scaled
  // by how bright the sky actually is (clamped so twilight still gets a floor).
  // Desaturate the fill hue toward white. A physically pure sky-blue hemisphere
  // paints every shadow navy; reference 01's shadowed asphalt is a warm-neutral
  // grey because half of what fills a real street shadow is bounce off sunlit
  // walls and road, not skylight.
  const norm = avg.map((v) => (v / peak) * 0.66 + 0.34);
  const skyScale = Math.min(1.0, Math.max(0.30, peak));
  const skyTint = new THREE.Color().setRGB(norm[0], norm[1], norm[2], THREE.LinearSRGBColorSpace);

  const gndTint = new THREE.Color(preset.groundColor);
  const hemi = new THREE.HemisphereLight(skyTint, gndTint, fill * 0.62 * skyScale);
  hemi.name = 'sky-fill';
  scene.add(hemi);
  S.hemi = hemi;

  // A whisper of flat ambient so the deepest shadows keep detail instead of
  // clipping to black — see reference 06's shadowed kerbs.
  const hPeak = Math.max(p.horizon[0], p.horizon[1], p.horizon[2], 1e-4);
  const amb = new THREE.AmbientLight(
    new THREE.Color().setRGB(
      (p.horizon[0] / hPeak) * 0.55 + gndTint.r * 0.45,
      (p.horizon[1] / hPeak) * 0.55 + gndTint.g * 0.45,
      (p.horizon[2] / hPeak) * 0.55 + gndTint.b * 0.45,
      THREE.LinearSRGBColorSpace,
    ),
    (fill * 0.30 + 0.08) * skyScale,
  );
  amb.name = 'sky-ambient';
  scene.add(amb);
  S.ambient = amb;
}

/* -------------------------------------------------------------------- fog -- */

function buildFog(ctx, p) {
  const { THREE, scene, preset } = ctx;
  const f = preset.fog || {};
  const mixc = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);
  // Weighted toward `hot`: a flat fog colour stands in for the sky along mostly
  // horizontal sightlines, and that is exactly where the warm band lives.
  const c = mixc(p.horizon, p.hot, 0.45);
  const col = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace);
  // Deliberately weak. The heavy lifting is the depth-fog post pass, which can
  // tint each pixel with the sky that is actually behind it; scene.fog is a
  // single flat colour and is kept only so transparent / additive materials
  // (which never land in the depth buffer) still recede.
  const fog = new THREE.FogExp2(col, (f.density ?? 0.0006) * 0.3);
  scene.fog = fog;
  S.fog = fog;
  return fog;
}

/* ------------------------------------------------------------------- post -- */

/** Grade + fog + bloom settings, derived from the preset. */
function postConfig(preset, params) {
  const num = (key, fallback) => {
    const v = params && params.get(key);
    return v !== null && v !== undefined && v !== '' && Number.isFinite(Number(v)) ? Number(v) : fallback;
  };
  const f = preset.fog || {};
  const density = f.density ?? 0.0006;
  const overcast = preset.overcast ?? 0;
  const night = preset.sunElevation < 3;

  return {
    exposure: preset.exposure ?? 1,

    // aerial perspective
    aerialDensity: density * 0.9,
    aerialStart: (f.near ?? 40) * 0.5,
    aerialMax: 0.93,

    // SF marine layer: an exponential height fog whose scale height leaves the
    // tops of the hills and the taller blocks poking out of the bank.
    marineDensity: 0.00055 + overcast * 0.0009 + (night ? 0.0007 : 0) + (preset.wetness ?? 0) * 0.0003,
    marineFalloff: 0.035,
    marineBase: 14.0,
    marineNoiseScale: 0.0016,
    marineMax: 0.72 + overcast * 0.16 + (night ? 0.1 : 0),
    marineStart: 70,
    marineFade: 190,

    // Screen-space AO. Small radius, modest strength: this is contact grounding
    // under cars, kerbs and awnings, not a decorative grey wash.
    aoStrength: num('ao', 0.45 - (night ? 0.18 : 0) + overcast * 0.10),
    aoRadius: 0.8,
    aoBias: 0.05,
    aoPower: 1.25,

    // bloom
    bloomThreshold: night ? 0.75 : 1.15,
    bloomKnee: 0.8,
    bloomClamp: 30.0,
    bloomRadius: 1.0,
    bloomStrength: night ? 0.26 : (preset.sunElevation < 12 ? 0.20 : 0.11),

    // grade
    // Knee is display-linear luminance, not sRGB: 0.022 is roughly sRGB #26, so
    // this reaches the unlit asphalt and stops well short of the sky gradient.
    shadowGain: night ? 1.20 : (overcast > 0.5 ? 0.22 : 0.30),
    shadowKnee: night ? 0.022 : 0.020,
    saturation: 1.02 + (night ? 0.02 : 0.04) - overcast * 0.06,
    // S-curve amount in [0,1], not a multiplier around mid grey.
    contrast: night ? 0.20 : (0.18 - overcast * 0.07),
    gain: 1.0,
    grain: night ? 0.0075 : 0.009,
    lift: night ? [0.0040, 0.0048, 0.0092] : (overcast > 0.5 ? [0.0022, 0.0026, 0.0032] : [0.0020, 0.0026, 0.0042]),
    vignette: night ? [0.58, 1.08, 0.80] : [0.64, 1.12, 0.86],
  };
}

/* ---------------------------------------------------------------- install -- */

export function install(ctx) {
  const { THREE, preset, registry } = ctx;
  const p = deriveSkyParams(preset);
  S.params = p;

  const sunDir = preset.sunDirection
    ? preset.sunDirection.clone()
    : dirFromAngles(THREE, preset.sunElevation, preset.sunAzimuth);
  const uniforms = makeUniforms(THREE, p, sunDir);
  S.uniforms = uniforms;
  S.focus = new THREE.Vector3();

  const stages = [
    ['lights', () => buildLights(ctx, p)],
    ['dome', () => { S.dome = buildDome(ctx, uniforms); }],
    ['environment', () => bakeEnvironment(ctx, uniforms)],
    ['fog', () => buildFog(ctx, p)],
  ];
  for (const [name, fn] of stages) {
    try { fn(); } catch (err) {
      console.error(`[20-sky-atmosphere] stage "${name}" failed:`, err);
    }
  }

  // The composer is claimed LAST and only once it is fully built: a throw while
  // allocating render targets must not leave registry.set('render') pointing at
  // a half-assembled chain, and must not cost the rest of the city its sun.
  if (!ctx.params?.has('nopost')) {
    try {
      S.post = createPost(ctx, uniforms, postConfig(preset, ctx.params));
      registry.set('render', S.post.render);
    } catch (err) {
      S.post = null;
      console.error('[20-sky-atmosphere] post chain unavailable, host renders directly:', err);
    }
  }

  registry.set('sky', {
    uniforms,
    params: p,
    sun: S.sun,
    hemi: S.hemi,
    ambient: S.ambient,
    fog: S.fog,
    post: S.post,
    envMap: S.pmremRT ? S.pmremRT.texture : null,
    equirect: S.envRT ? S.envRT.texture : null,
    sunDirection: sunDir.clone(),
    lightDirection: S.sunDirLight ? S.sunDirLight.clone() : sunDir.clone(),
  });

  console.log('[20-sky-atmosphere] installed', {
    elevation: preset.sunElevation, shadows: S.shadowOn,
    zenith: p.zenith.map((v) => +v.toFixed(3)),
    horizon: p.horizon.map((v) => +v.toFixed(3)),
    hot: p.hot.map((v) => +v.toFixed(3)),
  });
}

/* ----------------------------------------------------------------- update -- */

const _v = { a: null, b: null };

export function update(ctx, dt) {
  const { THREE, camera } = ctx;
  if (!_v.a) { _v.a = new THREE.Vector3(); _v.b = new THREE.Vector3(); }
  S.time += dt;
  if (S.uniforms) S.uniforms.uSkyTime.value = S.time;

  // Dome rides the camera so it can never be escaped.
  if (S.dome) S.dome.position.copy(camera.position);

  // Keep the shadow volume around what the camera is looking at, snapped to
  // shadow-map texels so it does not crawl when the camera moves.
  if (S.sun) {
    camera.getWorldDirection(_v.a);
    const focus = _v.b.copy(camera.position).addScaledVector(_v.a, S.shadowHalf * 0.42);
    focus.y = 0;
    if (S.shadowOn) {
      const texel = (2 * S.shadowHalf) / 2048;
      focus.x = Math.round(focus.x / texel) * texel;
      focus.z = Math.round(focus.z / texel) * texel;
    }
    S.sun.position.copy(focus).addScaledVector(S.sunDirLight, 400);
    S.sunTarget.position.copy(focus);
    S.sunTarget.updateMatrixWorld();
  }
}
