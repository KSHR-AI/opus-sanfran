/**
 * 40-street-props — street density for Mirage.
 *
 * Owns everything that stands on, hangs over or lies on a San Francisco
 * sidewalk: streetlights with cobra-head mast arms, mast-arm traffic signals,
 * wooden utility poles with sagging crossarm spans, Muni trolley-bus overhead
 * catenary, projecting blade signs, awnings, hydrants, parking meters,
 * newspaper boxes, a Muni shelter, bins, dumpsters, bagged refuse, and litter.
 * Street trees are London plane, Indian laurel fig and Monterey cypress —
 * SF species. There are no palms in this file and there never will be.
 *
 * Placement is driven by `registry.on('terrain', ...)`: the terrain module owns
 * the road cross-section, the sidewalk polygons and the ground height, and this
 * module reads all three (through generous key aliases) before it puts anything
 * down. If no terrain module has published by the first frame, a flat default
 * SF cross-section is used so the street is never empty.
 *
 * COLLISION: everything here that a body cannot walk through publishes its
 * footprint as `solids` on the registry — see `solidCyl` / `solidBox` in
 * buildAll. Until that existed this whole layer was scenery: you sprinted
 * through poles, trees, meters and hydrants without so much as a deceleration.
 * Making it solid forced the layout honest as well, because the usable pavement
 * here is 1.5 m wide and furniture cannot be scattered across it — see
 * `standX`, which keeps every solid in a band hugging the kerb and reserves a
 * walkable lane against the building line.
 */
import * as THREE from 'three';
import { Batcher } from '../lib/40-street-props/batch.js';
import { Atlas, barkPlane, barkFicus, barkCypress, foliage, radialGlow, contactShadow, metalGrunge, litterSheet } from '../lib/40-street-props/tex.js';
import { buildSignAtlas } from '../lib/40-street-props/signs.js';
import { Props } from '../lib/40-street-props/props.js';
import { tree } from '../lib/40-street-props/trees.js';

/* -------------------------------------------------------------- defaults -- */

/**
 * Default SF commercial cross-section, in metres from the centreline.
 * 14m of roadway (two lanes + parking each side) and a 4.2m sidewalk is a
 * Valencia / Fillmore / Geary-frontage profile. Every factory reads these —
 * there are no inline x constants anywhere below, so an integrator retunes the
 * whole street by editing this one object (or by publishing better numbers on
 * `terrain`).
 */
const DEFAULT_LAYOUT = {
  roadHalf: 6.4,        // centreline -> curb face
  sidewalkW: 2.5,       // curb -> the line props may not cross
  walkOuter: 8.9,       // curb + sidewalk
  facadeX: 8.9,         // where signage bolts to a wall
  curbHeight: 0.15,
  crossHalf: 7.0,       // fallback half-width of a cross-street ROADWAY
  crossings: [{ z: -14, half: 8.4 }, { z: -90, half: 6.6 }, { z: -166, half: 6.6 }, { z: -242, half: 6.6 }],
  zNear: 26,
  zFar: -250,
};

/**
 * How wide each solid prop actually is at body height, in metres, read off the
 * meshes in lib/40-street-props/props.js. These are the numbers published to
 * the collision seam, so they are measurements, not guesses: a pole's widest
 * cylinder is r 0.20, a streetlight's base is r 0.25, a hydrant with its
 * side nozzles reaches 0.254, a parking meter's plinth is r 0.175. Anything
 * listed short would let a body clip the mesh; anything listed long would put
 * an invisible edge in the street.
 */
const POLE_R = 0.20;        // utilityPole: cyl(0.125, 0.20)
const LAMP_R = 0.22;        // streetlight: cyl(0.20, 0.25) base collar
const SIGNAL_R = 0.28;      // trafficSignal: cyl(0.26, 0.32) concrete plinth
const HYDRANT_R = 0.25;     // hydrant: 0.17 offset + 0.084 nozzle
const METER_R = 0.17;       // parkingMeter: cyl(0.145, 0.175) plinth
const REGSIGN_R = 0.10;     // regulationSign: a 0.032 post; the plate is overhead
const BIN_R = 0.34;         // trashCan: cyl(0.30, 0.32) + lid
const PLANTER_R = 0.47;     // planter: cyl(0.44, 0.46) rim
const TRUNK_R = 0.30;       // tree: rBot * 1.35 at the flare, per unit scale
const NEWSBOX_HZ = 0.24;    // newsboxRow: 0.42 deep, across the walk
const UBOX_HX = 0.35;       // utilityBox: d tops out at 0.70
const UBOX_HZ = 0.73;       // utilityBox: w tops out at 1.45
const MAIL_HX = 0.27;       // mailbox: 0.54 deep
const MAIL_HZ = 0.31;       // mailbox: 0.62 wide
const RACK_HX = 0.06;       // bikeRack: a 0.034 tube hoop, laid along the kerb
const RACK_HZ = 0.44;
const DUMP_HX = 0.65;       // dumpster: 1.3 deep
const DUMP_HZ = 0.95;       // dumpster: 1.9 long
const SHELTER_HX = 0.75;    // busShelter: 1.5 deep
const SHELTER_HZ = 2.20;    // busShelter: 4.4 long

const state = {
  root: null,
  built: false,
  ctx: null,
  mats: null,
  art: null,
  layout: null,
  windUniform: { value: 0 },
  lamps: [],
  lights: [],
};

/* ---------------------------------------------------------- terrain read -- */

const isFn = (f) => typeof f === 'function';
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
function pick(...vals) { for (const v of vals) { const n = num(v); if (n !== undefined) return n; } return undefined; }
function pickFn(obj, keys) {
  if (!obj) return null;
  for (const k of keys) if (isFn(obj[k])) return obj[k].bind(obj);
  return null;
}

/**
 * Turn whatever the terrain module published into the layout this file needs.
 * Falls back through: terrain -> the buildings module's published frontage
 * (it names `facadeX` / `roadHalfWidth` / `crossStreets`) -> DEFAULT_LAYOUT.
 * There are no inline x constants below this function.
 */
