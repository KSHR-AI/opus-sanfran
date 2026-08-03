/**
 * 30-buildings — the built edge of the street.
 *
 * San Francisco vocabulary: Italianate/Queen Anne Victorians with slanted bay
 * windows and bracketed cornices, stucco three-flats with squared Edwardian
 * bays and garages cut in at grade, neighbourhood storefronts with awnings and
 * blade signs, low brick commercial blocks with roll-up doors, corrugated
 * sheds, and a downtown cluster receding into the haze.
 *
 * Placement rules:
 *   - EVERYTHING is placed inside `registry.on('terrain', ...)`, so this module
 *     does not care whether the terrain piece installs before or after it. If
 *     no terrain ever arrives (or the object it publishes has a shape this
 *     module cannot read), a synthetic San Francisco grade is used instead and
 *     the city still builds — an empty street is a worse failure than a guess.
 *   - Every building's finished floor sits on the HIGHEST of its four sampled
 *     ground corners and its foundation is extended six metres BELOW the
 *     lowest, so a facade can never float over a hill no matter who owns the
 *     ground or what they do to it later.
 *   - Because the floor tracks the grade, rooflines step down the hill instead
 *     of running level, which is the thing that makes a row read as SF.
 *
 * Everything is generated: facades are canvas-drawn tileable greys tinted per
 * building through vertex colours, so one stucco tile paints forty differently
 * coloured houses and the whole built edge is roughly a dozen draw calls.
 *
 * COLLISION: every generator loop publishes the world-space footprint of what
 * it just drew, as `boxes` on the registry — see `footprint()` in buildCity.
 * That list is the ONLY thing standing between the city and a player who walks
 * through walls, so a loop that draws a mesh and pushes no box is a bug, not an
 * omission. This module decides nothing about how collision behaves; it only
 * says where the solids are.
 */

import { Builder } from '../lib/30-buildings/batch.js';
import {
  stuccoCanvas, sidingCanvas, brickCanvas, concreteCanvas, corrugatedCanvas,
  slatCanvas, awningCanvas, roofCanvas, curtainCanvas, signAtlasCanvas, paintCanvas,
  verticalSignCanvas, glassRoughCanvas, mottleCanvas, SIGN_COUNT, VSIGN_COUNT,
} from '../lib/30-buildings/textures.js';
import { TILE, wall, mul, setSunBake } from '../lib/30-buildings/parts.js';
import {
  victorian, flats, storefront, brickShop, warehouse, tower, fabric,
} from '../lib/30-buildings/types.js';

/* ---------------------------------------------------------------- layout -- */

/** Curb-to-centreline. Published so the road / props pieces can reconcile. */
const ROAD_HALF = 6.4;
/** Front building line. Chosen so the facade bites the frame edge ~9 m ahead. */
const FACADE_X = 8.9;

/**
 * The character of each hero-street block row, walking north from the camera.
 * The ROWS themselves are no longer stated here — they come from the terrain
 * piece's block table, because a block row invented locally is a block row
 * that lands on somebody else's carriageway.
 */
const ROW_KINDS = [
  // The row the on-foot camera stands IN — it did not exist before, because
  // the old layout put its first row ON the cross street at z = -14 instead of
  // on the block behind it.
  'commercial',
  // From here north these are exactly the four runs the old hard-coded BLOCKS
  // list had, in the same order, plus one more row of margin at the top: the
  // character of the hero street is unchanged, only its z extents are honest.
  'commercial', 'residential', 'industrial', 'mixed', 'mixed',
];

/**
 * Fallback block table, used only when no terrain piece published one. Mirrors
 * the field grid: NS streets every 88 m through x = 0, EW every 76 m through
 * z = -14, i -1..1, j -5..1, 4.2 m sidewalks.
 */
function syntheticGrid() {
  const SX = 88, SZ = 76, GZ0 = -14, W = 4.2;
  const hrNS = (i) => (i === 0 ? 7.4 : 6.2);
  const hrEW = (j) => (j === 0 || j === -4 ? 7.4 : 6.2);
  const blocks = [];
  for (let i = -1; i < 1; i++) {
    for (let j = -5; j < 1; j++) {
      blocks.push({
        i, j,
        x0: i * SX + hrNS(i) + W, x1: (i + 1) * SX - hrNS(i + 1) - W,
        z0: GZ0 + j * SZ + hrEW(j) + W, z1: GZ0 + (j + 1) * SZ - hrEW(j + 1) - W,
      });
    }
  }
  return {
    blocks,
    district: {
      minX: -SX - hrNS(-1) - W, maxX: SX + hrNS(1) + W,
      minZ: GZ0 - 5 * SZ - hrEW(-5) - W, maxZ: GZ0 + SZ + hrEW(1) + W,
    },
  };
}

/* --------------------------------------------------------------- palette -- */

/**
 * Correlated San Francisco paint schemes: [body, trim, accent]. Real painted
 * ladies pair one saturated body with near-white trim and a dark accent for
 * doors, sashes and sign bands. A pastel-only palette is the thing that makes
 * a procedural street read as washed out.
 */
const SCHEMES = [
  [0xf2ead6, 0xfffdf6, 0x37536b],   // cream / white / navy
  [0xe6d5ae, 0xfaf4e6, 0x8a4a24],   // wheat / ochre trim
  [0x8b9c76, 0xf2eee0, 0x35422b],   // sage
  [0x4a808f, 0xf6f1e4, 0x1a343e],   // teal
  [0xb2653e, 0xf4ecdc, 0x3c221a],   // terracotta
  [0xd8a544, 0xfffaf0, 0x653618],   // ochre
  [0x9a86a3, 0xf6f2ea, 0x362840],   // mauve
  [0xdde3e6, 0xfdfbf5, 0x272d35],   // pale grey / charcoal
  [0x6b8ca6, 0xf4f0e6, 0x1e2f3a],   // slate blue
  [0xe6c2ae, 0xfdf7ec, 0x743428],   // blush
  [0x3d6350, 0xeef0e6, 0xd6c186],   // deep green / cream
  [0xc7bfab, 0xfaf6ea, 0x543921],   // stone
  [0xe9d5aa, 0xfffcf2, 0x28455a],   // straw / navy
  [0xa2b2b6, 0xf8f4ea, 0x303b45],   // grey green
  [0x8a3d32, 0xf2e6cc, 0x241612],   // oxblood
  [0xd2dae0, 0xfefcf6, 0x455060],   // ice
  [0xefdcc0, 0xfffbf0, 0x5c2f2a],   // apricot
  [0x6f7f8c, 0xf1ede2, 0x22282e],   // gunmetal
];
const ROLLUP = [0x2f6068, 0x2c5076, 0x4c5452, 0x6c6457, 0x406c54, 0x7c5040, 0x546068];
const BRICK_TINT = [0xffffff, 0xf6ece2, 0xece2da, 0xfff4e8, 0xdccec6, 0xf2decc, 0xe8cdb4];
const TOWER_TINT = [0xdfe6ea, 0xd2dce2, 0xe6e2d8, 0xc9d6de, 0xe8e6e0, 0xd8dde0];
const FABRIC_TINT = [
  0xe8e2d6, 0xdde2e0, 0xe4d8c8, 0xd6dcdd, 0xeee6d8, 0xd0d8d2,
  0xb8b2a4, 0xa8b0b2, 0xc6b49a, 0x9aa4a8, 0xcabfae, 0xb0bab4,
];

