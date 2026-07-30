/**
 * San Francisco street trees. Three species, all of them real SF sidewalk
 * plantings, and pointedly NOT palms:
 *
 *   plane   — London plane (Platanus x acerifolia). The default SF street tree:
 *             upright vase form, mottled cream/olive bark, broad lobed leaves.
 *   ficus   — Indian laurel fig. Dense dark rounded canopy, smooth grey trunk.
 *             Mission / Valencia / Chinatown.
 *   cypress — Monterey cypress. Dark, wind-flagged, flat-topped. The Presidio
 *             silhouette; used sparingly, at corners and in parkland edges.
 *
 * Canopies are alpha-cut cards oriented outward from each foliage lobe, which
 * is how game foliage has always read correctly in hard sun: crisp silhouette,
 * dappled shadow, no sorting.
 */
import * as THREE from 'three';

const UP = new THREE.Vector3(0, 1, 0);
const ZAX = new THREE.Vector3(0, 0, 1);
const _m1 = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();
const _q1 = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _p = new THREE.Vector3();
const _c = new THREE.Vector3();
const _sc = new THREE.Vector3();

const CARD = new THREE.PlaneGeometry(1, 1);

function cardMatrix(px, py, pz, cx, cy, cz, roll, sx, sy) {
  _p.set(px, py, pz);
  _c.set(cx, cy, cz);
  if (_p.distanceToSquared(_c) < 1e-6) _c.y -= 0.5;
  _m1.lookAt(_p, _c, UP);            // +Z ends up pointing outward from the lobe
  _q1.setFromRotationMatrix(_m1);
  _q2.setFromAxisAngle(ZAX, roll);
  _q1.multiply(_q2);
  _sc.set(sx, sy, 1);
  return _m2.compose(_p, _q1, _sc);
}