function resolveLayout(t, ctx) {
  const L = { ...DEFAULT_LAYOUT };
  let source = 'default';
  let terrainRoadHalf;

  /* ---- 1. terrain: the authority on the roadway and the ground ----------- */
  let heightAt = () => 0;
  let insideWalk = null;
  let polyCount = 0;

  if (t) {
    source = 'terrain';
    const surfaceAt = pickFn(t, ['surfaceAt']);
    const rawH = pickFn(t, ['heightAt', 'getHeight', 'sampleHeight', 'groundHeight', 'elevationAt', 'heightAtWorld', 'sample'])
      || (isFn(t.height) ? t.height.bind(t) : null);
    // surfaceAt() already includes the curb rise, which is exactly where a
    // hydrant or a parking meter has to stand.
    if (surfaceAt) {
      heightAt = (x, z) => { const s = surfaceAt(x, z); return num(s && s.y) ?? (rawH ? rawH(x, z) : 0); };
    } else if (rawH) {
      heightAt = rawH;
    }

    // The street the camera looks down: the one running along Z through x ~ 0.
    const streets = Array.isArray(t.streets) ? t.streets : null;
    const hero = streets && streets.find((s) => s && (s.axis === 'z' || s.axis === 'ns') && Math.abs(num(s.line) ?? 1e9) < 3);
    if (hero) {
      terrainRoadHalf = pick(hero.halfRoad, hero.halfWidth, hero.roadHalf);
      L.walkOuter = pick(hero.halfCorridor, terrainRoadHalf !== undefined ? terrainRoadHalf + (pick(t.sidewalkWidth) ?? L.sidewalkW) : undefined);
      L.parkEdge = pick(hero.parkEdge);
    }

    const sect = t.layout || t.street || t.streetLayout || t.section || t;
    const roadW = pick(sect.roadWidth, sect.streetWidth, sect.carriagewayWidth);
    terrainRoadHalf = terrainRoadHalf ?? pick(sect.roadHalfWidth, sect.roadHalf, sect.halfRoadWidth, sect.curbX,
      roadW !== undefined ? roadW / 2 : undefined);
    L.curbHeight = pick(t.curbHeight, sect.curbHeight, sect.curbH, sect.kerbHeight) ?? L.curbHeight;
    if (terrainRoadHalf !== undefined) {
      L.roadHalf = terrainRoadHalf;
      L.walkOuter = L.walkOuter ?? (terrainRoadHalf + (pick(t.sidewalkWidth, sect.sidewalkWidth, sect.sidewalkW) ?? L.sidewalkW));
    }

    // Cross streets. `half` is the ROADWAY half-width, not the corridor: the
    // corner pads either side of it are prime sidewalk, and excluding them
    // empties exactly the part of the frame the camera is standing in.
    if (streets) {
      const cross = streets
        .filter((s) => s && (s.axis === 'x' || s.axis === 'ew'))
        .map((s) => ({ z: num(s.line), half: pick(s.halfRoad, s.halfWidth, s.halfCorridor) ?? L.crossHalf }))
        .filter((c) => c.z !== undefined);
      if (cross.length) L.crossings = cross;
    }

    const rawWalks = t.sidewalkPolys || t.sidewalks || t.sidewalkPolygons || t.walkPolygons || null;
    const polys = normalisePolygons(rawWalks);
    polyCount = polys ? polys.length : 0;
    const isWalk = pickFn(t, ['isSidewalk', 'onSidewalk']);
    insideWalk = isWalk || (polys && polys.length ? makePointInPolys(polys) : null);
  }

  /* ---- 2. buildings: the authority on where the wall actually is --------- */
  // Signage hangs off building geometry, so the frontage has to be read from
  // whoever built it. If that frontage sits inside the terrain's sidewalk (the
  // two pieces disagree), clamp the furniture zone inward so props stay in
  // front of the wall instead of buried behind it.
  const b = ctx && ctx.registry.get('buildings');
  const bFacade = b ? pick(b.facadeX, b.buildingLine, b.frontageX) : undefined;
  L.walkOuter = L.walkOuter ?? (L.roadHalf + L.sidewalkW);
  L.facadeX = bFacade ?? L.walkOuter;

  const zoneOuter = Math.min(L.walkOuter, L.facadeX);
  const zoneInner = Math.min(L.roadHalf, zoneOuter - 1.5);
  L.clamped = Math.abs(zoneInner - L.roadHalf) > 0.05;
  // The real carriageway, kept even when the furniture zone gets clamped: mast
  // arms and signal arms have to reach over the LANES, not over the clamp.
  L.trueRoadHalf = L.roadHalf;
  L.roadHalf = zoneInner;
  L.sidewalkW = Math.max(1.4, zoneOuter - zoneInner);
  if (bFacade !== undefined) source += '+buildings';

  // A sidewalk mask only helps while our cross-section agrees with terrain's.
  if (L.clamped) insideWalk = null;

  return { layout: L, heightAt, insideWalk, source, polyCount };
}

/** Accept [[x,z],...] / [{x,z}] / [Vector3] / [{points:[...]}] and flatten. */
function normalisePolygons(raw) {
  if (!raw) return null;
  const list = Array.isArray(raw) ? raw : (Array.isArray(raw.polygons) ? raw.polygons : null);
  if (!list) return null;
  const out = [];
  for (const item of list) {
    const pts = Array.isArray(item) ? item : (item && (item.points || item.polygon || item.contour));
    if (!Array.isArray(pts) || pts.length < 3) continue;
    const poly = [];
    for (const p of pts) {
      if (Array.isArray(p) && p.length >= 2) poly.push([p[0], p.length >= 3 ? p[2] : p[1]]);
      else if (p && num(p.x) !== undefined) poly.push([p.x, num(p.z) !== undefined ? p.z : p.y]);
    }
    if (poly.length >= 3) out.push(poly);
  }
  return out.length ? out : null;
}

function makePointInPolys(polys) {
  return (x, z) => {
    for (const poly of polys) {
      let inside = false;
      for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
        const [xi, zi] = poly[i], [xj, zj] = poly[j];
        if ((zi > z) !== (zj > z) && x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-9) + xi) inside = !inside;
      }
      if (inside) return true;
    }
    return false;
  };
}

/* ------------------------------------------------------------- materials -- */

