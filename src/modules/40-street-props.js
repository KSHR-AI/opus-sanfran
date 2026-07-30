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

  const slots = new Slots();
  const SIDES = [-1, 1];
  const { zNear, zFar } = L;
  // Every lateral offset below is derived from the resolved cross-section, so a
  // 2.5 m SF sidewalk and a 4.5 m one both pack correctly.
  const W = L.sidewalkW;
  const outer = Math.min(L.walkOuter, L.facadeX);                          // wall / walk edge
  const curbX = (side) => side * L.roadHalf;
  const furnX = (side) => side * (outer - Math.max(0.9, W * 0.72));        // curb furniture line
  const treeX = (side) => side * (outer - Math.max(1.15, W * 0.5));
  const backX = (side) => side * (outer - Math.min(0.6, W * 0.25));        // back of walk
  const faceX = (side) => side * L.facadeX;

  const crossings = L.crossings
    .filter((c) => c.z < zNear + 6 && c.z > zFar - 20)
    .sort((a, b) => b.z - a.z);
  const nearCross = (z, pad = 3.5) => crossings.some((c) => Math.abs(z - c.z) < c.half + pad);

  // ---- utility poles FIRST: the wire net depends on an unbroken run, so poles
  //      get priority over every other sidewalk claim. Matched z on both sides
  //      gives the Muni span wires something to cross between.
  const poleSpacing = 37;
  const poleRuns = { '-1': [], 1: [] };
  for (let z = zNear - 8; z > zFar; z -= poleSpacing) {
    for (const side of SIDES) {
      const x = backX(side) + side * 0.12;
      const p = P.utilityPole(x, z, gy(x, z), side, {
        transformer: rng() < 0.4,
        arms: rng() < 0.8 ? 2 : 1,
      });
      slots.take(side, z, 1.5);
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
      if (nearCross(z, 2.5)) continue;
      const x = furnX(side);
      if (!onWalk(x, z)) continue;
      if (!slots.claim(side, z, 1.2)) continue;
      const y0 = gy(x, z);
      P.streetlight(x, z, y0, side, { reach: lampReach + rng() * 0.5 });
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
  // The corner is also where SF piles its news racks, its bin and its meter
  // post, so the near corner gets a deliberate cluster: without it the frame
  // the camera actually stands in is the one bare stretch of the whole street.
  for (let ci = 0; ci < Math.min(3, crossings.length); ci++) {
    const c = crossings[ci];
    for (const side of SIDES) {
      for (const end of [1, -1]) {                       // both corners of the crossing
        const z = c.z + end * (c.half + 1.1);
        if (z > zNear || z < zFar) continue;
        // A signal closer than this puts its mast arm above the frame and
        // leaves the head reading as a black rectangle floating in the sky.
        if (Math.abs(z - camZ) < 10) continue;
        const x = furnX(side) + side * 0.3;
        const y0 = gy(x, z);
        P.trafficSignal(x, z, y0, side, end, {
          active: ci === 0 ? (end > 0 ? 0 : 2) : 2,
          reach: Math.max(4.2, Math.min(9.5, L.trueRoadHalf * 0.86)),
        });
        slots.take(side, z, 2.2);

        const cz2 = z + end * 2.9;
        if (cz2 < zNear && cz2 > zFar && slots.claim(side, cz2, 1.4)) {
          if (ci === 0) P.newsboxRow(furnX(side), cz2, gy(furnX(side), cz2), side < 0 ? Math.PI / 2 : -Math.PI / 2, 3 + ((rng() * 2) | 0));
          else P.trashCan(furnX(side), cz2, gy(furnX(side), cz2));
        }
        const cz3 = z + end * 5.4;
        if (cz3 < zNear && cz3 > zFar && slots.claim(side, cz3, 1.2)) {
          if (rng() < 0.55) P.trashCan(furnX(side) + side * 0.2, cz3, gy(furnX(side), cz3));
          else P.hydrant(furnX(side) + side * 0.2, cz3, gy(furnX(side), cz3));
        }
      }
    }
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
      if (nearCross(z, 3)) continue;
      const x = treeX(side) + (rng() - 0.5) * 0.25;
      if (!onWalk(x, z)) continue;
      if (!slots.claim(side, z, 1.9)) continue;
      const y0 = gy(x, z);
      P.treeWell(x, z, y0, rng() < 0.4);
      tree(B, rng, {
        species: runSpecies, x, z, y0,
        scale: treeScale * (0.9 + rng() * 0.28),
        lean: 0.8,
      });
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
  for (const side of SIDES) {
    // parking meters
    for (let z = zNear - 3; z > zFar; z -= 6.4) {
      if (nearCross(z, 2.2)) continue;
      const x = furnX(side) - side * 0.12;
      if (!onWalk(x, z)) continue;
      if (!slots.free(side, z, 0.7)) continue;
      slots.take(side, z, 0.7);
      P.parkingMeter(x, z, gy(x, z), side < 0 ? Math.PI / 2 : -Math.PI / 2);
    }
    // hydrants
    for (let z = zNear - (side < 0 ? 18 : 40); z > zFar; z -= 43) {
      const x = furnX(side) + side * 0.25;
      if (nearCross(z, 2.2) || !onWalk(x, z)) continue;
      if (!slots.claim(side, z, 1.1)) continue;
      P.hydrant(x, z, gy(x, z));
    }
    // regulation signs
    for (let z = zNear - (side < 0 ? 11 : 25); z > zFar; z -= 26) {
      const x = furnX(side) - side * 0.05;
      if (nearCross(z, 2.2) || !onWalk(x, z)) continue;
      if (!slots.claim(side, z, 0.9)) continue;
      P.regulationSign(x, z, gy(x, z), side < 0 ? Math.PI / 2 : -Math.PI / 2, (z | 0) % 3 < 0 ? 0 : Math.abs(z | 0) % 3);
    }
    // trash cans near corners and mid-block
    for (let z = zNear - (side < 0 ? 26 : 8); z > zFar; z -= 39) {
      const x = furnX(side) + side * 0.3;
      if (nearCross(z, 2.2) || !onWalk(x, z)) continue;
      if (!slots.claim(side, z, 1.2)) continue;
      P.trashCan(x, z, gy(x, z));
    }
    // utility cabinets and mailboxes against the back of walk
    for (let z = zNear - (side < 0 ? 34 : 52); z > zFar; z -= 76) {
      const x = backX(side) - side * 0.3;
      if (nearCross(z, 3) || !onWalk(x, z)) continue;
      if (!slots.claim(side, z, 1.4)) continue;
      if (rng() < 0.5) P.utilityBox(x, z, gy(x, z), side < 0 ? Math.PI / 2 : -Math.PI / 2);
      else P.mailbox(x, z, gy(x, z), side < 0 ? Math.PI / 2 : -Math.PI / 2);
    }
  }

  // newspaper-box clusters near the near corners (the SF sidewalk signature)
  for (const side of SIDES) {
    for (const c of crossings.slice(0, 2)) {
      const z = c.z + (side < 0 ? c.half + 5.2 : -(c.half + 5.2));
      if (z > zNear || z < zFar) continue;
      const x = furnX(side) + side * 0.1;
      if (!slots.claim(side, z, 1.5)) continue;
      P.newsboxRow(x, z, gy(x, z), side < 0 ? Math.PI / 2 : -Math.PI / 2, 3 + ((rng() * 2) | 0));
    }
  }

  // one Muni shelter, right side, close enough to read
  {
    const side = 1, z = -47;
    const x = side * (L.roadHalf + 1.9);
    if (slots.claim(side, z, 3.2)) P.busShelter(x, z, gy(x, z), side);
  }

  // bike racks + planters
  for (const side of SIDES) {
    for (let z = zNear - (side < 0 ? 46 : 20); z > zFar; z -= 61) {
      const x = furnX(side) + side * 0.4;
      if (nearCross(z, 3) || !slots.claim(side, z, 1.2)) continue;
      if (rng() < 0.5) P.bikeRack(x, z, gy(x, z), side < 0 ? 0 : 0);
      else P.planter(x, z, gy(x, z));
    }
  }

  // dumpsters + bagged refuse, tucked against the building line
  for (const side of SIDES) {
    for (let k = 0; k < 2; k++) {
      const z = -16 - k * 63 - side * 9 - rng() * 8;
      const x = backX(side) - side * 0.55;
      if (nearCross(z, 4) || !slots.claim(side, z, 2.2)) continue;
      const y0 = gy(x, z);
      P.dumpster(x, z, y0, side < 0 ? Math.PI / 2 : -Math.PI / 2);
      P.trashBags(x + side * -1.0, z + 2.4, gy(x, z + 2.4), 3 + ((rng() * 3) | 0));
      P.litter(x, z + 3.4, y0, 2.4, 3.0, 14);
    }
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
    `layout roadHalf=${L.roadHalf} sidewalkW=${L.sidewalkW} facadeX=${L.facadeX} · ` +
    `${meshes.length} merged meshes, ${treeIdx} trees, ${state.lights.length} lamps lit · ${ms}ms`);

  ctx.registry.set('street-props', {
    root, layout: L, lamps: state.lamps, lightLevel,
    materials: state.mats,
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