function limb(B, bucket, ax, ay, az, bx, by, bz, rBot, rTop, color, y0) {
  const dx = bx - ax, dy = by - ay, dz = bz - az;
  const len = Math.hypot(dx, dy, dz) || 1e-4;
  const g = new THREE.CylinderGeometry(rTop, rBot, len, 8, 1, false);
  const dir = new THREE.Vector3(dx / len, dy / len, dz / len);
  const q = new THREE.Quaternion().setFromUnitVectors(UP, dir);
  const m = new THREE.Matrix4().compose(
    new THREE.Vector3((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2), q, new THREE.Vector3(1, 1, 1),
  );
  B.add(g, bucket, m, {
    color, grime: 0.22, grimeH: 1.6, y0, noise: 0.10,
    uvRepeat: [1.6, Math.max(0.6, len / 2.2)],
  });
  g.dispose();
}

/* --------------------------------------------------------------- species -- */

const SPECIES = {
  plane: {
    bark: 'bark_plane', leaf: 'leaf_plane',
    trunkColor: 0xd6cfb8, leafColor: 0xf0f2e4,
    height: [8.6, 11.4], clear: [3.2, 4.2], trunkR: [0.19, 0.28],
    lobes: 5, lobeR: [2.1, 3.0], spreadX: 2.9, spreadY: 2.2,
    cards: 76, cardScale: [2.1, 3.3], flat: 0.82,
  },
  ficus: {
    bark: 'bark_ficus', leaf: 'leaf_ficus',
    trunkColor: 0xb8b3a8, leafColor: 0xdfe8d4,
    height: [7.0, 9.0], clear: [2.4, 3.2], trunkR: [0.22, 0.32],
    lobes: 6, lobeR: [2.1, 2.8], spreadX: 3.0, spreadY: 1.7,
    cards: 96, cardScale: [2.0, 3.0], flat: 0.9,
  },
  cypress: {
    bark: 'bark_cypress', leaf: 'leaf_cypress',
    trunkColor: 0xc4a894, leafColor: 0xd6e0cf,
    height: [9.5, 13.0], clear: [3.4, 5.0], trunkR: [0.24, 0.36],
    lobes: 6, lobeR: [1.9, 2.7], spreadX: 3.6, spreadY: 0.9,
    cards: 82, cardScale: [2.3, 3.7], flat: 0.55,
  },
};

export const SPECIES_NAMES = Object.keys(SPECIES);

/**
 * Emit one tree into the batcher.
 * @param {import('./batch.js').Batcher} B
 * @param {*} rng
 * @param {{species:string,x:number,z:number,y0:number,scale?:number,lean?:number}} o
 */
export function tree(B, rng, o) {
  const S = SPECIES[o.species] || SPECIES.plane;
  const scale = o.scale === undefined ? 1 : o.scale;
  const x = o.x, z = o.z, y0 = o.y0;

  const H = (S.height[0] + rng() * (S.height[1] - S.height[0])) * scale;
  const clear = (S.clear[0] + rng() * (S.clear[1] - S.clear[0])) * scale;
  const rBot = (S.trunkR[0] + rng() * (S.trunkR[1] - S.trunkR[0])) * scale;
  const leanX = (rng() - 0.5) * 0.5 * (o.lean === undefined ? 1 : o.lean);
  const leanZ = (rng() - 0.5) * 0.5 * (o.lean === undefined ? 1 : o.lean);

  // --- trunk: two stacked, slightly bent tapered sections -------------------
  const midY = y0 + clear * 0.58;
  const mx = x + leanX * 0.4, mz = z + leanZ * 0.4;
  const tx = x + leanX, tz = z + leanZ;
  const forkY = y0 + clear;
  limb(B, S.bark, x, y0 - 0.15, z, mx, midY, mz, rBot * 1.35, rBot * 1.02, S.trunkColor, y0);
  limb(B, S.bark, mx, midY, mz, tx, forkY, tz, rBot * 1.02, rBot * 0.74, S.trunkColor, y0);

  // --- primary limbs into the canopy ---------------------------------------
  const canopyY = forkY + (H - clear) * 0.42;
  const nLimb = 3 + ((rng() * 2.5) | 0);
  const limbTips = [];
  for (let i = 0; i < nLimb; i++) {
    const a = (i / nLimb) * Math.PI * 2 + rng() * 0.9;
    const reach = S.spreadX * scale * (0.35 + rng() * 0.4);
    const ex = tx + Math.cos(a) * reach;
    const ez = tz + Math.sin(a) * reach;
    const ey = forkY + (H - clear) * (0.3 + rng() * 0.35);
    limb(B, S.bark, tx, forkY, tz, ex, ey, ez, rBot * 0.72, rBot * 0.34, S.trunkColor, y0);
    limbTips.push([ex, ey, ez, a]);
    if (rng() < 0.65) {
      const e2x = ex + Math.cos(a + (rng() - 0.5)) * reach * 0.6;
      const e2z = ez + Math.sin(a + (rng() - 0.5)) * reach * 0.6;
      const e2y = ey + (H - clear) * (0.1 + rng() * 0.2);
      limb(B, S.bark, ex, ey, ez, e2x, e2y, e2z, rBot * 0.34, rBot * 0.17, S.trunkColor, y0);
      limbTips.push([e2x, e2y, e2z, a]);
    }
  }

  // --- foliage lobes --------------------------------------------------------
  const lobes = [];
  for (let i = 0; i < S.lobes; i++) {
    const src = limbTips.length ? limbTips[(rng() * limbTips.length) | 0] : [tx, canopyY, tz, 0];
    const a = src[3] + (rng() - 0.5) * 1.2;
    const rad = (S.lobeR[0] + rng() * (S.lobeR[1] - S.lobeR[0])) * scale;
    lobes.push({
      x: src[0] + Math.cos(a) * rad * 0.35 + (rng() - 0.5) * 0.5,
      y: src[1] + rad * (0.25 + rng() * 0.5) * S.flat,
      z: src[2] + Math.sin(a) * rad * 0.35 + (rng() - 0.5) * 0.5,
      r: rad,
    });
  }
  // one dominant central mass so the canopy reads as a single crown
  lobes.push({
    x: tx, y: forkY + (H - clear) * (0.45 + rng() * 0.12) * S.flat + 0.2,
    z: tz, r: S.lobeR[1] * scale * 1.12,
  });

  const total = S.cards;
  for (let i = 0; i < total; i++) {
    const L = lobes[(rng() * lobes.length) | 0];
    // sample a point biased to the lobe shell
    let dx, dy, dz, d;
    do {
      dx = rng() * 2 - 1; dy = rng() * 2 - 1; dz = rng() * 2 - 1;
      d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    } while (d > 1 || d < 1e-3);
    const shell = 0.42 + Math.pow(rng(), 0.4) * 0.58;
    const px = L.x + (dx / d) * L.r * shell;
    const py = L.y + (dy / d) * L.r * shell * S.flat;
    const pz = L.z + (dz / d) * L.r * shell;
    const s = (S.cardScale[0] + rng() * (S.cardScale[1] - S.cardScale[0])) * scale;
    // Vertical shading: card colour darkens toward the inside of the crown.
    const lit = 0.80 + 0.20 * Math.max(0, (py - (L.y - L.r)) / (L.r * 2));
    const m = cardMatrix(px, py, pz, L.x, L.y, L.z, rng() * Math.PI * 2, s, s * (0.8 + rng() * 0.4));
    B.add(CARD, S.leaf, m, {
      color: S.leafColor, grime: 0, noise: 0.16,
      // reuse the grime ramp as a crown-interior darkener
      grimeH: 0, y0: 0,
    });
    // bake the lit factor by re-scaling the just-added colour attribute
    const list = B.buckets.get(S.leaf);
    const g = list[list.length - 1];
    const ca = g.attributes.color.array;
    for (let k = 0; k < ca.length; k++) ca[k] *= lit;
  }
}

export function speciesBuckets() {
  const out = { bark: [], leaf: [] };
  for (const k of SPECIES_NAMES) {
    out.bark.push(SPECIES[k].bark);
    out.leaf.push(SPECIES[k].leaf);
  }
  return out;
}
