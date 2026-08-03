/**
 * Mirage — scene host.
 *
 * ============================================================================
 *  OWNED BY FOUNDATION / INTEGRATOR ONLY.  BUILDERS MUST NOT EDIT THIS FILE.
 * ============================================================================
 *
 * A builder owns exactly one file: `src/modules/<piece>.js` (plus anything it
 * wants under `src/lib/<piece>/`). That file must export:
 *
 *     export function install(ctx) { ... }          // required, called once
 *     export function update(ctx, dt) { ... }       // optional, called each frame
 *
 * with
 *
 *     ctx = { scene, renderer, camera, THREE, registry, time, rng }
 *
 * (plus additive read-only extras — see buildContext() below.)
 *
 * URL PARAMETERS
 *   ?preset=onfoot-day|chase-day|dusk|overcast-combat   default: onfoot-day
 *   ?t=<hours 0..24>   Overrides the preset's SUN (elevation / azimuth / colour /
 *                      intensity) with a solar position for that hour. The
 *                      preset's *style* keys (wetness, overcast, streetlights,
 *                      exposure, camera) are untouched. Omit to use the preset's
 *                      own hand-tuned sun, which is what the screenshot presets do.
 *   ?seed=<string>     Overrides the fixed RNG seed. Default "mirage-sf".
 *   ?fixeddt=1         Every frame advances exactly 1/60s instead of wall-clock,
 *                      and the world stops advancing altogether once __READY is
 *                      set, making screenshots byte-reproducible. shot.mjs always
 *                      sets it. Play the game without it.
 *   ?only=a,b          Install only these module basenames (debugging).
 *   ?skip=a,b          Skip these module basenames (debugging / bisecting).
 *   ?dpr=<n>           Force the drawing-buffer pixel ratio. Absent, the buffer
 *                      is sized by a PIXEL BUDGET (see pickPixelRatio) rather
 *                      than by the panel, because at fullscreen Retina the old
 *                      min(dpr,2) put the frame 6% over the 120 Hz budget and
 *                      vsync turned that into one doubled frame in ten.
 *   ?aa=1              Ask for an MSAA default framebuffer. Off by default: the
 *                      post chain owns the frame and the canvas only ever
 *                      receives one fullscreen quad, so MSAA on it resolves
 *                      nothing (see wantMSAA).
 *
 * READINESS CONTRACT (the screenshot harness depends on this)
 *   window.__READY   becomes true only AFTER 30 frames have actually been
 *                    rendered, so the scene is settled. It is set even when
 *                    WebGL fails or zero modules load — the harness must never
 *                    hang, it should photograph the failure instead.
 *   window.__ERRORS  array of { where, module, message, stack }.
 *   window.__MIRAGE  the live ctx, for console poking and harness introspection.
 */

import * as THREE from 'three';

const READY_FRAMES = 30;
const MODULE_DIR = 'src/modules/';

/* ---------------------------------------------------------------- errors -- */

const ERRORS = [];
window.__ERRORS = ERRORS;
window.__READY = false;

function reportError(where, moduleName, err) {
  const rec = {
    where,
    module: moduleName || null,
    message: (err && err.message) || String(err),
    stack: (err && err.stack) || null,
  };
  ERRORS.push(rec);
  console.error(`[mirage] ${where}${moduleName ? ` (${moduleName})` : ''}:`, err);
  return rec;
}

window.addEventListener('error', (e) => reportError('window.error', null, e.error || e.message));
window.addEventListener('unhandledrejection', (e) => reportError('unhandledrejection', null, e.reason));

/* ------------------------------------------------------------------- rng -- */

/** Deterministic 32-bit string hash (FNV-1a-ish), used to seed streams. */
function hashSeed(str) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619) >>> 0;
  }
  return h >>> 0;
}