function buildArt(rng, wet) {
  const atlas = new Atlas(2048, 12);
  const art = buildSignAtlas(atlas, rng);
  const atlasTex = atlas.toTexture();

  const litterTex = litterSheet(rng);
  art.litter = [
    { u0: 0.00, v0: 0.5, u1: 0.5, v1: 1.0 },
    { u0: 0.50, v0: 0.5, u1: 1.0, v1: 1.0 },
    { u0: 0.00, v0: 0.0, u1: 0.5, v1: 0.5 },
    { u0: 0.50, v0: 0.0, u1: 1.0, v1: 0.5 },
  ];

  const grunge = metalGrunge(rng);
  const glowTex = radialGlow(0.0, 1.0);
  const shadowTex = contactShadow();
  const woodTex = barkCypress(rng);
  woodTex.repeat.set(1, 1);

  const barks = { plane: barkPlane(rng), ficus: barkFicus(rng), cypress: barkCypress(rng) };
  const leaves = { plane: foliage.plane(rng), ficus: foliage.ficus(rng), cypress: foliage.cypress(rng) };

  const std = (o) => new THREE.MeshStandardMaterial({ vertexColors: true, ...o });
  const mats = {
    paint: std({ map: grunge, roughness: 0.62 - wet * 0.24, metalness: 0.18 }),
    steel: std({ map: grunge, roughness: 0.38 - wet * 0.16, metalness: 0.82 }),
    dark: std({ roughness: 0.52 - wet * 0.2, metalness: 0.02 }),
    concrete: std({ map: grunge, roughness: 0.93 - wet * 0.35, metalness: 0.0 }),
    wood: std({ map: woodTex, roughness: 0.9 - wet * 0.28, metalness: 0.0 }),
    wire: std({ roughness: 0.42, metalness: 0.7 }),
    sign: std({ map: atlasTex, roughness: 0.56 - wet * 0.18, metalness: 0.06 }),
    fabric: std({ map: atlasTex, roughness: 0.88, metalness: 0.0 }),
    shrub: std({ roughness: 0.9, metalness: 0.0 }),
    glass: std({ roughness: 0.06, metalness: 0.0, transparent: true, opacity: 0.34, side: THREE.DoubleSide, depthWrite: false }),
    litter: std({ map: litterTex, roughness: 0.88, metalness: 0.0, alphaTest: 0.5, side: THREE.DoubleSide }),
    emit: new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
    glow: new THREE.MeshBasicMaterial({
      map: glowTex, vertexColors: true, transparent: true, depthWrite: false,
      blending: THREE.AdditiveBlending, toneMapped: false,
    }),
    decal: new THREE.MeshBasicMaterial({
      map: shadowTex, color: 0x000000, transparent: true, depthWrite: false,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, toneMapped: false,
    }),
  };

  for (const k of ['plane', 'ficus', 'cypress']) {
    mats[`bark_${k}`] = std({ map: barks[k], roughness: 0.94, metalness: 0.0 });
    mats[`leaf_${k}`] = std({
      map: leaves[k], roughness: 0.82, metalness: 0.0,
      alphaTest: 0.42, side: THREE.DoubleSide,
    });
    mats[`leaf_${k}`].onBeforeCompile = (shader) => {
      shader.uniforms.uWind = state.windUniform;
      shader.vertexShader = 'uniform float uWind;\n' + shader.vertexShader.replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
         float swayAmt = clamp((position.y - 2.5) * 0.10, 0.0, 0.55);
         float swayPh  = uWind + position.x * 0.31 + position.z * 0.21;
         transformed.x += sin(swayPh) * swayAmt * 0.16;
         transformed.z += cos(swayPh * 0.83) * swayAmt * 0.11;`,
      );
    };
    mats[`leaf_${k}`].customProgramCacheKey = () => 'sp-leaf-sway';
  }

  return { art, mats, atlasTex };
}

const FLAGS = {
  decal: { cast: false, receive: false, order: 3 },
  glow: { cast: false, receive: false, order: 8 },
  emit: { cast: false, receive: false },
  glass: { cast: false, receive: false, order: 6 },
  litter: { cast: false, receive: true },
};

/* ---------------------------------------------------------------- layout -- */

/** Simple 1-D occupancy per sidewalk so nothing is placed inside anything else. */
class Slots {
  constructor() { this.map = new Map(); }
  key(side) { return side < 0 ? 'L' : 'R'; }
  free(side, z, r) {
    const list = this.map.get(this.key(side));
    if (!list) return true;
    for (const s of list) if (Math.abs(s.z - z) < r + s.r) return false;
    return true;
  }
  take(side, z, r) {
    const k = this.key(side);
    if (!this.map.has(k)) this.map.set(k, []);
    this.map.get(k).push({ z, r });
  }
  claim(side, z, r) {
    if (!this.free(side, z, r)) return false;
    this.take(side, z, r);
    return true;
  }
}

/**
 * Contiguous walkable spans of one curb line, [lo, hi] in z, with the cross
 * street ROADWAYS punched out. A blanket "keep 2.2 m clear of any crossing"
 * rule looks reasonable and is catastrophic: the corner returns either side of
 * an intersection are the densest square metres on a real SF block, and on this
 * camera they are also the only sidewalk close enough to resolve. Punching out
 * exactly the carriageway — nothing more — keeps them.
 */
function walkRuns(zNear, zFar, crossings, pad) {
  const blocked = crossings
    .map((c) => [c.z - c.half - pad, c.z + c.half + pad])
    .sort((a, b) => a[0] - b[0]);
  const runs = [];
  let lo = zFar;
  for (const [b0, b1] of blocked) {
    if (b1 <= zFar || b0 >= zNear) continue;
    if (b0 > lo) runs.push([lo, Math.min(b0, zNear)]);
    lo = Math.max(lo, b1);
  }
  if (lo < zNear) runs.push([lo, zNear]);
  return runs.filter(([a, b]) => b - a > 1.2);
}

/**
 * Positions along one run, marching from the end the camera is nearest.
 * Anchoring at the corner rather than at a global stride phase is the whole
 * point: it guarantees a prop lands a metre past every corner return, which is
 * where the frame actually has resolution, instead of wherever `z -= 6.4`
 * happens to fall after three blocks of drift.
 */
function anchoredZs(lo, hi, stride, phase, camZ) {
  const out = [];
  if (hi - lo < phase * 0.5) return out;
  if (Math.abs(hi - camZ) <= Math.abs(lo - camZ)) {
    for (let z = hi - phase; z > lo + 0.2; z -= stride) out.push(z);
  } else {
    for (let z = lo + phase; z < hi - 0.2; z += stride) out.push(z);
  }
  return out;
}

function buildAll(ctx, terrain, noMask = false) {
  const { THREE: T, scene, preset } = ctx;
  const t0 = performance.now();

  // tear down anything from a previous (fallback) build
  disposeRoot();
  const root = new T.Group();
  root.name = '40-street-props';
  scene.add(root);
  state.root = root;

  const res = resolveLayout(terrain, ctx);
  const { layout: L, heightAt, source, polyCount } = res;
  const insideWalk = noMask ? null : res.insideWalk;
  state.layout = L;
  const rng = ctx.rng.fork('street-props');

  const wet = preset.wetness || 0;
  const lightLevel = preset.streetlights ? 1 : (preset.sunElevation < 2 ? 0.55 : 0);

  if (!state.mats) {
    const built = buildArt(rng.fork('art'), wet);
    state.mats = built.mats;
    state.art = built.art;
  }

  const B = new Batcher();
  const P = new Props(B, rng, state.art, { lightLevel });

  const camZ = ctx.camera.position.z;
  // heightAt/surfaceAt deliberately exclude the road crown, so anything lying
  // ON the carriageway has to drop back onto it or it floats a few centimetres.
  const crown = pick(terrain && terrain.crown, terrain && terrain.roadCrown) ?? 0;
  const gy = (x, z) => {
    const h = heightAt(x, z);
    return Number.isFinite(h) ? h : 0;
  };

  // Sidewalk membership test with a safety valve: if the published polygons
  // reject nearly everything we assume we misread the format and ignore them
  // rather than shipping an empty street.
  let rejected = 0, tested = 0;
  const onWalk = (x, z) => {
    if (!insideWalk) return true;
    tested++;
    if (insideWalk(x, z)) return true;
    rejected++;
    return false;
  };

  // Per-loop attempted/placed bookkeeping. Curbside furniture is the layer that
  // sells the ground plane, and when it silently fails to land there is nothing
  // in the frame to tell you so — hence explicit counters rather than a vibe.
  const tally = {};
  const bucketOf = (name) => (tally[name] || (tally[name] = { tried: 0, walk: 0, slot: 0, placed: 0, near: 0, zs: [] }));
  const tally1 = (name, k) => { bucketOf(name)[k]++; };
  // NEAR is the stretch the on-foot camera actually resolves: anything outside
  // it can be perfect and the sidewalk will still read as an empty band.
  const NEAR = [-46, 2];
  const recordZ = (name, z) => {
    const b = bucketOf(name);
    if (z >= NEAR[0] && z <= NEAR[1]) { b.near++; b.zs.push(+z.toFixed(1)); }
  };

  const slots = new Slots();
  const SIDES = [-1, 1];
  const { zNear, zFar } = L;
  // Every lateral offset below is derived from the resolved cross-section, so a
  // 2.5 m SF sidewalk and a 4.5 m one both pack correctly — see standX().
  const outer = Math.min(L.walkOuter, L.facadeX);                          // wall / walk edge
  const curbX = (side) => side * L.roadHalf;
  const faceX = (side) => side * L.facadeX;

  const crossings = L.crossings
    .filter((c) => c.z < zNear + 6 && c.z > zFar - 20)
    .sort((a, b) => b.z - a.z);
  const nearCross = (z, pad = 3.5) => crossings.some((c) => Math.abs(z - c.z) < c.half + pad);

  // Walkable spans with only the carriageway punched out — see walkRuns().
  const runs = walkRuns(zNear, zFar, crossings, 0.45);
  // Ground furniture is gated on the terrain's own sidewalk test wherever one
  // exists: it is roadway-wins, so it already excludes the intersection AND it
  // keeps the corner returns, which a blanket z-pad throws away. `nearCross`
  // survives only as the no-terrain fallback.
  const walkOK = (x, z) => (insideWalk ? onWalk(x, z) : !nearCross(z, 2.2));

  /* ------------------------------------------------ the furnishing zone -- */
  /**
   * Where solid furniture is allowed to stand, and why every offset below now
   * goes through one function.
   *
   * This street's usable pavement is 1.5 m: kerb face at 7.4, building line at
   * 8.9. A 0.68 m body has to get down it. Before this, poles stood at 8.64 —
   * 0.26 m off the wall, mid-pavement — and meters, bins and news racks were
   * scattered across the full width. That was survivable only because none of
   * it was solid. It is solid now, so the layout has to be the real one: SF
   * puts its furnishing zone AT THE KERB and keeps the through zone against the
   * building line clear, which is exactly what `standX` enforces.
   *
   * `THROUGH` is the lane reserved at the wall. 0.92 m against a 0.68 m body is
   * 0.12 m of slack each side after the 2 cm contact skin — tight, like the
   * real thing, and walkable. `tools/playtest.mjs` audits it: it samples the
   * whole frontage for a body-sized circle and fails if anything is standing
   * in it.
   */
  const THROUGH = 0.92;
  const kerbAbs = L.trueRoadHalf ?? L.roadHalf;
  const zoneOuter = Math.max(kerbAbs + 0.25, Math.abs(outer) - THROUGH);
  /** Stand a prop of half-width `rad` in the furnishing zone, hugging the kerb. */
  const standX = (side, rad) => side * Math.min(kerbAbs + 0.30 + rad * 0.4, zoneOuter - rad);

  /**
   * Collision footprints for the furniture. One entry per prop that a body
   * cannot walk through: `{x, z, r}` for a post, a trunk, a hydrant, a bin —
   * anything round — and `{x, z, hx, hz}` for the boxy things. `y0`/`y1` is the
   * band the prop occupies, so a kerbside cabinet does not stop a car roof and
   * nothing here is solid to something flying over it.
   *
   * Awnings, blade signs, banners, catenary and every wire are NOT here: they
   * are all overhead. Litter, gutter debris, bagged refuse and tree grates are
   * not here either — you walk over those.
   */
  const solids = [];
  const solidCyl = (x, z, y0, r, h) => { solids.push({ x, z, r, y0, y1: y0 + h }); };
  const solidBox = (x, z, y0, hx, hz, h) => { solids.push({ x, z, hx, hz, y0, y1: y0 + h }); };

  // ---- utility poles FIRST: the wire net depends on an unbroken run, so poles
  //      get priority over every other sidewalk claim. Matched z on both sides
  //      gives the Muni span wires something to cross between.
  const poleSpacing = 37;
  const poleRuns = { '-1': [], 1: [] };
  for (let z0 = zNear - 8; z0 > zFar; z0 -= poleSpacing) {
    // The 37 m stride lands on a cross-street mouth roughly every third pole,
    // and this loop used to plant one there anyway — a utility pole standing
    // in the middle of the east-west carriageway, 38 cm off the hero kerb.
    // Nothing caught it for five rounds because every audit only ever swept
    // the hero street, where the pole is correctly on the pavement.
    //
    // Nudged, not skipped: the Muni span wires need an unbroken run of poles,
    // so the pole walks up to 9 m along the kerb to find pavement and only
    // gives up if the whole window is carriageway.
    let z = z0;
    if (!walkOK(standX(1, POLE_R), z) || !walkOK(standX(-1, POLE_R), z)) {
      let found = null;
      for (let d = 1; d <= 9 && found === null; d += 1) {
        for (const s of [1, -1]) {
          const cand = z0 + s * d;
          if (walkOK(standX(1, POLE_R), cand) && walkOK(standX(-1, POLE_R), cand)) { found = cand; break; }
        }
      }
      if (found === null) continue;
      z = found;
    }
    for (const side of SIDES) {
      const x = standX(side, POLE_R);
      const y0 = gy(x, z);
      const p = P.utilityPole(x, z, y0, side, {
        transformer: rng() < 0.4,
        arms: rng() < 0.8 ? 2 : 1,
      });
      slots.take(side, z, 1.5);
      solidCyl(x, z, y0, POLE_R, 13);
      poleRuns[String(side)].push(p);
    }
  }

  // ---- streetlights --------------------------------------------------------
  const lampSpacing = 27;
  // Reach is set by the real roadway so the luminaire hangs over the traffic
  // lanes the way a cobra head does, not politely over the kerb.
  const lampReach = Math.max(2.8, Math.min(7.0, L.trueRoadHalf * 0.62));
  for (const side of SIDES) {
    const phase = side < 0 ? 0 : lampSpacing * 0.5;
    for (let z = zNear - 5 - phase; z > zFar; z -= lampSpacing) {
      const x = standX(side, LAMP_R);
      if (!walkOK(x, z)) continue;
      if (!slots.claim(side, z, 1.2)) continue;
      const y0 = gy(x, z);
      P.streetlight(x, z, y0, side, { reach: lampReach + rng() * 0.5 });
      solidCyl(x, z, y0, LAMP_R, 9.5);
      if (rng() < 0.45) P.banner(x, z, y0, side);
    }
  }

  // crossarm wire spans along each side
  for (const side of SIDES) {
    const run = poleRuns[String(side)];
    for (let i = 0; i + 1 < run.length; i++) {
      const a = run[i], b = run[i + 1];
      const span = Math.abs(a.z - b.z);
      const n = Math.min(a.anchors.length, b.anchors.length);
      for (let k = 0; k < n; k++) {
        const sag = 0.32 + (span / 40) * (0.45 + (k % 3) * 0.14);
        P.wire(a.anchors[k], b.anchors[k], sag, k >= n - 2 ? 0.032 : 0.024);
      }
    }
  }

  // service drops from the pole to the frontage — the untidy layer that makes
  // an overhead-wired street read as lived-in rather than diagrammatic
  for (const side of SIDES) {
    for (const p of poleRuns[String(side)]) {
      const n = 1 + ((rng() * 2) | 0);
      for (let k = 0; k < n; k++) {
        const a = p.anchors[Math.min(p.anchors.length - 1, p.anchors.length - 1 - k)];
        const dz = (rng() - 0.5) * 14;
        const fx = side * (L.facadeX - 0.15);
        P.wire(a, [fx, p.y0 + 4.6 + rng() * 2.2, p.z + dz], 0.55, 0.019);
      }
    }
  }

  // ---- Muni overhead: span wires across the street + trolley contact wires --
  const runL = poleRuns['-1'], runR = poleRuns['1'];
  const trolleyY = 5.85;
  const trolleyX = [-3.35, -2.75, 2.75, 3.35];
  const spanZs = [];
  for (let i = 0; i < Math.min(runL.length, runR.length); i++) {
    const a = runL[i], b = runR[i];
    if (Math.abs(a.z - b.z) > 2) continue;
    const z = (a.z + b.z) * 0.5;
    // Span wires sit ~7m up: well above the 5.85m contact wire, well below the
    // pole tops where the power crossarms live.
    const yBase = Math.max(trolleyY + 1.0, Math.min(a.top, b.top) - 4.3);
    const ya = yBase, yb = yBase;
    const sag = 0.5;
    P.wire([a.x, ya, a.z], [b.x, yb, b.z], sag, 0.030);
    spanZs.push({ z, xa: a.x, xb: b.x, ya, yb, sag });
    for (const tx of trolleyX) {
      const tt = (tx - a.x) / (b.x - a.x);
      const ys = ya + (yb - ya) * tt - sag * 4 * tt * (1 - tt);
      if (ys > trolleyY + 0.15) P.wire([tx, ys, z], [tx, trolleyY, z], 0, 0.016);
    }
  }
  spanZs.sort((p, q) => q.z - p.z);
  for (let i = 0; i + 1 < spanZs.length; i++) {
    const z0 = spanZs[i].z, z1 = spanZs[i + 1].z;
    for (const tx of trolleyX) P.wire([tx, trolleyY, z0], [tx, trolleyY, z1], 0.10, 0.020);
  }

  // ---- intersection corners ------------------------------------------------
  // Signals sit right on the corner return, one on each side of every crossing.
  // The corner return is ALSO the SF sidewalk's densest square metre — news
  // racks, a bin, a hydrant, a regulation post, a mailbox, all inside three
  // metres of kerb — and on this camera it is the only sidewalk near enough to
  // resolve. So the ground pack is deliberately packed ACROSS x rather than
  // strung along z, and it is placed independent of the signal: the signal is
  // suppressed when it is too close to the camera (its mast arm would leave the
  // frame), but the things standing on the pavement must never be.
  const cornerPacks = [];
  for (let ci = 0; ci < Math.min(3, crossings.length); ci++) {
    const c = crossings[ci];
    for (const side of SIDES) {
      for (const end of [1, -1]) {                       // both corners of the crossing
        const z = c.z + end * (c.half + 1.1);
        if (z <= zNear && z >= zFar) {
          // A signal closer than this puts its mast arm above the frame and
          // leaves the head reading as a black rectangle floating in the sky.
          if (Math.abs(z - camZ) >= 10) {
            const x = standX(side, SIGNAL_R);
            const y0 = gy(x, z);
            P.trafficSignal(x, z, y0, side, end, {
              active: ci === 0 ? (end > 0 ? 0 : 2) : 2,
              reach: Math.max(4.2, Math.min(9.5, L.trueRoadHalf * 0.86)),
            });
            slots.take(side, z, 2.2);
            solidCyl(x, z, y0, SIGNAL_R, 6.5);
          }
        }
        cornerPacks.push({ c, ci, side, end });
      }
    }
  }

  // The pack itself. Offsets are (along-kerb, across-walk) from the corner
  // return, so the whole cluster follows the crossing wherever terrain put it.
  // `d` runs AWAY from the crossing along the kerb and is deliberately short:
  // on the corner nearest the camera only the first ~2 m stays inside the
  // frustum, so the pack has to hug the return rather than trail off toward
  // the lens. `lane` is the fraction of the walk depth, kerb -> wall.
  // `lane` no longer spans the walk — it spans the furnishing zone, which is
  // all the room a 1.5 m pavement has once the through zone is reserved. The
  // ordering across the kerb survives; the spread is 0.2 m instead of 0.8.
  const packLayout = [
    { d: 0.15, lane: 0.22, kind: 'sign', rad: REGSIGN_R },
    { d: 0.90, lane: 0.62, kind: 'news', rad: NEWSBOX_HZ },
    { d: 1.70, lane: 0.24, kind: 'bin', rad: BIN_R },
    { d: 2.35, lane: 0.88, kind: 'box', rad: 0.5 },
    { d: 2.95, lane: 0.20, kind: 'hydrant', rad: HYDRANT_R },
  ];
  for (const { c, ci, side, end } of cornerPacks) {
    const z0 = c.z + end * (c.half + 0.32);
    let packed = 0;
    for (const item of packLayout) {
      tally1('cornerPack', 'tried');
      const z = z0 + end * item.d;
      if (z > zNear || z < zFar) continue;
      const x = standX(side, item.rad) - side * (1 - item.lane) * 0.20;
      if (!walkOK(x, z)) continue;
      tally1('cornerPack', 'walk');
      // No Slots gate across the pack — it is intentionally shoulder-to-shoulder
      // — but it does reserve its footprint against everything placed later.
      tally1('cornerPack', 'slot');
      const y0 = gy(x, z);
      const ry = side < 0 ? Math.PI / 2 : -Math.PI / 2;
      if (item.kind === 'sign') {
        P.regulationSign(x, z, y0, ry, (ci + (end > 0 ? 1 : 2)) % 3);
        solidCyl(x, z, y0, REGSIGN_R, 2.5);
      } else if (item.kind === 'news') {
        const n = 3 + ((rng() * 2) | 0);
        P.newsboxRow(x, z, y0, ry, n);
        solidBox(x, z, y0, NEWSBOX_HZ, (n - 1) * 0.25 + 0.22, 1.5);
      } else if (item.kind === 'bin') {
        P.trashCan(x, z, y0);
        solidCyl(x, z, y0, BIN_R, 1.15);
      } else if (item.kind === 'box') {
        // bagged refuse: soft, ankle-to-knee, and you step over it
        P.trashBags(x, z, y0, 2 + ((rng() * 2) | 0));
      } else {
        P.hydrant(x, z, y0);
        solidCyl(x, z, y0, HYDRANT_R, 1.0);
      }
      tally1('cornerPack', 'placed');
      packed++;
      recordZ('cornerPack', z);
    }
    if (packed) slots.take(side, z0 + end * 1.9, 2.4);
  }

  // ---- street trees --------------------------------------------------------
  const speciesRun = ['plane', 'plane', 'ficus', 'plane', 'ficus', 'cypress'];
  const treeSpacing = 9.6;
  const treeScale = Math.max(0.88, Math.min(1.2, (L.trueRoadHalf ?? L.roadHalf) / 8.0));
  let treeIdx = 0;
  for (const side of SIDES) {
    let runSpecies = speciesRun[(rng() * speciesRun.length) | 0];
    let runLeft = 3 + ((rng() * 4) | 0);
    for (let z = zNear - (side < 0 ? 3 : 8); z > zFar; z -= treeSpacing) {
      if (runLeft-- <= 0) {
        runSpecies = speciesRun[(rng() * speciesRun.length) | 0];
        runLeft = 3 + ((rng() * 4) | 0);
      }
      tally1('tree', 'tried');
      // Sized for the biggest trunk the species table can grow (TRUNK_R * the
      // largest scale), and jittered only INWARD, so no tree can lean its flare
      // into the through zone.
      const x = standX(side, TRUNK_R * 1.2) - side * rng() * 0.2;
      if (!walkOK(x, z)) continue;
      tally1('tree', 'walk');
      // 1.4 m, not 1.9: a tree well and the meter next to it share a kerb on
      // every commercial block in the city, and a 1.9 m exclusion silently ate
      // a third of the meter rhythm.
      if (!slots.claim(side, z, 1.4)) continue;
      tally1('tree', 'slot');
      tally1('tree', 'placed');
      recordZ('tree', z);
      const y0 = gy(x, z);
      P.treeWell(x, z, y0, rng() < 0.4);
      const sc = treeScale * (0.9 + rng() * 0.28);
      tree(B, rng, {
        species: runSpecies, x, z, y0,
        scale: sc,
        lean: 0.8,
      });
      // The trunk, not the canopy: the canopy starts at 2.4 m and a body walks
      // under it. The grate it stands in is flush and you walk over that.
      solidCyl(x, z, y0, TRUNK_R * sc, 2.2);
      treeIdx++;
    }
  }

  // ---- storefront signage on the building line ----------------------------
  for (const side of SIDES) {
    const fx = faceX(side);
    let z = zNear - rng() * 5;
    while (z > zFar + 10) {
      const bay = 6.5 + rng() * 4.5;
      if (!nearCross(z, 2)) {
        const y0 = gy(fx, z);
        // The buildings piece already fits some storefronts with awnings and
        // fascia bands, so this layer stays deliberately sparse and leans on
        // the things it does NOT do: projecting blades and tall hotel signs.
        const roll = rng();
        if (roll < 0.28) P.awning(fx, z, y0, side, { w: Math.min(bay - 1.2, 3.4 + rng() * 2.0) });
        else if (roll < 0.52) P.wallSign(fx, z, y0, side, { w: Math.min(bay - 0.8, 4.6 + rng() * 2.2) });
        if (rng() < 0.62) P.bladeSign(fx, z + bay * 0.32, y0, side);
        if (rng() < 0.18) P.verticalSign(fx, z - bay * 0.3, y0, side);
      }
      z -= bay;
    }
  }

  // ---- curbside furniture --------------------------------------------------
  // Every loop below walks the sidewalk RUNS, anchored at the end nearest the
  // camera, and is gated on the terrain sidewalk test rather than on a z-pad
  // around the crossing. Before that change the meter stride and the crossing
  // pad conspired to put the first in-frame meter 33 m out and the near field
  // was a bare concrete band; this is the fix for that.
  const runFurniture = (name, stride, phase, radius, place, xOf) => {
    for (const side of SIDES) {
      for (const [lo, hi] of runs) {
        for (const z of anchoredZs(lo, hi, stride, phase, camZ)) {
          tally1(name, 'tried');
          const x = xOf(side, z);
          if (!walkOK(x, z)) continue;
          tally1(name, 'walk');
          if (!slots.claim(side, z, radius)) continue;
          tally1(name, 'slot');
          place(x, z, gy(x, z), side);
          tally1(name, 'placed');
          recordZ(name, z);
        }
      }
    }
  };

  const ry90 = (side) => (side < 0 ? Math.PI / 2 : -Math.PI / 2);

  // Coarse, bulky items claim first — a bin or a news rack that loses its slot
  // to a parking meter is a bad trade, and the meters are dense enough to
  // absorb the gaps.
  runFurniture('newsboxRow', 44, 20.0, 1.5,
    (x, z, y, side) => {
      const n = 3 + ((rng() * 2) | 0);
      P.newsboxRow(x, z, y, ry90(side), n);
      solidBox(x, z, y, NEWSBOX_HZ, (n - 1) * 0.25 + 0.22, 1.5);
    },
    (side) => standX(side, NEWSBOX_HZ));

  runFurniture('utilityBox', 38, 26.0, 1.4,
    (x, z, y, side) => {
      if (rng() < 0.5) { P.utilityBox(x, z, y, ry90(side)); solidBox(x, z, y, UBOX_HX, UBOX_HZ, 1.6); }
      else { P.mailbox(x, z, y, ry90(side)); solidBox(x, z, y, MAIL_HX, MAIL_HZ, 1.45); }
    },
    (side) => standX(side, UBOX_HX));

  runFurniture('hydrant', 31, 13.0, 0.95,
    (x, z, y) => { P.hydrant(x, z, y); solidCyl(x, z, y, HYDRANT_R, 1.0); },
    (side) => standX(side, HYDRANT_R));

  runFurniture('trashCan', 24, 8.5, 1.1,
    (x, z, y) => { P.trashCan(x, z, y); solidCyl(x, z, y, BIN_R, 1.15); },
    (side) => standX(side, BIN_R));

  // Regulation posts — tow-away, street-cleaning, one-way. Tall, thin, and the
  // cheapest possible rhythm marker between the meters.
  runFurniture('regulationSign', 17.5, 4.2, 0.8,
    (x, z, y, side) => {
      P.regulationSign(x, z, y, ry90(side), Math.abs(z | 0) % 3);
      solidCyl(x, z, y, REGSIGN_R, 2.5);
    },
    (side) => standX(side, REGSIGN_R));

  // Parking meters last and densest: the metronome of an SF commercial block.
  // One per stall, at the kerb lip so the head clears the roofline of whatever
  // is parked at it rather than hiding behind the car.
  runFurniture('parkingMeter', 5.8, 1.5, 0.55,
    (x, z, y, side) => { P.parkingMeter(x, z, y, ry90(side)); solidCyl(x, z, y, METER_R, 1.75); },
    (side) => standX(side, METER_R) + side * (rng() - 0.5) * 0.06);

  // One Muni shelter, right side, close enough to read. It is 1.5 m deep and
  // the pavement is 1.5 m wide, so it stands ON the kerb with its street face
  // over the gutter — which is where a shelter sits on a narrow block anyway.
  // It used to be centred at 9.3, a good half-metre INSIDE the building line.
  {
    const side = 1, z = -47;
    const x = standX(side, SHELTER_HX);
    if (slots.claim(side, z, 3.2)) {
      const y0 = gy(x, z);
      P.busShelter(x, z, y0, side);
      solidBox(x, z, y0, SHELTER_HX, SHELTER_HZ, 2.6);
    }
  }

  // bike racks + planters
  for (const side of SIDES) {
    for (let z = zNear - (side < 0 ? 46 : 20); z > zFar; z -= 61) {
      const useRack = rng() < 0.5;
      const x = standX(side, useRack ? RACK_HX : PLANTER_R);
      if (nearCross(z, 3) || !slots.claim(side, z, 1.2)) continue;
      const y0 = gy(x, z);
      // Racks run ALONG the kerb, not across it: an 0.84 m hoop broadside to
      // the walk is a gate, and on 1.5 m of pavement it is a closed one.
      if (useRack) { P.bikeRack(x, z, y0, ry90(side)); solidBox(x, z, y0, RACK_HX, RACK_HZ, 0.95); }
      else { P.planter(x, z, y0); solidCyl(x, z, y0, PLANTER_R, 0.75); }
    }
  }

  // dumpsters + bagged refuse. They used to be tucked against the building
  // line, which on this cross-section meant a 1.3 m solid straddling a 1.5 m
  // pavement — a wall you cannot get past with parked cars on the other side.
  // At the kerb they read the same and the walk stays open behind them.
  for (const side of SIDES) {
    for (let k = 0; k < 2; k++) {
      const z = -16 - k * 63 - side * 9 - rng() * 8;
      const x = standX(side, DUMP_HX);
      if (nearCross(z, 4) || !slots.claim(side, z, 2.2)) continue;
      const y0 = gy(x, z);
      P.dumpster(x, z, y0, side < 0 ? Math.PI / 2 : -Math.PI / 2);
      solidBox(x, z, y0, DUMP_HX, DUMP_HZ, 1.5);
      P.trashBags(x + side * 0.6, z + 2.4, gy(x, z + 2.4), 3 + ((rng() * 3) | 0));
      P.litter(x, z + 3.4, y0, 2.4, 3.0, 14);
    }
  }

  /* ===================================================== THE REST OF THE CITY
   *
   * Everything above this line furnishes ONE street: a band along x = 0 from
   * z = +26 to z = -250. That is why the props layer occupied 5 of the road
   * network's grid cells — turn the camera ninety degrees and the pavement
   * was bare concrete with nothing standing on it for four hundred metres.
   *
   * This pass furnishes every other street in the district: lights, poles,
   * trees, hydrants, meters, bins and signs on both kerbs of all ten streets.
   * It is deliberately thinner than the hero street (46 m between lamps rather
   * than 33, 15 m between trees rather than 9.6) — the brief is that density
   * must not COLLAPSE one street over, not that every street is Chinatown.
   */
  const districtRect = terrain && (terrain.district
    || (terrain.roadNetwork && terrain.roadNetwork.district));
  const allStreets = (terrain && Array.isArray(terrain.streets)) ? terrain.streets : null;
  let districtCount = 0;

  if (districtRect && allStreets && allStreets.length) {
    /* --- a quarter turn, so the same factories serve east-west streets ------
     * `Props` was written for a north-south street: streetlight() and
     * utilityPole() reach their mast arms along X and take a `side`, not a
     * yaw. Rather than fork nine factories, the batcher is proxied and a
     * second Props emits through a -90 degree rotation about world Y. A source
     * point (x, z) lands at world (-z, x), so a prop wanted at world (X, Z) is
     * asked for at (Z, -X) — and the arms, glow quads and contact shadows all
     * come out pointing the right way for free.
     *
     * lampHeads is the one thing the proxy cannot fix: streetlight() records
     * it in SOURCE coordinates before any matrix exists, so it is mapped by
     * hand below. Miss that and every east-west light pool at dusk is painted
     * ninety degrees away from the lamp casting it. */
    const ewRot = new T.Matrix4().makeRotationY(-Math.PI / 2);
    const ewBatch = {
      buckets: B.buckets,
      add(geom, bucket, matrix, o) {
        B.add(geom, bucket, matrix ? ewRot.clone().multiply(matrix) : ewRot, o);
      },
    };
    const PE = new Props(ewBatch, rng, state.art, { lightLevel });
    /** world (X, Z) -> the source point that lands there after the rotation */
    const src = (X, Z) => [Z, -X];

    // The hero-street band this module already furnished, in full.
    const heroDone = (x, z) => Math.abs(x) < 15.5 && z < zNear + 5 && z > zFar - 5;
    /** Nothing may be planted inside anything already standing. */
    const clearOf = (x, z, rad) => {
      for (const q of solids) {
        const qr = (q.r ?? Math.hypot(q.hx, q.hz)) + rad + 0.35;
        const dx = q.x - x, dz = q.z - z;
        if (dx * dx + dz * dz < qr * qr) return false;
      }
      return true;
    };
    const canStand = (x, z, rad) => {
      if (x < districtRect.minX + 0.4 || x > districtRect.maxX - 0.4) return false;
      if (z < districtRect.minZ + 0.4 || z > districtRect.maxZ - 0.4) return false;
      if (heroDone(x, z)) return false;
      if (insideWalk && !insideWalk(x, z)) return false;    // roadway / intersection
      return clearOf(x, z, rad);
    };

    const SPECIES = ['plane', 'plane', 'ficus', 'cypress', 'plane', 'ficus'];
    for (const s of allStreets) {
      const isNS = s.axis === 'z' || s.axis === 'ns';
      const line = s.line;
      const hrS = s.halfRoad;
      const a0 = s.from + 6, a1 = s.to - 6;
      if (!(a1 > a0)) continue;
      // Where furniture stands: just outside the kerb face, the same
      // kerb-hugging furnishing zone `standX` enforces on the hero street.
      const off = hrS + 0.95;
      const at = (sd, a) => (isNS ? [line + sd * off, a] : [a, line + sd * off]);

      for (const sd of [-1, 1]) {
        // streetlights, the two kerbs interleaved half a span apart
        for (let a = a0 + (sd > 0 ? 6 : 29); a < a1; a += 46) {
          const [X, Z] = at(sd, a);
          if (!canStand(X, Z, LAMP_R)) continue;
          const y0 = gy(X, Z);
          if (isNS) P.streetlight(X, Z, y0, sd);
          else { const [sx, sz] = src(X, Z); PE.streetlight(sx, sz, y0, sd); }
          solidCyl(X, Z, y0, LAMP_R, 9.5);
          districtCount++;
        }
        // wooden utility poles — SF hangs its wires on these, not on the lamps
        for (let a = a0 + (sd > 0 ? 20 : 52); a < a1; a += 74) {
          const [X, Z] = at(sd, a);
          if (!canStand(X, Z, POLE_R)) continue;
          const y0 = gy(X, Z);
          if (isNS) P.utilityPole(X, Z, y0, sd);
          else { const [sx, sz] = src(X, Z); PE.utilityPole(sx, sz, y0, sd); }
          solidCyl(X, Z, y0, POLE_R, 13);
          districtCount++;
        }
        // street trees
        let sp = SPECIES[(rng() * SPECIES.length) | 0], left = 3 + ((rng() * 4) | 0);
        for (let a = a0 + (sd > 0 ? 11 : 4); a < a1; a += 15 + rng() * 4) {
          if (left-- <= 0) { sp = SPECIES[(rng() * SPECIES.length) | 0]; left = 3 + ((rng() * 4) | 0); }
          const [X, Z] = at(sd, a);
          if (!canStand(X, Z, TRUNK_R * 1.2)) continue;
          const y0 = gy(X, Z);
          const sc = 0.9 + rng() * 0.3;
          P.treeWell(X, Z, y0, rng() < 0.4);
          tree(B, rng, { species: sp, x: X, z: Z, y0, scale: sc, lean: 0.8 });
          solidCyl(X, Z, y0, TRUNK_R * sc, 2.2);
          districtCount++;
        }
        // the small stuff — one item every ~19 m, drawn from the same kit
        for (let a = a0 + 8 + rng() * 9; a < a1; a += 15 + rng() * 9) {
          const [X, Z] = at(sd, a);
          const y0 = gy(X, Z);
          const ry = isNS ? (sd < 0 ? Math.PI / 2 : -Math.PI / 2) : (sd < 0 ? Math.PI : 0);
          const roll = rng();
          if (roll < 0.26) {
            if (!canStand(X, Z, HYDRANT_R)) continue;
            P.hydrant(X, Z, y0); solidCyl(X, Z, y0, HYDRANT_R, 1.0);
          } else if (roll < 0.50) {
            if (!canStand(X, Z, METER_R)) continue;
            P.parkingMeter(X, Z, y0, ry); solidCyl(X, Z, y0, METER_R, 1.75);
          } else if (roll < 0.68) {
            if (!canStand(X, Z, BIN_R)) continue;
            P.trashCan(X, Z, y0); solidCyl(X, Z, y0, BIN_R, 1.15);
          } else if (roll < 0.86) {
            if (!canStand(X, Z, REGSIGN_R)) continue;
            P.regulationSign(X, Z, y0, ry, rng() < 0.5 ? 'noPark' : 'oneWay');
            solidCyl(X, Z, y0, REGSIGN_R, 2.5);
          } else {
            if (!canStand(X, Z, UBOX_HZ)) continue;
            P.utilityBox(X, Z, y0, ry); solidBox(X, Z, y0, UBOX_HX, UBOX_HZ, 1.6);
          }
          districtCount++;
        }
      }
    }

    // lamp heads from the rotated batch, mapped back into world space
    for (const l of PE.lampHeads) {
      P.lampHeads.push({ x: -l.z, y: l.y, z: l.x, y0: l.y0, dir: 0 });
    }
  }

  /* ========================================================= THE EDGE CAP ==
   *
   * Three of the district's four sides are capped here; the fourth (east) is
   * an unbroken row of buildings and needs nothing. Everything below is a
   * `solidBox`, so it goes to collision through the same seam as a hydrant —
   * which matters, because `registry.collision.addStaticBox` is thrown away
   * whenever buildings or props republish, and a cap that stops nothing is an
   * invisible wall with extra steps.
   *
   *   NORTH  the bay. The ground falls off a bluff past the last cross street
   *          and is under water 30 m out, so the cap is a seawall parapet with
   *          a pipe rail, and end-of-road barrier boards where the three
   *          north-south streets arrive at it head-on.
   *   WEST   the hill. A concrete retaining wall with a rail on top, the rim
   *          rising behind it carrying houses, and a barricade at each of the
   *          seven east-west streets that dead-ends into it.
   *   SOUTH  a construction site. Plywood hoarding the length of the frontage,
   *          and ROAD CLOSED barricades where the three north-south streets
   *          run into it.
   */
  if (districtRect) {
    const D = districtRect;
    const BOXG = new T.BoxGeometry(1, 1, 1);
    const bx = (x, y, z, hx, hy, hz, bucket, o) => {
      const m = new T.Matrix4().makeScale(hx * 2, hy * 2, hz * 2);
      m.setPosition(x, y, z);
      B.add(BOXG, bucket, m, o);
    };
    /** A run of wall along an axis, following the ground under it. */
    const wallRun = (axis, line, a0, a1, h, thick, bucket, o) => {
      const step = 6;
      for (let a = a0; a < a1 - 0.01; a += step) {
        const b = Math.min(a + step, a1);
        const mid = (a + b) / 2;
        const X = axis === 'x' ? mid : line;
        const Z = axis === 'x' ? line : mid;
        const g = gy(X, Z);
        const hx = axis === 'x' ? (b - a) / 2 : thick / 2;
        const hz = axis === 'x' ? thick / 2 : (b - a) / 2;
        // sunk 1.2 m so a dip in the ground cannot open a gap under it
        bx(X, g + h / 2 - 0.6, Z, hx, (h + 1.2) / 2, hz, bucket, o);
        solids.push({ x: X, z: Z, hx: hx + 0.04, hz: hz + 0.04, y0: g - 1.2, y1: g + h });
      }
    };
    /** Two-bar pipe rail along the top of a wall, on 3 m stanchions. */
    const railRun = (axis, line, a0, a1, y) => {
      for (const dy of [1.02, 0.62]) {
        for (let a = a0; a < a1 - 0.01; a += 24) {
          const b = Math.min(a + 24, a1);
          const A = axis === 'x' ? [a, y(a) + dy, line] : [line, y(a) + dy, a];
          const Bp = axis === 'x' ? [b, y(b) + dy, line] : [line, y(b) + dy, b];
          P.wire(A, Bp, 0, 0.035, 0x6f7a72);
        }
      }
      for (let a = a0; a <= a1 + 0.01; a += 3.0) {
        const X = axis === 'x' ? a : line;
        const Z = axis === 'x' ? line : a;
        bx(X, y(a) + 0.55, Z, 0.035, 0.55, 0.035, 'paint', { color: 0x6f7a72, grime: 0.4, grimeH: 0.6 });
      }
    };
    /** A Type-III barricade: two reflective boards on legs, across a road end. */
    const barricade = (X, Z, along, half) => {
      const g = gy(X, Z);
      const hx = along === 'x' ? half : 0.11;
      const hz = along === 'x' ? 0.11 : half;
      // Two rails of alternating white and orange, drawn as segments rather
      // than one board with the sign atlas on it: the atlas is shop lettering,
      // and mapping it across a barricade paints a rainbow smear where the
      // reflective stripes should be.
      const seg = 0.55;
      const n = Math.max(2, Math.round((half * 2) / seg));
      for (const [y, h] of [[0.72, 0.145], [1.18, 0.145]]) {
        for (let k = 0; k < n; k++) {
          const c = (-half + (k + 0.5) * (half * 2 / n));
          const shx = along === 'x' ? (half / n) * 0.94 : 0.115;
          const shz = along === 'x' ? 0.115 : (half / n) * 0.94;
          bx(X + (along === 'x' ? c : 0), g + y, Z + (along === 'x' ? 0 : c),
            shx, h, shz, 'paint',
            { color: k % 2 ? 0xd8592c : 0xe8e4da, grime: 0.34, grimeH: 0.5, noise: 0.03 });
        }
      }
      for (const e of [-1, 1]) {
        const lx = X + (along === 'x' ? e * (half - 0.25) : 0);
        const lz = Z + (along === 'x' ? 0 : e * (half - 0.25));
        bx(lx, g + 0.66, lz, 0.06, 0.66, 0.06, 'paint', { color: 0xd8592c, grime: 0.45, grimeH: 0.7 });
      }
      // amber lamp on top
      P.glowQuad(X, g + 1.45, Z, 0.9, 0xffa022, 0.5);
      solids.push({ x: X, z: Z, hx: hx + 0.1, hz: hz + 0.1, y0: g - 0.4, y1: g + 1.4 });
    };

    const streets = allStreets || [];
    const nsLines = streets.filter((s) => s.axis === 'z' || s.axis === 'ns');
    const ewLines = streets.filter((s) => s.axis === 'x' || s.axis === 'ew');

    // ---- NORTH: the seawall -------------------------------------------------
    const zSea = D.minZ + 0.35;
    wallRun('x', zSea, D.minX, D.maxX, 1.05, 0.62, 'concrete',
      { color: 0xb9b4a8, grime: 0.55, grimeH: 1.1, uvRepeat: [2, 0.4] });
    railRun('x', zSea, D.minX, D.maxX, (a) => gy(a, zSea) + 1.05);
    // +1.9, not -1.9: the barricade stands on the DISTRICT side of the wall,
    // where a driver meets it. Behind the wall is the bluff and then the bay.
    for (const s of nsLines) {
      barricade(s.line, zSea + 1.9, 'x', s.halfRoad - 0.4);
    }

    // ---- WEST: the retaining wall into the hill -----------------------------
    const xCut = D.minX + 0.4;
    wallRun('z', xCut, D.minZ, D.maxZ, 4.2, 0.7, 'concrete',
      { color: 0xa8a49a, grime: 0.7, grimeH: 2.4, uvRepeat: [0.6, 1.6] });
    railRun('z', xCut, D.minZ, D.maxZ, (a) => gy(xCut, a) + 4.2);
    for (const s of ewLines) {
      barricade(xCut + 1.9, s.line, 'z', s.halfRoad - 0.4);
    }

    // ---- EAST: a party wall behind the building cap -------------------------
    // 30-buildings caps this side with an unbroken row of frontage, which is
    // the cap you can see. This is the one you cannot: 55 cm behind the facade
    // line, so it shows only in the party gaps between buildings, where it
    // reads as the flank of the next building along. Its job is to make
    // containment a property of the geometry rather than of the RNG — a run
    // that happens to reject a building at a street mouth would otherwise leave
    // a 10 m hole in the side of the world.
    wallRun('z', D.maxX + 0.55, D.minZ, D.maxZ, 9.0, 0.5, 'concrete',
      { color: 0x9d998f, grime: 0.6, grimeH: 2.6, uvRepeat: [0.6, 2.2] });

    // ---- SOUTH: the hoarding ------------------------------------------------
    const zHoard = D.maxZ - 0.4;
    wallRun('x', zHoard, D.minX, D.maxX, 2.6, 0.24, 'wood',
      { color: 0xcfc3a8, grime: 0.5, grimeH: 1.4, uvRepeat: [3, 0.9] });
    // scaffold posts every 3 m, the way a real site hoarding is braced
    for (let x = D.minX; x <= D.maxX; x += 3.0) {
      const g = gy(x, zHoard + 0.3);
      bx(x, g + 1.35, zHoard + 0.28, 0.06, 1.35, 0.06, 'wood',
        { color: 0x9a8a6c, grime: 0.6, grimeH: 1.0 });
    }
    for (const s of nsLines) {
      barricade(s.line, zHoard - 1.9, 'x', s.halfRoad - 0.4);
    }
    console.log(`[40-street-props] district pass: ${districtCount} props on `
      + `${(allStreets || []).length} streets; edge cap N=seawall W=retaining wall S=hoarding `
      + `(east is building frontage)`);
  }

  // ---- litter + gutter debris ---------------------------------------------
  const hr = state.layout.trueRoadHalf || state.layout.roadHalf || 1;
  const gyRoad = (x, z) => gy(x, z) - crown * Math.pow(Math.min(1, Math.abs(x) / hr), 2);

  // Sparse scrap on the carriageway itself. Refs 01 and 02 both put a handful
  // of wind-blown pieces on the asphalt in the near field, and on this camera
  // that is the only ground-level detail that lands in the lower-centre frame.
  for (let z = zNear; z > zFar; z -= 6.5) {
    const near = z > -46;
    if (!near && rng() < 0.7) continue;
    for (let i = 0; i < (near ? 2 : 1); i++) {
      const px = (rng() - 0.5) * 2 * Math.min(4.0, hr * 0.42);
      const pz = z + (rng() - 0.5) * 7;
      P.litter(px, pz, gyRoad(px, pz), 0.02, 0.02, 1);
    }
  }

  for (const side of SIDES) {
    P.gutterDebris(curbX(side) - side * 0.35, zNear, zFar, gyRoad, 220);
    for (let z = zNear; z > zFar; z -= 13) {
      const x = side * (L.roadHalf + L.sidewalkW * 0.5);
      P.litter(x, z, gy(x, z), L.sidewalkW * 0.8, 9, 4);
    }
  }

  if (insideWalk && tested > 12 && rejected / tested > 0.9) {
    console.warn(`[40-street-props] sidewalk mask rejected ${rejected}/${tested} placements — ` +
      'our cross-section must disagree with terrain\'s. Rebuilding without the mask.');
    disposeRoot();
    return buildAll(ctx, terrain, true);
  }

  // ---- light pools + a handful of real lights ------------------------------
  state.lamps = P.lampHeads.slice();
  if (lightLevel > 0.4 && P.lampHeads.length) {
    const cam = ctx.camera.position;
    const sorted = P.lampHeads
      .map((l) => ({ l, d: (l.x - cam.x) ** 2 + (l.z - cam.z) ** 2 }))
      .sort((a, b) => a.d - b.d);
    for (const { l } of sorted) {
      P.lightPool(l.x + l.dir * 1.2, l.y0, l.z, 7.0, 5.0, 0xffc078, 0.30 * lightLevel);
      P.lightPool(l.x + l.dir * 1.0, l.y0, l.z, 3.4, 2.6, 0xffd7a4, 0.34 * lightLevel);
    }
    for (let i = 0; i < Math.min(6, sorted.length); i++) {
      const l = sorted[i].l;
      const pl = new T.PointLight(0xffc487, 42 * lightLevel, 34, 2);
      pl.position.set(l.x, l.y, l.z);
      root.add(pl);
      state.lights.push(pl);
    }
  }

  if (ctx.params.has('spdebug')) {
    console.log('[40-street-props] buckets', JSON.stringify(Object.fromEntries([...B.buckets].map(([k, v]) => [k, v.length]))));
  }
  const meshes = B.build(state.mats, root, FLAGS);

  const ms = (performance.now() - t0).toFixed(0);
  console.log(`[40-street-props] built from ${source}${polyCount ? ` (${polyCount} sidewalk polys)` : ''} — ` +
    `layout roadHalf=${L.roadHalf} trueRoadHalf=${L.trueRoadHalf} walkOuter=${L.walkOuter} sidewalkW=${L.sidewalkW} ` +
    `facadeX=${L.facadeX} clamped=${L.clamped} mask=${insideWalk ? 'on' : 'off'} (${rejected}/${tested} rejected) · ` +
    `kerb=${kerbAbs.toFixed(2)} furnishing zone ends ${zoneOuter.toFixed(2)} ` +
    `(through lane ${THROUGH.toFixed(2)} m) · ` +
    `${meshes.length} merged meshes, ${treeIdx} trees, ${state.lights.length} lamps lit, ` +
    `${solids.length} solid props · ${ms}ms`);
  // placed/attempted per loop, plus how many landed in the stretch the camera
  // actually resolves. A loop reading `0 near` is the failure this piece kept
  // shipping silently: coded, counted, invisible.
  console.log('[40-street-props] placement ' + Object.entries(tally)
    .map(([k, v]) => `${k} ${v.placed}/${v.tried} (near ${v.near})`).join(' · '));
  if (ctx.params.has('spdebug')) {
    console.log('[40-street-props] runs', JSON.stringify(runs.map((r) => r.map((v) => +v.toFixed(1)))));
    console.log('[40-street-props] near z ' + Object.entries(tally)
      .filter(([, v]) => v.zs.length).map(([k, v]) => `${k}:[${v.zs.join(',')}]`).join(' '));
  }

  ctx.registry.set('street-props', {
    root, layout: L, lamps: state.lamps, lightLevel,
    materials: state.mats,
    /* One footprint per solid prop, for whoever owns collision. See solidCyl /
       solidBox above for what is in here and what deliberately is not. */
    solids,
    throughZone: { inner: zoneOuter, outer: Math.abs(outer), width: THROUGH },
  });
  state.built = true;
}

function disposeRoot() {
  if (!state.root) return;
  state.root.traverse((o) => {
    if (o.isMesh && o.geometry) o.geometry.dispose();
  });
  state.root.parent?.remove(state.root);
  state.root = null;
  state.lights.length = 0;
}

/* ------------------------------------------------------------- lifecycle -- */

export function install(ctx) {
  state.ctx = ctx;
  state.built = false;
  ctx.registry.on('terrain', (t) => {
    try {
      buildAll(ctx, t);
    } catch (err) {
      console.error('[40-street-props] terrain build failed, falling back', err);
      if (!state.built) buildAll(ctx, null);
    }
  });
}

export function update(ctx, dt) {
  if (!state.built) {
    // Nothing published `terrain` before the first frame — every module has
    // installed by now, so commit to the default SF cross-section.
    state.built = true;                  // never retry-loop if this throws
    buildAll(ctx, ctx.registry.get('terrain') || null);
    return;
  }
  state.windUniform.value += dt * 0.85;
}