/* ----------------------------------------------------------- module state -- */

let group = null;
let built = false;
let builtSource = null;
let liveMats = null;
/** Set once the synthetic fallback has been tried and failed — stop retrying. */
let dead = false;

export function install(ctx) {
  const { scene, THREE, registry } = ctx;

  group = new THREE.Group();
  group.name = 'buildings';
  scene.add(group);

  // ALL placement happens in here, so install order never matters. If a
  // synthetic city was already put up because terrain was late, tear it down
  // and rebuild on the real ground — real terrain always wins.
  registry.on('terrain', (terrain) => {
    if (built && builtSource !== 'synthetic') return;
    if (built) teardown();
    try {
      buildCity(ctx, adaptTerrain(terrain));
    } catch (err) {
      console.error('[30-buildings] terrain-driven build failed, retrying synthetic', err);
      teardown();
      try { buildCity(ctx, adaptTerrain(null)); } catch (e2) { dead = true; console.error('[30-buildings]', e2); }
    }
  });
}

export function update(ctx) {
  if (built || dead) return;
  // main.js installs every module before the first frame, so an absent
  // `terrain` here is almost certainly never coming — but give a module that
  // publishes from an async tail a few frames of grace before guessing.
  if (ctx.time.frame < 4) return;
  try {
    buildCity(ctx, adaptTerrain(null));
  } catch (err) {
    dead = true;
    console.error('[30-buildings] synthetic build failed', err);
  }
}

/** Drop every mesh, geometry and material this module put in the scene. */
function teardown() {
  for (const m of group.children.slice()) {
    group.remove(m);
    if (m.geometry) m.geometry.dispose();
  }
  if (liveMats) {
    // `mottle` is a bare Texture rather than a material — dispose() covers both.
    for (const mat of Object.values(liveMats)) {
      for (const k of ['map', 'bumpMap', 'roughnessMap']) if (mat[k]) mat[k].dispose();
      mat.dispose();
    }
    liveMats = null;
  }
  built = false;
  builtSource = null;
}

/* -------------------------------------------------------- terrain adapter -- */

/**
 * The terrain piece is being written in parallel, so read it defensively:
 * probe for a height function under any of the usual names, sanity-check what
 * it returns, and fall back to a synthetic San Francisco grade otherwise.
 */
function adaptTerrain(t) {
  const HEIGHT_KEYS = ['heightAt', 'getHeight', 'sampleHeight', 'heightAtWorld',
    'groundHeight', 'elevationAt', 'sample', 'height'];
  let fn = null;
  let source = 'synthetic';

  if (t && typeof t === 'object') {
    for (const k of HEIGHT_KEYS) {
      const f = t[k];
      if (typeof f !== 'function') continue;
      let ok = true;
      for (const [x, z] of [[0, 0], [12, -40], [-30, -160], [90, -300]]) {
        const v = f.call(t, x, z);
        if (!Number.isFinite(v) || Math.abs(v) > 5000) { ok = false; break; }
      }
      if (ok) { fn = (x, z) => f.call(t, x, z); source = `terrain.${k}`; break; }
    }
  }

  if (!fn) fn = synthHeight;

  // Setback may be published by the terrain / road piece; only trust a sane one.
  let facadeX = FACADE_X;
  if (t && typeof t === 'object') {
    const cand = t.facadeX ?? t.buildingLine ?? t.setback ??
      (Number.isFinite(t.roadHalfWidth) ? t.roadHalfWidth + 2.5 : undefined) ??
      (Number.isFinite(t.streetHalfWidth) ? t.streetHalfWidth + 2.5 : undefined);
    if (Number.isFinite(cand) && cand > 5 && cand < 18) facadeX = cand;
  }

  // The DISTRICT and the block table. Before these existed this module laid
  // its own private grid (four hard-coded z ranges, cross streets at -83/-173/
  // -263) that did not line up with the roads the terrain piece actually drew:
  // the hero-street frontage stood across the east-west carriageway at z=-14,
  // and the corner rows stood in the middle of the one at z=-90. Now the
  // terrain's own block rectangles are the layout, so a building can only ever
  // land on a block.
  let blocks = null, district = null;
  if (t && typeof t === 'object') {
    const rn = t.roadNetwork || {};
    const bl = t.blocks || rn.blocks;
    if (Array.isArray(bl) && bl.length && Number.isFinite(bl[0].x0)) blocks = bl;
    const d = t.district || rn.district;
    if (d && Number.isFinite(d.minX) && d.maxX > d.minX) district = d;
  }

  console.log(`[30-buildings] ground = ${source}, facade line x = ${facadeX.toFixed(2)}, `
    + `${blocks ? blocks.length : 0} block(s), district = ${district
      ? `x ${district.minX}..${district.maxX} z ${district.minZ}..${district.maxZ}` : 'unknown'}`);
  return { heightAt: fn, facadeX, source, blocks, district };
}

/** Synthetic grade: the street climbs away from camera at a real SF pitch. */
function synthHeight(x, z) {
  const s = Math.min(Math.max(0, -z - 24), 372);
  const climb = 0.076 * s - 0.000102 * s * s;
  const cross = x * 0.013;
  const ripple = Math.sin(z * 0.011) * 0.35 + Math.cos(x * 0.017) * 0.25;
  return Math.max(0, climb) + cross + ripple * 0.4;
}

/* ------------------------------------------------------------- materials -- */