/**
 * Fixed-seed RNG. `rng()` returns [0,1). Deterministic for a given seed, so scene
 * CONSTRUCTION is identical across runs. (Frame-level reproducibility of the
 * rendered image additionally needs ?fixeddt — see the tick() comment.)
 *
 *   rng()                 -> float in [0,1)
 *   rng.range(a, b)       -> float in [a,b)
 *   rng.int(a, b)         -> integer in [a,b] inclusive
 *   rng.bool(p=0.5)       -> boolean
 *   rng.pick(array)       -> element
 *   rng.sign()            -> -1 or 1
 *   rng.gauss(mu, sigma)  -> normal-ish
 *   rng.fork('label')     -> an independent RNG with the same API.
 *
 * Modules should call `ctx.rng.fork('my-piece')` in install() and use that,
 * so that draw order between modules cannot change another module's output.
 */
function makeRng(seedStr) {
  let a = hashSeed(String(seedStr)) || 0x9e3779b9;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const rng = () => next();
  rng.seed = String(seedStr);
  rng.range = (lo, hi) => lo + next() * (hi - lo);
  rng.int = (lo, hi) => Math.floor(lo + next() * (hi - lo + 1));
  rng.bool = (p = 0.5) => next() < p;
  rng.pick = (arr) => arr[Math.floor(next() * arr.length)];
  rng.sign = () => (next() < 0.5 ? -1 : 1);
  rng.gauss = (mu = 0, sigma = 1) => {
    const u = Math.max(1e-9, next());
    const v = next();
    return mu + sigma * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  rng.shuffle = (arr) => {
    const out = arr.slice();
    for (let i = out.length - 1; i > 0; i--) {
      const j = Math.floor(next() * (i + 1));
      [out[i], out[j]] = [out[j], out[i]];
    }
    return out;
  };
  rng.fork = (label) => makeRng(`${seedStr}::${label}`);
  return rng;
}

/* --------------------------------------------------------------- presets -- */

/**
 * Azimuth convention: degrees. 0 = the direction the camera looks down the
 * street (world -Z). Increasing azimuth rotates clockwise seen from above,
 * i.e. toward world +X (camera-right). Elevation is degrees above the horizon;
 * negative means the sun is below it.
 */
function sunDirection(elevationDeg, azimuthDeg) {
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  // Unit vector pointing FROM the origin TOWARD the sun.
  return new THREE.Vector3(
    Math.cos(el) * Math.sin(az),
    Math.sin(el),
    -Math.cos(el) * Math.cos(az),
  ).normalize();
}

const PRESETS = {
  /* Ref 01/02/05 — harsh midday sun, long hard shadows, third-person on foot.
     Character stands at the world origin, facing -Z down the street. Camera is
     over the RIGHT shoulder with the character low-centre of frame. */
  'onfoot-day': {
    name: 'onfoot-day',
    kind: 'onfoot',
    camera: { position: [0.88, 1.92, 4.55], lookAt: [0.52, 1.28, -7.0], fov: 50, near: 0.1, far: 4000 },
    timeOfDay: 12.6,
    sunElevation: 57,
    sunAzimuth: 152,
    sunColor: 0xfff2dc,
    sunIntensity: 3.6,
    skyColor: 0x7ab4e8,
    horizonColor: 0xbfd4e4,
    groundColor: 0x8a8378,
    ambientIntensity: 0.42,
    environmentIntensity: 0.6,
    exposure: 1.0,
    fog: { color: 0xbcd2e2, near: 90, far: 1450, density: 0.00035 },
    overcast: 0,
    wetness: 0,
    streetlights: false,
  },

  /* THE CROSS-STREET INSTRUMENT.
     Deliberately NOT a lighting variant: sun, sky, fog and exposure are copied
     from onfoot-day verbatim so the only thing this preset can tell you about
     is CONTENT. It stands in the westbound lane of the east-west street at
     z = -90, one block north of the character, and looks east — across the
     hero street, through the intersection, down a full block of cross-street
     frontage, through the next intersection at x = 88, and into whatever caps
     the district's east edge.

     Every other preset looks DOWN the hero street. Five rounds of critics
     therefore never saw that the city was one street wide: turn 90 degrees and
     it was bare tan ground to the fog. This frame is the only one that fails
     when that is true, which is the entire reason it exists. */
  'cross-street': {
    name: 'cross-street',
    kind: 'onfoot',
    camera: { position: [-22.0, -7.01, -87.2], lookAt: [88, -4.34, -87.2], fov: 50, near: 0.1, far: 4000 },
    timeOfDay: 12.6,
    sunElevation: 57,
    sunAzimuth: 152,
    sunColor: 0xfff2dc,
    sunIntensity: 3.6,
    skyColor: 0x7ab4e8,
    horizonColor: 0xbfd4e4,
    groundColor: 0x8a8378,
    ambientIntensity: 0.42,
    environmentIntensity: 0.6,
    exposure: 1.0,
    fog: { color: 0xbcd2e2, near: 90, far: 1450, density: 0.00035 },
    overcast: 0,
    wetness: 0,
    streetlights: false,
  },

  /* Ref 04 — golden hour behind a vehicle. Sun low and near frame centre so it
     blooms through the windscreen line; long shadows raking across the lanes. */
  'chase-day': {
    name: 'chase-day',
    kind: 'chase',
    camera: { position: [0.0, 2.62, 8.4], lookAt: [0.0, 1.15, -16.0], fov: 62, near: 0.1, far: 5000 },
    timeOfDay: 18.7,
    sunElevation: 6.5,
    sunAzimuth: 6,
    sunColor: 0xffb877,
    sunIntensity: 3.0,
    skyColor: 0xa8c4dc,
    horizonColor: 0xf2c79a,
    groundColor: 0x8a7a68,
    // Backlit scene: with the sun at 6.5deg almost nothing gets direct light, so
    // the warm sky dome is doing nearly all the work. Ref 04's road is mid-tone,
    // not black — undersell this and "golden hour" renders as "night".
    ambientIntensity: 2.1,
    environmentIntensity: 1.5,
    exposure: 1.05,
    fog: { color: 0xe3c3a2, near: 40, far: 1100, density: 0.0009 },
    overcast: 0,
    wetness: 0.1,
    streetlights: false,
  },

  /* Ref 06 — dusk gradient (deep blue overhead, orange at the horizon),
     streetlight pools on a wet road, near-black shadows that still hold detail. */
  dusk: {
    name: 'dusk',
    kind: 'onfoot',
    camera: { position: [1.15, 1.78, 6.6], lookAt: [0.35, 1.20, -20.0], fov: 55, near: 0.1, far: 4000 },
    timeOfDay: 20.35,
    sunElevation: -3.2,
    sunAzimuth: 288,
    sunColor: 0xff7b3a,
    sunIntensity: 0.55,
    skyColor: 0x1b2a4d,
    horizonColor: 0xd86a34,
    groundColor: 0x14161d,
    ambientIntensity: 0.3,
    environmentIntensity: 0.55,
    exposure: 1.15,
    fog: { color: 0x2a3350, near: 25, far: 700, density: 0.0016 },
    overcast: 0.15,
    wetness: 0.9,
    streetlights: true,
  },

  /* Ref 03/07 — flat overcast, mirror-wet asphalt, combat framing: camera drops
     and tightens, character sits right-of-centre in a cover stance. */
  'overcast-combat': {
    name: 'overcast-combat',
    kind: 'combat',
    camera: { position: [1.18, 1.70, 3.75], lookAt: [0.72, 1.22, -9.0], fov: 58, near: 0.1, far: 4000 },
    timeOfDay: 14.2,
    sunElevation: 44,
    sunAzimuth: 205,
    sunColor: 0xd9dee6,
    sunIntensity: 1.1,
    skyColor: 0xa9b5c2,
    horizonColor: 0xb6bec8,
    groundColor: 0x7a7f86,
    // An overcast sky is an enormous soft area light — reference 03/07 are BRIGHT,
    // flat and shadowless, not dim. Underselling this reads as "night", not "overcast".
    ambientIntensity: 3.4,
    environmentIntensity: 1.7,
    exposure: 1.0,
    fog: { color: 0xa8b3c0, near: 45, far: 900, density: 0.0011 },
    overcast: 1,
    wetness: 0.95,
    streetlights: false,
  },
};

const DEFAULT_PRESET = 'onfoot-day';

/** Crude solar model used only when ?t= is supplied. */
function sunFromTimeOfDay(hours) {
  const h = ((hours % 24) + 24) % 24;
  // Day runs 06:00 -> 18:00; peak elevation at solar noon.
  const dayFrac = (h - 6) / 12;                 // 0 at sunrise, 1 at sunset
  const elevation = Math.sin(dayFrac * Math.PI) * 64;
  const azimuth = 90 + dayFrac * 180;           // sweeps east -> west
  const warm = THREE.MathUtils.clamp(1 - Math.max(0, elevation) / 22, 0, 1);
  const color = new THREE.Color(0xfff2dc).lerp(new THREE.Color(0xff5f22), warm * 0.92);
  const intensity = THREE.MathUtils.clamp(elevation / 18, 0, 1) * 3.4 + 0.06;
  return {
    timeOfDay: h,
    sunElevation: elevation,
    sunAzimuth: azimuth,
    sunColor: color.getHex(),
    sunIntensity: intensity,
  };
}

function resolvePreset(params) {
  const requested = params.get('preset') || DEFAULT_PRESET;
  const base = PRESETS[requested];
  if (!base) {
    console.warn(`[mirage] unknown preset "${requested}", falling back to "${DEFAULT_PRESET}"`);
  }
  const preset = structuredClone(base || PRESETS[DEFAULT_PRESET]);
  preset.requested = requested;

  const tRaw = params.get('t');
  if (tRaw !== null && tRaw !== '' && Number.isFinite(Number(tRaw))) {
    Object.assign(preset, sunFromTimeOfDay(Number(tRaw)));
    preset.tOverride = true;
  } else {
    preset.tOverride = false;
  }

  preset.sunDirection = sunDirection(preset.sunElevation, preset.sunAzimuth);
  // A convenient world-space position for a shadow-casting DirectionalLight.
  preset.sunPosition = preset.sunDirection.clone().multiplyScalar(320);
  return preset;
}

/* -------------------------------------------------------------- registry -- */

/**
 * Shared blackboard so modules can hand each other objects without importing
 * one another (which would break the one-builder-one-file rule).
 *
 *   registry.set('player', obj)   registry.get('player')   registry.has('player')
 *   registry.require('player')    -> throws if absent (caught per-module)
 *   registry.on('player', fn)     -> fires now if present, else when set
 *   registry.modules              -> [{ name, ok, hasUpdate, error }]
 */
function makeRegistry() {
  const store = new Map();
  const waiters = new Map();
  return {
    modules: [],
    set(key, value) {
      store.set(key, value);
      const list = waiters.get(key);
      if (list) {
        waiters.delete(key);
        for (const fn of list) {
          try { fn(value); } catch (err) { reportError('registry.on', key, err); }
        }
      }
      return value;
    },
    get(key, fallback = undefined) { return store.has(key) ? store.get(key) : fallback; },
    has(key) { return store.has(key); },
    require(key) {
      if (!store.has(key)) throw new Error(`registry: required key "${key}" is not set`);
      return store.get(key);
    },
    on(key, fn) {
      if (store.has(key)) { try { fn(store.get(key)); } catch (e) { reportError('registry.on', key, e); } return; }
      if (!waiters.has(key)) waiters.set(key, []);
      waiters.get(key).push(fn);
    },
    keys() { return [...store.keys()]; },
  };
}

/* ------------------------------------------------------------ discovery --- */

/**
 * Find every .js file in src/modules/ WITHOUT a manifest that builders would
 * have to share-edit (that would defeat parallel isolation). Order of attempts:
 *   1. a directory autoindex   — the normal path. tools/shot.mjs, tools/serve.mjs,
 *                                `python3 -m http.server` and `npx serve` all emit one.
 *   2. src/modules/index.json  — an explicit array, if an integrator ever wants to
 *                                pin the list or serve from something with no autoindex.
 *   3. nothing — boot anyway (main.js draws a fallback scene).
 * Autoindex is tried first purely so the normal path logs zero 404s; a stray 404
 * in the console is noise every downstream critic would have to triage.
 */
async function discoverModules() {
  // 1. directory autoindex
  try {
    const res = await fetch(`./${MODULE_DIR}`, { cache: 'no-store' });
    if (res.ok) {
      const body = await res.text();
      const trimmed = body.trim();
      const names = trimmed.startsWith('[')
        ? JSON.parse(trimmed)
        : [...body.matchAll(/href\s*=\s*["']([^"'?#]+?\.js)["'?#]/gi)]
            .map((m) => decodeURIComponent(m[1]).split('/').filter(Boolean).pop());
      const list = normaliseModuleList(names);
      if (list.length) return list;
    }
  } catch { /* fall through to the manifest */ }

  // 2. optional explicit manifest
  try {
    const res = await fetch(`./${MODULE_DIR}index.json`, { cache: 'no-store' });
    if (res.ok) {
      const list = await res.json();
      if (Array.isArray(list)) return normaliseModuleList(list);
    }
  } catch (err) {
    reportError('discoverModules', null, err);
  }

  return [];
}

function normaliseModuleList(names) {
  const seen = new Set();
  const out = [];
  for (const raw of names) {
    if (typeof raw !== 'string') continue;
    const file = raw.split('/').filter(Boolean).pop();
    if (!file || !file.endsWith('.js')) continue;
    if (file === 'index.json' || file.startsWith('.')) continue;
    if (seen.has(file)) continue;
    seen.add(file);
    out.push(file);
  }
  // Alphabetical => install order is stable and controllable via filename prefix.
  out.sort();
  return out;
}

/* ------------------------------------------------------------------ boot -- */

const params = new URLSearchParams(location.search);
const preset = resolvePreset(params);
const seed = params.get('seed') || 'mirage-sf';
/** ?fixeddt=1 -> every frame advances exactly 1/60s (deterministic screenshots). */
const FIXED_DT = params.has('fixeddt') ? 1 / 60 : null;

const container = document.getElementById('app') || document.body;

let renderer = null;
let scene = null;
let camera = null;
let ctx = null;

function showBootError(msg) {
  const el = document.getElementById('boot-error');
  if (el) { el.style.display = 'grid'; el.textContent = msg; }
}

function buildContext() {
  return {
    // ---- the seven contract keys ----
    scene,
    renderer,
    camera,
    THREE,
    registry: makeRegistry(),
    /** live clock object, mutated in place every frame — never reassigned. */
    time: { elapsed: 0, dt: 0, frame: 0, timeOfDay: preset.timeOfDay },
    rng: makeRng(seed),

    // ---- additive read-only extras (safe to rely on, never removed) ----
    preset,                       // resolved preset incl. sunDirection/sunPosition
    params,                       // URLSearchParams of the page URL
    container,                    // the DOM element hosting the canvas
    viewport: { width: 0, height: 0, aspect: 1 },
  };
}

/**
 * THE DRAWING BUFFER — the one number that decides whether this game holds its
 * refresh rate, and the reason it did not.
 *
 * Measured on an M2 Max (tools/perf.mjs, headed, foreground, ANGLE/Metal): the
 * frame costs ~0.77 ms fixed + ~1.08 ms per megapixel of drawing buffer. At a
 * fullscreen Retina window (1728x1117 CSS at devicePixelRatio 2) the old
 * `min(dpr, 2)` asked for 3456x2160 = 7.46 Mpx, which is 8.8 ms — and the
 * display refreshes every 8.33. Being 6% over the budget does not cost 6% of
 * anything: vsync rounds every late frame up to the next refresh, so the game
 * ran at a p50 of 8.3 ms with 9-50% of frames (run to run) doubled to 16.7.
 * A stream of 120 Hz frames with one in every ten held twice as long is the
 * classic "the counter says 120, it feels awful" judder.
 *
 * So the buffer is sized by a PIXEL BUDGET rather than by the panel. Everything
 * below the budget is untouched — in particular tools/shot.mjs renders 1280x720
 * at deviceScaleFactor 1 (0.92 Mpx), where this never binds and every preset
 * screenshot is byte-identical to before.
 *
 * The budget is 5.9 Mpx and the exact figure matters, because it has to clear a
 * cliff that is NOT in this file: 20-sky-atmosphere's post chain supersamples
 * the scene by 1.25x whenever the drawing buffer is 4.2 Mpx or smaller, so a
 * budget under that would ask for FEWER pixels and get MORE work. 5.9 Mpx lands
 * on the 1.0x rung with room to spare, and predicts a 7.2 ms frame at fullscreen.
 *
 *   ?dpr=<n>   force an exact pixel ratio (2 restores the old behaviour).
 */
const PIXEL_BUDGET = 5.9e6;

function pickPixelRatio() {
  const forced = Number(params.get('dpr'));
  if (Number.isFinite(forced) && forced > 0) return forced;
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const css = Math.max(1, window.innerWidth * window.innerHeight);
  return Math.min(dpr, Math.sqrt(PIXEL_BUDGET / css));
}

/**
 * MSAA on the DEFAULT framebuffer is dead weight here and always has been.
 * 20-sky-atmosphere claims the frame (`registry.set('render')`) and renders the
 * world into its own half-float target; the only thing ever drawn to the canvas
 * is a single fullscreen quad, which has no interior edges for MSAA to find. So
 * `antialias: true` was allocating a multisampled backbuffer and paying a
 * resolve blit every frame, at full drawing-buffer size, for zero pixels of
 * difference. Anti-aliasing in this project is the post chain's supersample.
 *
 * It is still asked for on the path that genuinely renders the scene straight
 * to the canvas — ?nopost. (If the post chain fails at runtime it also falls
 * back to a direct render, into a non-MSAA buffer; that is a already-degraded
 * mode and not worth a permanent per-frame cost.)  ?aa=1 forces it back on.
 */
function wantMSAA() {
  return params.has('nopost') || params.get('aa') === '1';
}

function makeRenderer() {
  const r = new THREE.WebGLRenderer({
    antialias: wantMSAA(),
    alpha: false,
    powerPreference: 'high-performance',
    stencil: false,
  });
  r.setPixelRatio(pickPixelRatio());
  r.setSize(window.innerWidth, window.innerHeight, false);
  r.outputColorSpace = THREE.SRGBColorSpace;
  r.toneMapping = THREE.ACESFilmicToneMapping;
  r.toneMappingExposure = preset.exposure;
  r.shadowMap.enabled = true;
  // NOTE: PCFSoftShadowMap is deprecated in three 0.185 and silently downgrades
  // to PCFShadowMap with a console warning — ask for it directly instead.
  r.shadowMap.type = THREE.PCFShadowMap;
  r.setClearColor(new THREE.Color(preset.horizonColor), 1);
  r.domElement.style.display = 'block';
  container.appendChild(r.domElement);
  return r;
}

function makeCamera() {
  const c = preset.camera;
  const cam = new THREE.PerspectiveCamera(c.fov, window.innerWidth / window.innerHeight, c.near, c.far);
  cam.position.fromArray(c.position);
  cam.lookAt(new THREE.Vector3().fromArray(c.lookAt));
  cam.updateMatrixWorld();
  return cam;
}

/**
 * Cheap procedural sky gradient (drawn to a canvas — no imported assets), used
 * both as the scene background and, through PMREM, as scene.environment.
 *
 * Without an environment, MeshStandardMaterial with any metalness reflects pure
 * black — which is exactly what wet asphalt wants to NOT do. A lighting module
 * is free to replace `scene.background` / `scene.environment` outright; this is
 * only here so nothing renders as a black hole before that module exists.
 */
function makeSkyTexture() {
  const c = document.createElement('canvas');
  c.width = 32;
  c.height = 256;
  const g = c.getContext('2d');
  const sky = new THREE.Color(preset.skyColor);
  const horizon = new THREE.Color(preset.horizonColor);
  const ground = new THREE.Color(preset.groundColor);
  const grad = g.createLinearGradient(0, 0, 0, c.height);
  const hex = (col) => `#${col.getHexString()}`;
  grad.addColorStop(0.0, hex(sky.clone().multiplyScalar(0.75)));
  grad.addColorStop(0.35, hex(sky));
  grad.addColorStop(0.5, hex(horizon));
  grad.addColorStop(0.56, hex(horizon.clone().lerp(ground, 0.55)));
  grad.addColorStop(1.0, hex(ground));
  g.fillStyle = grad;
  g.fillRect(0, 0, c.width, c.height);
  const tex = new THREE.CanvasTexture(c);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

function makeScene() {
  const s = new THREE.Scene();
  s.fog = new THREE.Fog(preset.fog.color, preset.fog.near, preset.fog.far);
  try {
    const skyTex = makeSkyTexture();
    s.background = skyTex;
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    s.environment = pmrem.fromEquirectangular(skyTex).texture;
    s.environmentIntensity = preset.environmentIntensity ?? 0.7;
    pmrem.dispose();
  } catch (err) {
    reportError('scene.environment', null, err);
    s.background = new THREE.Color(preset.horizonColor);
  }
  return s;
}

function onResize() {
  if (!renderer || !camera) return;
  const w = window.innerWidth;
  const h = window.innerHeight;
  // Re-evaluated on every resize: the pixel budget is a function of the window,
  // and dragging the game onto a bigger display must not blow past it.
  renderer.setPixelRatio(pickPixelRatio());
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  if (ctx) { ctx.viewport.width = w; ctx.viewport.height = h; ctx.viewport.aspect = w / h; }
}

/**
 * Last-resort scene so a critic never photographs pure black. Only added when
 * ZERO modules installed successfully.
 */
function addFallbackScene() {
  const g = new THREE.Group();
  g.name = 'fallback';
  const sun = new THREE.DirectionalLight(preset.sunColor, preset.sunIntensity);
  sun.position.copy(preset.sunPosition);
  g.add(sun);
  g.add(new THREE.HemisphereLight(preset.skyColor, preset.groundColor, preset.ambientIntensity + 0.4));
  const ground = new THREE.Mesh(
    new THREE.PlaneGeometry(400, 400),
    new THREE.MeshStandardMaterial({ color: 0x3a3d42, roughness: 0.95 }),
  );
  ground.rotation.x = -Math.PI / 2;
  g.add(ground);
  const box = new THREE.Mesh(
    new THREE.BoxGeometry(2, 2, 2),
    new THREE.MeshStandardMaterial({ color: 0xff2d55, roughness: 0.6 }),
  );
  box.position.set(0, 1, -6);
  g.add(box);
  scene.add(g);
  console.warn('[mirage] no modules installed — showing fallback scene');
}

/* ------------------------------------------------------- module lifecycle -- */

const live = []; // { name, mod, ctx-independent bookkeeping }

async function loadModules() {
  let files = await discoverModules();

  const only = (params.get('only') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const skip = (params.get('skip') || '').split(',').map((s) => s.trim()).filter(Boolean);
  const base = (f) => f.replace(/\.js$/, '');
  if (only.length) files = files.filter((f) => only.includes(base(f)) || only.includes(f));
  if (skip.length) files = files.filter((f) => !skip.includes(base(f)) && !skip.includes(f));

  console.log(`[mirage] discovered ${files.length} module(s):`, files);

  for (const file of files) {
    const name = base(file);
    const record = { name, file, ok: false, hasUpdate: false, error: null, updates: 0 };
    ctx.registry.modules.push(record);
    let mod;
    try {
      mod = await import(`../${MODULE_DIR}${file}`);
    } catch (err) {
      record.error = String(err && err.message || err);
      reportError('import', name, err);
      continue;
    }
    if (typeof mod.install !== 'function') {
      record.error = 'no exported install(ctx)';
      reportError('contract', name, new Error('module does not export install(ctx)'));
      continue;
    }
    try {
      await mod.install(ctx);
      record.ok = true;
      record.hasUpdate = typeof mod.update === 'function';
      live.push({ name, mod, record, dead: false });
    } catch (err) {
      record.error = String(err && err.message || err);
      reportError('install', name, err);
    }
  }

  const installed = live.length;
  console.log(`[mirage] installed ${installed}/${files.length} module(s)`);
  if (installed === 0) addFallbackScene();
}

function updateModules(dt) {
  for (const entry of live) {
    if (entry.dead || typeof entry.mod.update !== 'function') continue;
    try {
      entry.mod.update(ctx, dt);
      entry.record.updates++;
    } catch (err) {
      // Disable after the first throw: a module failing 60x/sec would spam the
      // console and tank the frame rate for every other critic.
      entry.dead = true;
      entry.record.error = `update() threw, module disabled: ${err && err.message || err}`;
      reportError('update', entry.name, err);
    }
  }
}

/* ------------------------------------------------------------------ loop -- */

let frames = 0;
let lastT = 0;

function markReady() {
  if (window.__READY) return;
  window.__READY = true;
  console.log(`[mirage] READY after ${frames} frames — preset=${preset.name} seed=${seed} errors=${ERRORS.length}`);
}

function tick(nowMs) {
  requestAnimationFrame(tick);
  const now = nowMs * 0.001;
  // Under ?fixeddt (which tools/shot.mjs always sets) every frame advances by
  // exactly 1/60s, so repeated screenshots of the same preset+seed are
  // byte-identical. Critics A/B the same shot against the bar over and over;
  // wall-clock dt would make identical scenes differ run to run and add noise to
  // every comparison. Interactive play uses real time.
  //
  // ...and once READY it advances by ZERO. Without this the promise above is
  // false: shot.mjs waits `--settle` milliseconds after __READY before it grabs
  // the PNG, and the number of animation frames chromium fits into that window
  // is wall-clock dependent, so the world was photographed 12-18 frames further
  // on from one run to the next. Measured on the dusk preset, two consecutive
  // shots of an unmodified tree differed on 93% of their pixels (mean delta 10).
  // Freezing at exactly frame READY_FRAMES takes that to 0.04% at a mean delta
  // of 1.8 — the residue is GPU-level noise in the reflection/PMREM passes
  // across separate browser processes, not the world moving. Close enough that a
  // critic can A/B one change instead of chasing frame drift.
  // update() is still called every frame with dt = 0, so anything that re-fits
  // to the camera (the planar road reflection) keeps working.
  const frozen = FIXED_DT !== null && frames >= READY_FRAMES;
  const dt = frozen
    ? 0
    : (FIXED_DT !== null
      ? FIXED_DT
      : (lastT === 0 ? 1 / 60 : Math.min(0.05, now - lastT)));
  lastT = now;

  ctx.time.dt = dt;
  ctx.time.elapsed += dt;
  ctx.time.frame = frames;

  updateModules(dt);

  try {
    // A module may claim the render (e.g. a post-processing composer) by setting
    // registry key 'render' to a function (ctx, dt) => void.
    const custom = ctx.registry.get('render');
    if (typeof custom === 'function') custom(ctx, dt);
    else renderer.render(scene, camera);
  } catch (err) {
    reportError('render', null, err);
    try { renderer.render(scene, camera); } catch { /* give up this frame */ }
  }

  frames++;
  if (frames >= READY_FRAMES) markReady();
}

async function boot() {
  try {
    renderer = makeRenderer();
  } catch (err) {
    reportError('renderer', null, err);
    showBootError(`WebGL renderer could not be created.\n\n${(err && err.stack) || err}`);
    // Still become READY so the harness reports a failure instead of hanging.
    const fake = () => { frames++; if (frames >= READY_FRAMES) markReady(); else setTimeout(fake, 8); };
    fake();
    return;
  }

  scene = makeScene();
  camera = makeCamera();
  ctx = buildContext();
  window.__MIRAGE = ctx;
  onResize();
  window.addEventListener('resize', onResize);

  console.log('[mirage] ctx keys:', Object.keys(ctx).join(', '));
  console.log(`[mirage] preset=${preset.name} t=${preset.timeOfDay.toFixed(2)}h ` +
    `sunEl=${preset.sunElevation.toFixed(1)}deg sunAz=${preset.sunAzimuth.toFixed(1)}deg seed=${seed}`);

  try {
    await loadModules();
  } catch (err) {
    reportError('loadModules', null, err);
    if (live.length === 0) addFallbackScene();
  }

  requestAnimationFrame(tick);
}

boot();
