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

const S = {
  params: null,
  uniforms: null,
  dome: null,
  sun: null,
  sunTarget: null,
  hemi: null,
  ambient: null,
  fog: null,
  envRT: null,
  pmremRT: null,
  sunDirLight: null,       // clamped direction actually used for the light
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
        Math.cos(outerDeg * DEG), Math.cos(innerDeg * DEG), p.discVisible, 0,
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
    uniforms: { ...uniforms, uEnvSunClamp: { value: 55.0 } },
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
  scene.environmentIntensity = ctx.preset.environmentIntensity ?? 0.8;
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

  // Sky/ground fill. The PMREM environment already carries most of the ambient
  // energy, so the hemisphere light is a smaller correction than the preset's
  // raw number (which assumed it was the only fill in the scene).
  const skyTint = new THREE.Color().setRGB(
    Math.min(4, p.zenith[0]), Math.min(4, p.zenith[1]), Math.min(4, p.zenith[2]),
    THREE.LinearSRGBColorSpace,
  );
  const gndTint = new THREE.Color(preset.groundColor);
  const hemi = new THREE.HemisphereLight(skyTint, gndTint, (preset.ambientIntensity ?? 0.5) * 0.55);
  hemi.name = 'sky-fill';
  scene.add(hemi);
  S.hemi = hemi;

  // A whisper of flat ambient so the deepest shadows keep detail instead of
  // clipping to black — see reference 06's shadowed kerbs.
  const amb = new THREE.AmbientLight(
    new THREE.Color().setRGB(
      Math.min(1, p.horizon[0] * 0.6 + 0.02),
      Math.min(1, p.horizon[1] * 0.6 + 0.02),
      Math.min(1, p.horizon[2] * 0.6 + 0.03),
      THREE.LinearSRGBColorSpace,
    ),
    (preset.ambientIntensity ?? 0.5) * 0.18 + 0.05,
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
  const c = mixc(p.horizon, p.hot, 0.35);
  const col = new THREE.Color().setRGB(c[0], c[1], c[2], THREE.LinearSRGBColorSpace);
  const fog = new THREE.FogExp2(col, (f.density ?? 0.0006));
  scene.fog = fog;
  S.fog = fog;
  return fog;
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

  registry.set('sky', {
    uniforms,
    params: p,
    sun: S.sun,
    hemi: S.hemi,
    ambient: S.ambient,
    fog: S.fog,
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