function makeMaterials(THREE, renderer, nightMode) {
  const maxAniso = renderer.capabilities.getMaxAnisotropy
    ? renderer.capabilities.getMaxAnisotropy() : 1;

  const tex = (canvas, srgb = true) => {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
    t.anisotropy = Math.min(8, maxAniso);
    t.needsUpdate = true;
    return t;
  };

  const cStucco = stuccoCanvas(256, 3);
  const cSiding = sidingCanvas(256, 5, 11);
  const cBrick = brickCanvas(512, 9);
  const cConcrete = concreteCanvas(256, 13);
  const cCorr = corrugatedCanvas(256, 19, 10);
  const cSlat = slatCanvas(512, 23, 16);
  const cAwn = awningCanvas(128, 27, 6);
  const cRoof = roofCanvas(128, 31);
  const cCurtain = curtainCanvas(256, 37, 4, 3, nightMode
    ? { glass: '#2a3340', spandrel: '#6d7378' }
    : { glass: '#41607a', spandrel: '#a3abae' });
  const cTrim = paintCanvas(128, 71);
  const cSign = signAtlasCanvas(512, 256);
  const cVSign = verticalSignCanvas(256, 1024);
  const cGlassR = glassRoughCanvas(128, 83);

  const std = (o) => new THREE.MeshStandardMaterial({ vertexColors: true, ...o });

  const m = {
    stucco: std({ map: tex(cStucco), bumpMap: tex(cStucco, false), bumpScale: 0.30, roughness: 0.95, metalness: 0 }),
    siding: std({ map: tex(cSiding), bumpMap: tex(cSiding, false), bumpScale: 0.36, roughness: 0.74, metalness: 0 }),
    brick: std({ map: tex(cBrick), bumpMap: tex(cBrick, false), bumpScale: 0.55, roughness: 0.97, metalness: 0 }),
    concrete: std({ map: tex(cConcrete), bumpMap: tex(cConcrete, false), bumpScale: 0.16, roughness: 0.93, metalness: 0 }),
    corrugated: std({ map: tex(cCorr), bumpMap: tex(cCorr, false), bumpScale: 0.30, roughness: 0.52, metalness: 0.32 }),
    slat: std({ map: tex(cSlat), bumpMap: tex(cSlat, false), bumpScale: 0.22, roughness: 0.50, metalness: 0.34 }),
    trim: std({ map: tex(cTrim), bumpMap: tex(cTrim, false), bumpScale: 0.05, roughness: 0.42, metalness: 0.0 }),
    awning: std({ map: tex(cAwn), roughness: 0.86, metalness: 0 }),
    roof: std({ map: tex(cRoof), bumpMap: tex(cRoof, false), bumpScale: 0.22, roughness: 1.0, metalness: 0 }),
    metal: std({ roughness: 0.52, metalness: 0.60 }),
    // Real glass: dielectric, near-mirror, so the sky gradient in
    // scene.environment shows up with a proper Fresnel falloff instead of the
    // flat black a metallic window would give.
    // Real glass: dielectric and smooth, but with the environment dialled well
    // back. At full strength every pane mirrors the horizon band and the whole
    // row turns into flat pale-blue rectangles.
    glass: std({
      roughnessMap: tex(cGlassR, false), roughness: 1.0,
      metalness: 0.0, envMapIntensity: 0.85,
    }),
    // The band of pane under the head soffit. A dark window's on-screen value is
    // almost entirely REFLECTION — sky in the indirect term, sun in the direct
    // one — so darkening the albedo through vertex colour moves it barely at
    // all. What is physically true of a pane the soffit occludes is that it can
    // no longer mirror either of them, so this sibling material keeps the same
    // shading model and deletes the specular. Being a real material rather than
    // a painted-on constant, it stays correctly dark at dusk and correctly flat
    // under overcast without a per-preset table.
    glassShade: std({
      roughnessMap: tex(cGlassR, false), roughness: 1.0,
      metalness: 0.0, envMapIntensity: 0.85,
    }),
    curtain: std({ map: tex(cCurtain), roughness: 0.36, metalness: 0.14, envMapIntensity: 1.2 }),
    sign: std({ map: tex(cSign), roughness: 0.58, metalness: 0.0 }),
    vsign: std({ map: tex(cVSign), roughness: 0.52, metalness: 0.0 }),
    lit: new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: true }),
  };
  m.sign.map.wrapS = m.sign.map.wrapT = THREE.ClampToEdgeWrapping;
  m.vsign.map.wrapS = m.vsign.map.wrapT = THREE.ClampToEdgeWrapping;

  // Strip the reflection off the occluded band of pane. Both terms have to go:
  // the indirect one is the sky the soffit hides, and the direct one is the sun
  // it hides — leave either in and the "shadow" reads as a slightly duller
  // version of the same bright rectangle.
  m.glassShade.onBeforeCompile = (shader) => {
    shader.fragmentShader = shader.fragmentShader.replace(
      '#include <lights_fragment_end>',
      `#include <lights_fragment_end>
reflectedLight.directSpecular *= 0.05;
reflectedLight.indirectSpecular *= 0.05;`);
  };
  // three.js keys compiled programs on material *parameters*, and glassShade's
  // are identical to glass's — without a distinct key the two could share one
  // program and the shadow band would silently lose its shader edit.
  m.glassShade.customProgramCacheKey = () => 'bld-glass-shade';

  // ---- world-scale grime -------------------------------------------------
  // Every albedo above tiles at 1.2-3.1 m, so any wear baked into it repeats at
  // that pitch and no wall can own a stain larger than its own tile. This layer
  // is sampled from WORLD position at a ~14 m pitch, which phase-aligns with
  // none of them, so each building carries its own unrepeated blotching, and
  // the same value drives roughness — the variation in where the sun catches a
  // sheen and where it dies is most of what sells a surface as real.
  const mottle = tex(mottleCanvas(512, 47), false);
  const GRIME = {
    //            world pitch   diffuse lo/hi   roughness dirty/clean   desat
    stucco:     { p: 14.0, lo: 0.68, hi: 1.12, rd: 1.12, rc: 0.72, ds: 0.24 },
    siding:     { p: 15.5, lo: 0.72, hi: 1.10, rd: 1.16, rc: 0.70, ds: 0.22 },
    brick:      { p: 12.5, lo: 0.64, hi: 1.12, rd: 1.06, rc: 0.72, ds: 0.16 },
    concrete:   { p: 16.0, lo: 0.64, hi: 1.12, rd: 1.10, rc: 0.72, ds: 0.10 },
    slat:       { p: 9.0,  lo: 0.62, hi: 1.12, rd: 1.42, rc: 0.60, ds: 0.30 },
    corrugated: { p: 11.0, lo: 0.66, hi: 1.10, rd: 1.38, rc: 0.62, ds: 0.28 },
    // Gloss paint sheds dirt, so the sign fascias and cornices only get a light
    // touch — but they are the biggest single-colour areas on the street and a
    // perfectly even 2 m navy band is its own kind of tell.
    trim:       { p: 17.0, lo: 0.86, hi: 1.05, rd: 1.30, rc: 0.78, ds: 0.10 },
    awning:     { p: 13.0, lo: 0.80, hi: 1.06, rd: 1.14, rc: 0.86, ds: 0.16 },
    // The mid-distance fabric blocks are the largest single-colour fields in
    // any frame; at 100 m a 20 m blotch is still 150 px wide.
    curtain:    { p: 22.0, lo: 0.78, hi: 1.08, rd: 1.12, rc: 0.84, ds: 0.14 },
  };
  for (const [key, o] of Object.entries(GRIME)) applyGrime(THREE, m[key], mottle, o, key);
  // Parked on the material table so teardown() disposes it. Safe because the
  // table is only ever indexed by a Builder batch key, and no batch is named
  // `mottle` — every key in use comes from the TILE map.
  m.mottle = mottle;
  return m;
}

/**
 * Inject the world-space grime sample. One identical GLSL body for every
 * material — the per-material constants ride in as uniforms rather than inlined
 * literals, because three.js keys shader programs on material *parameters* and
 * these eight have near identical parameter sets, so eight differently-inlined
 * bodies could collide on one cached program and hand seven of them the wrong
 * numbers. The cache key is still made unique per material: a wrong-but-plausible
 * constant is invisible in a screenshot, and eight extra compiled programs in a
 * fourteen-mesh scene cost nothing measurable.
 */
function applyGrime(THREE, mat, mottle, o, key) {
  if (!mat) return;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uGrimeMap = { value: mottle };
    shader.uniforms.uGrimePitch = { value: o.p };
    shader.uniforms.uGrimeDiff = { value: new THREE.Vector2(o.lo, o.hi) };
    shader.uniforms.uGrimeRough = { value: new THREE.Vector2(o.rd, o.rc) };
    shader.uniforms.uGrimeDesat = { value: o.ds ?? 0.18 };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vGrimePos;')
      .replace('#include <begin_vertex>',
        '#include <begin_vertex>\nvGrimePos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vGrimePos;
uniform sampler2D uGrimeMap;
uniform float uGrimePitch;
uniform vec2 uGrimeDiff;
uniform vec2 uGrimeRough;
uniform float uGrimeDesat;
float grimeAt() {
  // x + z keeps the field continuous around a building corner: a facade facing
  // +X varies along z, one facing +Z varies along x, and both agree on the edge.
  vec2 g = vec2( vGrimePos.x + vGrimePos.z, vGrimePos.y ) / uGrimePitch;
  return texture2D( uGrimeMap, g ).r;
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
float gGrime = grimeAt();
// Dirt does not just darken paint, it kills the chroma — road soot is a warm
// neutral, so the filthy end of the field pulls the body colour toward its own
// luminance. Without this the wear reads as a lighting artefact, not as muck.
float gLum = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
diffuseColor.rgb = mix( diffuseColor.rgb, gLum * vec3( 1.07, 1.0, 0.90 ),
                        ( 1.0 - gGrime ) * uGrimeDesat );
diffuseColor.rgb *= mix( uGrimeDiff.x, uGrimeDiff.y, gGrime );`)
      .replace('#include <roughnessmap_fragment>', `#include <roughnessmap_fragment>
roughnessFactor = clamp( roughnessFactor * mix( uGrimeRough.x, uGrimeRough.y, gGrime ), 0.05, 1.0 );`);
  };
  mat.customProgramCacheKey = () => `bld-grime-${key}`;
  mat.userData.grime = o;
  mat.needsUpdate = true;
}

/* ------------------------------------------------------------------ build -- */

function buildCity(ctx, terra) {
  if (built) return;
  const { THREE, renderer, preset, rng } = ctx;
  const t0 = performance.now();
  const r = rng.fork('30-buildings');
  const nightMode = (preset?.sunElevation ?? 45) < 6;
  const facadeX = terra.facadeX;

  // ---- directional term of the baked window-reveal shading -----------------
  // The flat ambient-occlusion bake is safe everywhere, but the extra kick that
  // blows out the sun-facing jamb and crushes the other only belongs in a frame
  // that HAS a hard sun. Fade it out below ~25 degrees of elevation and kill it
  // under overcast, so dusk and the overcast preset never get a baked highlight
  // aimed at a sun that is not in the sky.
  const elev = preset?.sunElevation ?? 45;
  const hard = Math.min(1, Math.max(0, (elev - 8) / 17));
  const k = hard * hard * (3 - 2 * hard) * (1 - (preset?.overcast ?? 0));
  const sd = preset?.sunDirection;
  setSunBake(k > 0.01 && sd ? { d: [sd.x, sd.y, sd.z], k } : null);

  const B = new Builder(THREE);
  const C = (hex, k = 1) => {
    const c = new THREE.Color(hex);
    return [c.r * k, c.g * k, c.b * k];
  };

  const glassFn = (rr) => {
    if (nightMode && rr.bool(0.42)) return C(0xffd9a2, 0.85);
    const v = rr.range(0.55, 1.5);
    if (rr.bool(0.12)) return C(0x2a2016, v * 1.2);     // warm curtained interior
    if (rr.bool(0.14)) return C(0x1c2a30, v * 1.5);     // paler / dusty pane
    return [0.022 * v, 0.031 * v, 0.044 * v];
  };
  const litFn = (rr) => nightMode && rr.bool(0.38);

  const groundAt = (x, z) => {
    const v = terra.heightAt(x, z);
    return Number.isFinite(v) ? v : 0;
  };

  /* --- place one building ------------------------------------------------ */
  function place(spec) {
    const { side, zc, w, depth, type } = spec;
    const yaw = side > 0 ? -Math.PI / 2 : Math.PI / 2;
    const fx = side > 0 ? facadeX : -facadeX;

    // sample the four base corners in world space
    const cx = [];
    for (const lx of [-w / 2, w / 2]) {
      for (const lz of [0, -depth]) {
        const wx = side > 0 ? fx - lz : fx + lz;
        const wz = side > 0 ? zc + lx : zc - lx;
        cx.push(groundAt(wx, wz));
      }
    }
    const baseY = Math.max(...cx);
    const minY = Math.min(...cx);
    const frontY = (cx[0] + cx[2]) * 0.5;

    const m = new THREE.Matrix4().makeRotationY(yaw);
    m.setPosition(fx, baseY, zc);

    const sc = pickScheme(r, spec.side);
    const o = {
      w, depth,
      body: C(sc[0], r.range(0.92, 1.08)),
      trim: C(sc[1], r.range(0.95, 1.04)),
      accent: C(sc[2]),
      brick: C(r.pick(BRICK_TINT)),
      garage: C(r.pick(ROLLUP), r.range(0.85, 1.1)),
      rollup: (rr) => C(rr.pick(ROLLUP), rr.range(0.8, 1.12)),
      awning: C(sc[2], 0.95),
      metalCol: C(0xd8dcda, r.range(0.85, 1.0)),
      glassFn: (rr) => glassFn(rr),
      lit: litFn,
      lod: spec.lod ?? 0,
      floors: spec.floors,
      skirt: Math.min(minY, baseY) - baseY - 6,
      stoopBase: Math.max(-1.6, Math.min(0, frontY - baseY)),
      sign: spec.sign,
      blade: spec.blade,
      bodyKey: spec.bodyKey,
    };

    B.with(m, () => {
      switch (type) {
        case 'victorian': victorian(B, THREE, r, o); break;
        case 'flats': flats(B, THREE, r, o); break;
        case 'storefront': storefront(B, THREE, r, o); break;
        case 'brick': brickShop(B, THREE, r, o); break;
        case 'warehouse': warehouse(B, THREE, r, o); break;
        default: flats(B, THREE, r, o); break;
      }
      if (spec.exposedSide) sideWall(B, THREE, r, {
        ...o, sideSign: spec.exposedSign, dir: spec.exposedSide,
      });
    });

    boxes.push({
      min: [Math.min(fx, side > 0 ? fx + depth : fx - depth), baseY - 6, zc - w / 2],
      max: [Math.max(fx, side > 0 ? fx + depth : fx - depth), baseY + 12, zc + w / 2],
    });
  }

  const boxes = [];

  /**
   * Publish the world-space footprint of something just built, so the collision
   * seam can make it solid.
   *
   * Every loop below calls this. It used to be only the main-street loop, which
   * meant the corner rows, the street continuing into the haze, the hillside
   * carpet and the downtown towers were all meshes you could sprint straight
   * through — a city that was solid for the first four blocks and scenery after
   * that. The arguments are the LOCAL rect the type functions draw into
   * (x0..x1 across the frontage, z0..z1 into the lot) plus the same yaw and
   * origin handed to the Matrix4, so this cannot drift from the geometry the
   * way a separately maintained table would.
   *
   * `y0`/`y1` are the vertical band, and they matter: the 210 hillside houses
   * stand tens of metres above the roadway and a footprint with no height would
   * wall off the road under each one.
   */
  function footprint(cx, cz, yaw, x0, z0, x1, z1, y0, y1) {
    const c = Math.cos(yaw), s = Math.sin(yaw);
    let mnx = Infinity, mnz = Infinity, mxx = -Infinity, mxz = -Infinity;
    for (const lx of [x0, x1]) {
      for (const lz of [z0, z1]) {
        const wx = cx + lx * c + lz * s;          // makeRotationY, verbatim
        const wz = cz - lx * s + lz * c;
        if (wx < mnx) mnx = wx;
        if (wx > mxx) mxx = wx;
        if (wz < mnz) mnz = wz;
        if (wz > mxz) mxz = wz;
      }
    }
    const box = { min: [mnx, y0, mnz], max: [mxx, y1, mxz] };
    // Everything on the grid is axis-aligned and min/max IS the footprint. The
    // downtown towers are not: they sit at up to 14 degrees off the grid, and
    // their bounding box overshoots the drawn shell by 5 m at a corner — enough
    // to lay an invisible wall across the carriageway, which is exactly what it
    // did at dusk before these fields existed. So a rotated shape also carries
    // its true oriented rectangle, and whoever consumes this should prefer it.
    if (Math.abs(s) > 1e-6 && Math.abs(c) > 1e-6) {      // not a right angle
      const mx = (x0 + x1) * 0.5, mz = (z0 + z1) * 0.5;
      box.yaw = yaw;
      box.cx = cx + mx * c + mz * s;
      box.cz = cz - mx * s + mz * c;
      box.hx = Math.abs(x1 - x0) * 0.5;
      box.hz = Math.abs(z1 - z0) * 0.5;
    }
    boxes.push(box);
  }

  const lastScheme = { 1: -1, '-1': -1 };
  const lastBlade = { 1: -1, '-1': -1 };
  function pickBlade(rr, side) {
    let i = rr.int(0, VSIGN_COUNT - 1);
    for (let k = 0; k < 4 && i === lastBlade[side]; k++) i = rr.int(0, VSIGN_COUNT - 1);
    lastBlade[side] = i;
    return i;
  }
  function pickScheme(rr, side) {
    let i = rr.int(0, SCHEMES.length - 1);
    // never two neighbours from the same scheme, and rarely two pale ones
    for (let k = 0; k < 4 && i === lastScheme[side]; k++) i = rr.int(0, SCHEMES.length - 1);
    lastScheme[side] = i;
    return SCHEMES[i];
  }

  /* ======================================================= the district ===
   *
   * Everything below places geometry against ONE rectangle and ONE block
   * table, both handed over by the terrain piece. Before this the module had
   * its own private idea of where the city was: 210 houses scattered to
   * x = ±430, towers to z = -1101, a strip of fabric blocks running to
   * z = -640 — all of it outside the road network, all of it walkable, and
   * none of it lining up with a single street the terrain actually drew.
   */
  const grid = (terra.blocks && terra.district)
    ? { blocks: terra.blocks, district: terra.district }
    : syntheticGrid();
  const DIST = grid.district;
  const BLOCKS = grid.blocks;
  /** Half-width of the frontage band a facade may occupy on a block edge. */
  const inDistrict = (x, z, m = 0) => x >= DIST.minX - m && x <= DIST.maxX + m
    && z >= DIST.minZ - m && z <= DIST.maxZ + m;

  /**
   * Placed footprints in XZ, for overlap rejection. Block corners are claimed
   * twice — once by the run along the north edge and once by the run down the
   * west edge — and without this the two interpenetrate at every corner of
   * every block. First come, first served, which is why the hero street runs
   * before the fill.
   */
  const claims = [];
  function claim(x0, z0, x1, z1) {
    claims.push([Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1)]);
  }
  function free(x0, z0, x1, z1, pad = 0.4) {
    const a0 = Math.min(x0, x1) - pad, a1 = Math.max(x0, x1) + pad;
    const b0 = Math.min(z0, z1) - pad, b1 = Math.max(z0, z1) + pad;
    for (const c of claims) {
      if (a0 < c[2] && a1 > c[0] && b0 < c[3] && b1 > c[1]) return false;
    }
    return true;
  }

  /* --- the hero street ---------------------------------------------------
   * Unchanged in every respect that shows: same type mix, same widths, same
   * facade line at x = ±facadeX. The only thing that moved is the z EXTENT of
   * each run, which is now the block rectangle instead of a hand-typed range
   * that overhung the cross streets at both ends. */
  const heroRows = BLOCKS.filter((b) => b.i === 0 || b.i === -1)
    .filter((b, i, a) => a.findIndex((q) => q.j === b.j) === i)
    .sort((a, b) => b.z1 - a.z1);            // south (nearest the camera) first
  for (let bi = 0; bi < heroRows.length; bi++) {
    const row = heroRows[bi];
    const kind = ROW_KINDS[bi % ROW_KINDS.length];
    for (const side of [1, -1]) {
      let z = row.z1;
      let first = true;
      while (z > row.z0 + 4) {
        const pick = pickType(r, kind, bi);
        const w = Math.min(pick.w(r), Math.abs(z - row.z0));
        if (w < 5.2) break;
        const zc = z - w / 2;
        const isFirst = first;
        const isLast = z - w <= row.z0 + 8;
        const dep = pick.depth(r);
        place({
          side, zc, w, depth: dep, type: pick.type,
          floors: pick.floors ? pick.floors(r) : undefined,
          sign: pick.sign ? r.int(0, SIGN_COUNT - 1) : undefined,
          blade: pick.type === 'storefront' && r.bool(0.28),
          bladeCell: pickBlade(r, side),
          bodyKey: pick.bodyKey,
          lod: 0,
          exposedSide: isFirst ? (side > 0 ? 1 : -1) : (isLast ? (side > 0 ? -1 : 1) : 0),
        });
        claim(side > 0 ? facadeX : -facadeX, zc - w / 2,
          side > 0 ? facadeX + dep : -facadeX - dep, zc + w / 2);
        z -= w + r.range(0.05, 0.14);
        first = false;
      }
    }
  }

  /* --- one building on any block edge, facing any of the four ways --------
   * `place()` above only knows how to stand beside a north-south street. This
   * is the general form: a front point, an outward normal, and the same local
   * draw rect every type function uses (x -w/2..w/2 across the frontage,
   * z -depth..0 into the lot). yaw = atan2(n.x, n.z) reproduces `place()`
   * exactly for n = (∓1, 0), which is the check that this is the same
   * convention and not a second one. */
  function placeAt(o) {
    const { fx, fz, nx, nz, w, depth, type } = o;
    const yaw = Math.atan2(nx, nz);
    const c = Math.cos(yaw), s = Math.sin(yaw);
    // world position of a local (lx, lz) — makeRotationY, verbatim
    const wx = (lx, lz) => fx + lx * c + lz * s;
    const wz = (lx, lz) => fz - lx * s + lz * c;
    const cy = [];
    for (const lx of [-w / 2, w / 2]) for (const lz of [0, -depth]) cy.push(groundAt(wx(lx, lz), wz(lx, lz)));
    const baseY = Math.max(...cy), minY = Math.min(...cy);
    const m = new THREE.Matrix4().makeRotationY(yaw);
    m.setPosition(fx, baseY, fz);
    const sc = pickScheme(r, o.side ?? 1);
    const opt = {
      w, depth,
      body: C(sc[0], r.range(0.92, 1.08)),
      trim: C(sc[1], r.range(0.95, 1.04)),
      accent: C(sc[2]),
      brick: C(r.pick(BRICK_TINT)),
      garage: C(r.pick(ROLLUP), r.range(0.85, 1.1)),
      rollup: (rr) => C(rr.pick(ROLLUP), rr.range(0.8, 1.12)),
      awning: C(sc[2], 0.95),
      metalCol: C(0xd8dcda, r.range(0.85, 1.0)),
      glassFn: (rr) => glassFn(rr),
      lit: litFn,
      lod: o.lod ?? 1,
      floors: o.floors,
      skirt: Math.min(minY - baseY - 6, -6),
      stoopBase: 0,
      sign: o.sign,
      h: o.h,
      col: o.col,
      bodyKey: o.bodyKey,
    };
    B.with(m, () => {
      switch (type) {
        case 'victorian': victorian(B, THREE, r, opt); break;
        case 'flats': flats(B, THREE, r, opt); break;
        case 'storefront': storefront(B, THREE, r, opt); break;
        case 'brick': brickShop(B, THREE, r, opt); break;
        case 'warehouse': warehouse(B, THREE, r, opt); break;
        case 'fabric': fabric(B, THREE, r, opt); break;
        default: flats(B, THREE, r, opt); break;
      }
      // The flank a corner building shows to the cross street. Without this
      // every one of the district's 21 intersections is framed by four blank
      // slabs — which is exactly what the block fill looked like on its first
      // run, and why `sideWall` was written for the hero street in round 3.
      if (o.exposedSide && type !== 'fabric') {
        sideWall(B, THREE, r, { ...opt, dir: o.exposedSide });
      }
    });
    const top = type === 'fabric' ? (o.h ?? 14) + 0.4 : 16;
    footprint(fx, fz, yaw, -w / 2, -depth - 0.2, w / 2, 0.2, baseY - 6, baseY + top);
    claim(wx(-w / 2, 0), wz(-w / 2, 0), wx(w / 2, -depth), wz(w / 2, -depth));
  }

  /**
   * Fill one block edge with a frontage.
   *
   * (ax, az) -> (bx, bz) is the edge, walked in order; (nx, nz) is the
   * outward normal, i.e. which way the shopfronts face. Everything is
   * rejected against `claims`, so a run that reaches a corner another run
   * already took simply stops there instead of growing through it.
   */
  function frontage(ax, az, bx, bz, nx, nz, opt) {
    const len = Math.hypot(bx - ax, bz - az);
    if (len < 8) return 0;
    const ux = (bx - ax) / len, uz = (bz - az) / len;
    // Which way local +x points along the run, so the first and last building
    // of the row can be told which flank of theirs is exposed to the corner.
    const yaw0 = Math.atan2(nx, nz);
    const sgn = (ux * Math.cos(yaw0) - uz * Math.sin(yaw0)) > 0 ? 1 : -1;
    let placed = 0;
    let t = 0.2;
    while (t < len - 7) {
      const w = Math.min(opt.width(r), len - t - 0.2);
      if (w < 6.5) break;
      const depth = opt.depth(r);
      const cx = ax + ux * (t + w / 2), cz = az + uz * (t + w / 2);
      // The lot this candidate would occupy: w along the edge, `depth` back
      // along -n. Every edge here is axis-aligned, so this is exact.
      const gx = cx - nx * depth / 2, gz = cz - nz * depth / 2;
      const hx = Math.abs(ux) * w / 2 + Math.abs(nx) * depth / 2;
      const hz = Math.abs(uz) * w / 2 + Math.abs(nz) * depth / 2;
      // 5 cm of pad, not 30: neighbours down a run are separated by ~20 cm of
      // party-wall gap, and a pad wider than that rejects every second
      // building in the row for touching the one before it.
      if (free(gx - hx, gz - hz, gx + hx, gz + hz, 0.05)) {
        const type = opt.type(r);
        const isFirst = placed === 0;
        const isLast = t + w > len - 20;
        placeAt({
          fx: cx, fz: cz, nx, nz, w, depth, type,
          lod: opt.lod, h: opt.h ? opt.h(r) : undefined,
          col: opt.col ? C(r.pick(opt.col)) : undefined,
          floors: opt.floors ? opt.floors(r) : undefined,
          sign: opt.sign && r.bool(0.5) ? r.int(0, SIGN_COUNT - 1) : undefined,
          bodyKey: type === 'brick' ? 'brick' : undefined,
          exposedSide: isFirst ? -sgn : (isLast ? sgn : 0),
        });
        placed++;
      }
      t += w + r.range(0.16, 0.55);
    }
    return placed;
  }

  /* --- every other block edge in the district ----------------------------
   * This is the fix for "turn the camera 90 degrees and the city is bare tan
   * ground". Twelve blocks, four edges each, minus the two the hero street
   * already owns: every reachable street now has a built face on both sides.
   *
   * NO `fabric` IN THE DISTRICT. The previous cut here was
   *   `NEAR = hypot(x, z + 40) < 210` -> farOpt `type: () => 'fabric'`,
   * and the four blocks at j = -4 and j = -5 (centres 244 m and 320 m out)
   * failed it. `fabric` is the backdrop primitive — one tiled window grid, no
   * ground floor, no doors, no shopfronts, no cornice, meeting the sidewalk
   * with no plinth. Standing on the z = -318 carriageway you were looking at
   * the rim-house LOD from eleven metres away, on both sides of the street.
   * That is the SAME defect the previous round was fixing, rotated ninety
   * degrees: the density cliff moved from east-west to north-south rather than
   * going away.
   *
   * So the district gets real typed buildings everywhere, and the gradient is
   * one of CHARACTER, not of fidelity: the blocks near the origin are the
   * painted-lady/storefront neighbourhood, and the northern blocks toward the
   * water turn industrial — brick shops, warehouses, roll-up doors. Both have a
   * ground floor and a roofline. `fabric` survives only where nothing reaches
   * it: the rim carpet and the towers across the bay. */
  const nearOpt = {
    width: (q) => q.range(8, 14),
    depth: (q) => q.range(13, 19),
    type: (q) => q.pick(['victorian', 'flats', 'flats', 'storefront', 'brick', 'victorian']),
    floors: (q) => q.int(2, 4),
    sign: true,
    lod: 1,
  };
  /* The waterfront end. Wider, shallower-detailed types on purpose — a brick
   * shop or a warehouse is a fraction of a Victorian's triangle count and is
   * what actually stands between a produce market and a seawall — but every one
   * of them still has a shopfront, a door and a cornice at eye level. */
  const northOpt = {
    width: (q) => q.range(11, 21),
    depth: (q) => q.range(16, 24),
    type: (q) => q.pick(['brick', 'warehouse', 'brick', 'storefront', 'warehouse', 'flats']),
    floors: (q) => q.int(2, 3),
    sign: true,
    lod: 1,
  };
  let fillCount = 0;
  for (const b of BLOCKS) {
    const mz = (b.z0 + b.z1) / 2;
    // The character line, not a fidelity line: south of it the neighbourhood,
    // north of it the working waterfront. Both sides are real buildings.
    const opt = mz > -230 ? nearOpt : northOpt;
    // south face (+Z) and north face (-Z) first: they are the long edges, so
    // letting them claim the corners keeps the short runs off the sidewalk.
    fillCount += frontage(b.x0, b.z1, b.x1, b.z1, 0, 1, opt);
    fillCount += frontage(b.x1, b.z0, b.x0, b.z0, 0, -1, opt);
    // west face; skipped on i = 0 blocks, whose west face IS the hero street
    if (b.i !== 0) fillCount += frontage(b.x0, b.z0, b.x0, b.z1, -1, 0, opt);
    // east face; skipped on i = -1 blocks for the same reason
    if (b.i !== -1) fillCount += frontage(b.x1, b.z1, b.x1, b.z0, 1, 0, opt);
  }

  /* ======================================================== the edge cap ===
   * WEST is a hillside and SOUTH is a construction site — both are capped by
   * 40-street-props, which owns retaining walls, hoarding and barricades.
   * EAST is capped here, because the honest cap for a city street is another
   * city block: an unbroken frontage on the far side of the perimeter street,
   * so all seven east-west streets simply T-junction into it the way a street
   * against a hill does. It is solid for free — these are `boxes` like any
   * other building. */
  let capCount = 0;
  capCount += frontage(DIST.maxX, DIST.minZ + 2, DIST.maxX, DIST.maxZ - 2, -1, 0, {
    width: (q) => q.range(9, 16),
    depth: (q) => q.range(18, 30),
    type: (q) => q.pick(['flats', 'brick', 'warehouse', 'flats', 'storefront']),
    floors: (q) => q.int(2, 4),
    sign: true,
    lod: 1,
  });

  /* ================================================ outside the district ===
   * The residential carpet. Same 210 houses, same look; they used to be
   * scattered from x = ±38 (in the middle of the road network) out to ±430
   * with nothing between them and the player. Now they stand on the RIM —
   * the hills the terrain raises east, west and south of the district — where
   * they are visible over every rooftop and unreachable behind the cap. */
  let carpet = 0;
  /* STANDOFF — how far outside the district's own edge the carpet may start.
   *
   * South was `+26`, which put the nearest shell at z = 98: thirty metres
   * behind a hoarding you can walk up and touch, 12.6 m tall, subtending some
   * twenty-three degrees from the sidewalk. Shoulder to shoulder up the hill
   * with no roads and no gaps, that is not a city receding into distance, it is
   * a painted flat standing at arm's length behind a fence. Ninety metres of
   * standoff puts the first roofline where atmosphere and the hoarding can do
   * their job.
   *
   * East is the one that is not about looks: the east cap's own buildings run
   * to x ≈ 128, and the shoulder used to start at 118 — inside them.
   */
  const SOUTH_STANDOFF = 92;
  const WEST_SHOULDER = 116, EAST_SHOULDER = 142;
  for (let i = 0; i < 620; i++) {
    let x, z, near;
    // Biased hard toward the district edge: `q*q` puts two thirds of them in
    // the first third of the shoulder, which is the band you actually see over
    // the retaining wall and the hoarding. Spread flat, the same houses land
    // one per 2400 m² and the hill reads as bare ground with a slab on it.
    const q = r.range(0, 1) ** 2;
    if (r.bool(0.66)) {                       // the east and west shoulders
      const side = r.sign();
      x = side * ((side > 0 ? EAST_SHOULDER : WEST_SHOULDER) + q * 300);
      z = r.range(DIST.minZ - 20, 230);
      near = q;
    } else {                                  // the hill climbing away south
      x = r.range(-340, 340);
      z = DIST.maxZ + SOUTH_STANDOFF + q * 330;
      near = q;
    }
    if (inDistrict(x, z, 20)) continue;
    // GAPS. A carpet with no holes in it reads as one object — a wall — however
    // many boxes it is made of. Thinned hardest at the near edge, where the
    // gaps are big enough to see ground and sky through.
    if (r.bool(0.34 * (1 - near))) continue;
    // Houses, not slabs, and GRADED: the near rank is single-storey, and the
    // taller stuff only appears far enough back to read as distance rather than
    // as a slab leaning over the fence. Flat, they all sat at 5.5-12 m and the
    // nearest one was as tall as the ones on the skyline behind it, which is
    // exactly what kills the depth cue.
    const w = r.range(7.5, 14) * (0.8 + near * 0.5);
    const depth = r.range(8, 15) * (0.8 + near * 0.5);
    const h = r.range(4.2, 6.4) + near * r.range(2.0, 11.0);
    const baseY = groundAt(x, z);
    if (baseY < -60) continue;                // do not build in the bay
    const yaw = r.bool(0.5) ? 0 : Math.PI / 2;
    const m = new THREE.Matrix4().makeRotationY(yaw);
    m.setPosition(x, baseY, z);
    B.with(m, () => fabric(B, THREE, r, { w, depth, h, col: C(r.pick(FABRIC_TINT)) }));
    footprint(x, z, yaw, -w / 2, -depth - 0.2, w / 2, 0.2, baseY - 3, baseY + h + 0.4);
    carpet++;
  }

  /* --- downtown, across the water ----------------------------------------
   * The towers used to stand on the same ground the player walks on, from
   * z = -430 to -1101, with a corridor cut through them so the road could get
   * past. Now the bay is between them and the district: the shoreline is at
   * z ≈ -437 and the far shore climbs out at ≈ -675, so downtown sits on the
   * far side of the water where a skyline belongs and no footpath reaches. */
  const towers = [];
  for (let i = 0; i < 30; i++) {
    // Kept inside |x| < 240 on purpose. Spread wider they climb the rim
    // shoulders, and a skyline standing on the hilltops either side of a
    // two-storey neighbourhood is not a skyline, it is a mistake.
    const x = Math.max(-240, Math.min(240, r.gauss(-20, 118)));
    const z = -r.range(730, 1180);
    const w = r.range(24, 50);
    const d = r.range(24, 48);
    const h = r.range(58, 175) * (1 - Math.min(0.42, Math.abs(x) / 620));
    towers.push({ x, z, w, d, h });
  }
  // the pyramid — one silhouette that says San Francisco and nothing else
  towers.push({ x: -40, z: -790, w: 52, d: 52, h: 190, taper: 0.80 });
  for (const tw of towers) {
    const baseY = groundAt(tw.x, tw.z);
    if (baseY < -40) continue;                 // in the water — skip it
    const yaw = r.range(-0.25, 0.25);
    const m = new THREE.Matrix4().makeRotationY(yaw);
    m.setPosition(tw.x, baseY, tw.z);
    B.with(m, () => tower(B, THREE, r, {
      w: tw.w, depth: tw.d, h: tw.h, taper: tw.taper ?? 0,
      setback: tw.taper ? 0 : (r.bool(0.4) ? 1 : 0),
      col: C(r.pick(TOWER_TINT)),
    }));
    // The tapered one is centred in z; the rest run z -depth..0. These are the
    // only footprints in the city that are off the grid, which is why
    // footprint() bothers to carry an orientation at all.
    const z0 = tw.taper ? -tw.d / 2 : -tw.d;
    const z1 = tw.taper ? tw.d / 2 : 0;
    footprint(tw.x, tw.z, yaw, -tw.w / 2, z0, tw.w / 2, z1, baseY - 2, baseY + tw.h + 6);
  }

  console.log(`[30-buildings] district x ${DIST.minX}..${DIST.maxX} z ${DIST.minZ}..${DIST.maxZ}; `
    + `${BLOCKS.length} blocks, ${fillCount} block-edge frontage, ${capCount} east cap, `
    + `${carpet} rim houses, ${towers.length} towers across the water`);

  /* --- flush ------------------------------------------------------------- */
  const mats = makeMaterials(THREE, renderer, nightMode);
  liveMats = mats;
  let meshes = 0;
  for (const key of B.keys()) {
    const geo = B.build(key);
    if (!geo) continue;
    const mat = mats[key] || mats.stucco;
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = `buildings:${key}`;
    mesh.castShadow = key !== 'lit' && key !== 'curtain';
    mesh.receiveShadow = key !== 'lit';
    group.add(mesh);
    meshes++;
  }

  // Only now is the build committed: a throw above leaves nothing in the scene
  // and lets the caller retry cleanly.
  built = true;
  builtSource = terra.source;

  ctx.registry.set('buildings', {
    group, boxes,
    facadeX, roadHalfWidth: ROAD_HALF,
    blocks: BLOCKS, district: DIST,
    // Centreline z of every east-west street the hero-street frontage leaves a
    // gap for. Derived from the block table now, not from three numbers typed
    // here that missed the actual carriageways by 7 m.
    crossStreets: heroRows.slice(0, -1).map((b, k) => (b.z0 + heroRows[k + 1].z1) / 2),
    groundSource: terra.source,
  });

  console.log(`[30-buildings] ${meshes} meshes, ${B.triangles() | 0} tris, ` +
    `${boxes.length} collision footprints, ` +
    `${(performance.now() - t0).toFixed(0)} ms, ground=${terra.source}`);
}

/* ------------------------------------------------------- type selection -- */

function pickType(r, kind, bi) {
  const V = { type: 'victorian', w: (q) => q.range(6.6, 8.6), depth: (q) => q.range(13, 17) };
  const F = { type: 'flats', w: (q) => q.range(8.5, 13.5), depth: (q) => q.range(14, 19) };
  const S = { type: 'storefront', w: (q) => q.range(7.5, 13.5), depth: (q) => q.range(16, 24), sign: true };
  const K = { type: 'brick', w: (q) => q.range(13, 24), depth: (q) => q.range(20, 30), sign: true };
  const W = { type: 'warehouse', w: (q) => q.range(16, 28), depth: (q) => q.range(22, 34), sign: true };

  if (kind === 'commercial') return r.pick([S, S, S, V, F, S, V]);
  if (kind === 'residential') return r.pick([V, V, V, F, V, F, S]);
  if (kind === 'industrial') return r.pick([K, K, W, K, S, K]);
  return r.pick([F, S, F, V, S, F]);
}

/* ------------------------------------------------------------- side wall -- */

/**
 * Corner buildings show a flank to the cross street; give it real windows so
 * the intersection gaps do not read as blank slabs.
 * dir = +1 for the local +X flank, -1 for the -X flank.
 */
function sideWall(B, THREE, r, o) {
  const dir = o.dir;
  if (!dir) return;
  const w = o.w, depth = o.depth;
  const yaw = dir > 0 ? Math.PI / 2 : -Math.PI / 2;
  const m = new THREE.Matrix4().makeRotationY(yaw);
  m.setPosition(dir * (w / 2 + 0.015), 0, -depth / 2);
  const key = o.bodyKey === 'brick' ? 'brick' : 'stucco';
  const col = key === 'brick' ? o.brick : mul(o.body, 0.95);
  const s = TILE[key];
  const nUp = o.floors ?? 3;
  const gh = 3.3, fh = 3.3;
  const rows = [];
  const n = Math.max(2, Math.floor(depth / 4.2));
  for (let f = 0; f < nUp; f++) {
    const y0 = gh + f * fh + 0.8, y1 = gh + (f + 1) * fh - 0.55;
    const cols = [];
    for (let i = 0; i < n; i++) {
      const cxw = -depth / 2 + depth * ((i + 0.5) / n);
      cols.push({
        x0: cxw - 0.48, x1: cxw + 0.48, kind: 'sash', depth: 0.30,
        glass: o.glassFn(r), trim: o.trim, casingW: 0.10, sillOut: 0.07,
        blind: r.bool(0.3) ? r.range(0.4, 0.8) : 0,
      });
    }
    rows.push({ y0, y1, cols });
  }
  B.with(m, () => {
    wall(B, {
      key, x0: -depth / 2, x1: depth / 2, y0: 0, y1: gh + nUp * fh, z: 0,
      col, s, rows,
    });
  });
}
