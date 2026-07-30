/**
 * 60-actors / body.js — the human. Skeleton + garment lofts, all procedural.
 *
 * Conventions
 *   The character faces world -Z in bind pose, so its RIGHT hand is at +X.
 *   Ground contact is y = 0; crown of the head is y ~= 1.81 (a 1.81 m adult,
 *   7.5 heads tall, which is what stops the silhouette reading as a toy).
 *
 * Garments are separate SkinnedMeshes sharing ONE Skeleton, so a jacket hem, a
 * tee hem and a trouser waist can each have their own material and their own
 * hard value break — which is most of what makes a clothed figure read as
 * clothed rather than as a painted mannequin.
 */

import { SkinBuilder } from './loft.js';

/* ---------------------------------------------------------------- skeleton -- */

/** name, parent, bind-pose position in character space */
export const BONES = [
  ['hips', null, [0, 0.965, 0]],
  ['spine', 'hips', [0, 1.105, 0.004]],
  ['chest', 'spine', [0, 1.290, -0.004]],
  ['neck', 'chest', [0, 1.500, -0.012]],
  ['head', 'neck', [0, 1.588, -0.002]],

  ['armR', 'chest', [0.185, 1.425, 0.000]],
  ['foreArmR', 'armR', [0.194, 1.105, 0.010]],
  ['handR', 'foreArmR', [0.200, 0.845, 0.020]],
  ['armL', 'chest', [-0.185, 1.425, 0.000]],
  ['foreArmL', 'armL', [-0.194, 1.105, 0.010]],
  ['handL', 'foreArmL', [-0.200, 0.845, 0.020]],

  ['upLegR', 'hips', [0.098, 0.925, 0]],
  ['loLegR', 'upLegR', [0.102, 0.487, 0.006]],
  ['footR', 'loLegR', [0.104, 0.090, -0.010]],
  ['toeR', 'footR', [0.104, 0.030, -0.145]],
  ['upLegL', 'hips', [-0.098, 0.925, 0]],
  ['loLegL', 'upLegL', [-0.102, 0.487, 0.006]],
  ['footL', 'loLegL', [-0.104, 0.090, -0.010]],
  ['toeL', 'footL', [-0.104, 0.030, -0.145]],
];

const BI = {};
BONES.forEach(([n], i) => { BI[n] = i; });

/** Build a fresh bone hierarchy in bind pose (world matrices = character space). */
export function makeSkeleton(THREE) {
  const bones = [];
  const byName = {};
  for (const [name, parent, pos] of BONES) {
    const b = new THREE.Bone();
    b.name = name;
    if (parent) {
      const p = byName[parent];
      const pp = BONES[BI[parent]][2];
      b.position.set(pos[0] - pp[0], pos[1] - pp[1], pos[2] - pp[2]);
      p.add(b);
    } else {
      b.position.set(pos[0], pos[1], pos[2]);
    }
    byName[name] = b;
    bones.push(b);
  }
  const root = bones[0];
  root.updateMatrixWorld(true);
  const skeleton = new THREE.Skeleton(bones);
  return { root, bones, byName, skeleton };
}

/* ------------------------------------------------------------- weight aids -- */

const w1 = (n) => [[BI[n], 1]];
const w2 = (a, wa, b, wb) => [[BI[a], wa], [BI[b], wb]];

/* ------------------------------------------------------------------ lofts -- */

const TORSO_N = 2.55;

function jacketGeometry(THREE) {
  const b = new SkinBuilder();

  // ---- body ---------------------------------------------------------------
  b.addLoft({
    axis: 'y', radial: 20, capStart: true, uvRect: [0, 0, 1, 0.56],
    rings: [
      { at: 0.864, c: [0, 0.006], r: [0.158, 0.104], n: TORSO_N, w: w1('hips'), shade: 0.72 },
      { at: 0.868, c: [0, 0.006], r: [0.194, 0.132], n: TORSO_N, w: w1('hips'), shade: 0.86 },
      { at: 0.925, c: [0, 0.005], r: [0.188, 0.127], n: TORSO_N, w: w1('hips'), shade: 0.94 },
      { at: 0.985, c: [0, 0.004], r: [0.174, 0.117], n: TORSO_N, w: w2('hips', 0.7, 'spine', 0.3) },
      { at: 1.040, c: [0, 0.002], r: [0.164, 0.111], n: TORSO_N, w: w2('hips', 0.35, 'spine', 0.65) },
      { at: 1.105, c: [0, 0.000], r: [0.170, 0.115], n: TORSO_N, w: w1('spine') },
      { at: 1.185, c: [0, -0.002], r: [0.181, 0.122], n: TORSO_N, w: w2('spine', 0.6, 'chest', 0.4) },
      { at: 1.255, c: [0, -0.004], r: [0.189, 0.128], n: TORSO_N, w: w2('spine', 0.25, 'chest', 0.75) },
      { at: 1.320, c: [0, -0.006], r: [0.194, 0.127], n: TORSO_N, w: w1('chest') },
      { at: 1.372, c: [0, -0.008], r: [0.197, 0.123], n: TORSO_N, w: w1('chest') },
      { at: 1.418, c: [0, -0.009], r: [0.195, 0.117], n: TORSO_N, w: w1('chest') },
      // trapezius: the shoulder line has to *curve* off the neck. A flat box top
      // (or a pointed sleeve cap sticking out of it) is the loudest fake tell.
      { at: 1.452, c: [0, -0.010], r: [0.187, 0.109], n: 2.45, w: w1('chest') },
      { at: 1.480, c: [0, -0.011], r: [0.167, 0.101], n: 2.3, w: w2('chest', 0.8, 'neck', 0.2) },
      { at: 1.502, c: [0, -0.012], r: [0.132, 0.091], n: 2.1, w: w2('chest', 0.55, 'neck', 0.45) },
      { at: 1.524, c: [0, -0.013], r: [0.103, 0.083], n: 2.05, w: w2('chest', 0.25, 'neck', 0.75) },
      { at: 1.560, c: [0, -0.014], r: [0.096, 0.081], n: 2.05, w: w1('neck'), shade: 0.92 },
      { at: 1.544, c: [0, -0.013], r: [0.079, 0.072], n: 2.0, w: w1('neck'), shade: 0.58 },
    ],
  });

  // ---- sleeves ------------------------------------------------------------
  for (const s of [1, -1]) {
    const A = s > 0 ? 'armR' : 'armL';
    const F = s > 0 ? 'foreArmR' : 'foreArmL';
    const H = s > 0 ? 'handR' : 'handL';
    b.addLoft({
      // u shifted a quarter turn so the sleeve seam lands under the arm rather
      // than drawing a hard dark line straight down the outer silhouette.
      axis: 'y', radial: 14, capStart: true, uvRect: [0.25, 0.60, 1.25, 1.0],
      rings: [
        // The cap starts *inside* the torso and only emerges as the deltoid, so
        // the shoulder reads as one rounded mass instead of two welded tubes.
        { at: 1.484, c: [s * 0.124, -0.009], r: [0.022, 0.024], w: w2('chest', 0.85, A, 0.15), shade: 0.95 },
        { at: 1.472, c: [s * 0.138, -0.007], r: [0.036, 0.038], w: w2('chest', 0.75, A, 0.25) },
        { at: 1.457, c: [s * 0.153, -0.005], r: [0.051, 0.053], w: w2('chest', 0.6, A, 0.4) },
        { at: 1.437, c: [s * 0.167, -0.003], r: [0.061, 0.063], w: w2('chest', 0.35, A, 0.65) },
        { at: 1.406, c: [s * 0.178, -0.001], r: [0.066, 0.068], w: w2('chest', 0.12, A, 0.88) },
        { at: 1.360, c: [s * 0.185, 0.001], r: [0.063, 0.065], w: w1(A) },
        { at: 1.320, c: [s * 0.188, 0.003], r: [0.059, 0.061], w: w1(A) },
        { at: 1.220, c: [s * 0.192, 0.006], r: [0.053, 0.055], w: w2(A, 0.85, F, 0.15) },
        { at: 1.150, c: [s * 0.193, 0.008], r: [0.051, 0.054], w: w2(A, 0.66, F, 0.34) },
        { at: 1.105, c: [s * 0.194, 0.010], r: [0.050, 0.053], w: w2(A, 0.5, F, 0.5) },
        { at: 1.055, c: [s * 0.195, 0.012], r: [0.049, 0.052], w: w2(A, 0.3, F, 0.7) },
        { at: 0.990, c: [s * 0.197, 0.015], r: [0.046, 0.049], w: w1(F) },
        { at: 0.930, c: [s * 0.199, 0.018], r: [0.043, 0.045], w: w1(F) },
        { at: 0.903, c: [s * 0.199, 0.019], r: [0.042, 0.044], w: w2(F, 0.85, H, 0.15) },
        { at: 0.897, c: [s * 0.199, 0.019], r: [0.035, 0.037], w: w2(F, 0.85, H, 0.15), shade: 0.6 },
      ],
    });
  }
  return b.build(THREE);
}

function teeGeometry(THREE) {
  const b = new SkinBuilder();
  // hem showing below the jacket — the hard horizontal value break at the hips
  b.addLoft({
    axis: 'y', radial: 18, uvRect: [0, 0, 1, 0.45],
    rings: [
      { at: 0.905, c: [0, 0.005], r: [0.180, 0.124], n: TORSO_N, w: w1('hips'), shade: 0.8 },
      { at: 0.868, c: [0, 0.005], r: [0.178, 0.122], n: TORSO_N, w: w1('hips'), shade: 0.94 },
      { at: 0.840, c: [0, 0.005], r: [0.175, 0.120], n: TORSO_N, w: w1('hips') },
      { at: 0.822, c: [0, 0.005], r: [0.172, 0.118], n: TORSO_N, w: w1('hips') },
      { at: 0.816, c: [0, 0.005], r: [0.150, 0.102], n: TORSO_N, w: w1('hips'), shade: 0.5 },
    ],
  });
  // crew collar inside the open jacket collar
  b.addLoft({
    axis: 'y', radial: 16, uvRect: [0, 0.5, 1, 0.7],
    rings: [
      { at: 1.505, c: [0, -0.012], r: [0.079, 0.074], w: w1('neck'), shade: 0.8 },
      { at: 1.542, c: [0, -0.012], r: [0.081, 0.076], w: w1('neck') },
      { at: 1.558, c: [0, -0.012], r: [0.083, 0.078], w: w1('neck') },
      { at: 1.549, c: [0, -0.012], r: [0.074, 0.068], w: w1('neck'), shade: 0.55 },
    ],
  });
  // under-sleeve cuffs poking out of the jacket sleeve
  for (const s of [1, -1]) {
    const F = s > 0 ? 'foreArmR' : 'foreArmL';
    const H = s > 0 ? 'handR' : 'handL';
    b.addLoft({
      axis: 'y', radial: 12, uvRect: [0, 0.75, 1, 1.0],
      rings: [
        // Only ~2 cm of undershirt shows past the jacket cuff. Any more and the
        // brightest band on the whole figure sits right at the silhouette edge,
        // leading the eye straight to the least-modelled part of it.
        { at: 0.945, c: [s * 0.199, 0.018], r: [0.040, 0.042], w: w1(F), shade: 0.7 },
        { at: 0.905, c: [s * 0.199, 0.019], r: [0.040, 0.042], w: w2(F, 0.7, H, 0.3) },
        { at: 0.880, c: [s * 0.200, 0.020], r: [0.038, 0.040], w: w2(F, 0.4, H, 0.6) },
        { at: 0.874, c: [s * 0.200, 0.020], r: [0.031, 0.033], w: w2(F, 0.4, H, 0.6), shade: 0.5 },
      ],
    });
  }
  return b.build(THREE);
}

function denimGeometry(THREE) {
  const b = new SkinBuilder();
  const seat = (t) => [0, 0.016 * Math.max(0, Math.sin(t)) ** 1.5, 0]; // buttock volume
  b.addLoft({
    axis: 'y', radial: 18, capStart: true, capEnd: true, uvRect: [0, 0, 1, 0.22],
    rings: [
      { at: 1.030, c: [0, 0.000], r: [0.150, 0.104], n: 2.7, w: w1('hips'), shade: 0.75 },
      { at: 0.975, c: [0, 0.003], r: [0.160, 0.110], n: 2.7, w: w1('hips'), warp: seat },
      { at: 0.925, c: [0, 0.006], r: [0.168, 0.116], n: 2.7, w: w1('hips'), warp: seat },
      { at: 0.880, c: [0, 0.008], r: [0.170, 0.118], n: 2.7, w: w1('hips'), warp: seat },
      { at: 0.845, c: [0, 0.008], r: [0.166, 0.116], n: 2.7, w: w1('hips'), warp: seat },
      { at: 0.818, c: [0, 0.006], r: [0.152, 0.108], n: 2.7, w: w1('hips'), shade: 0.7 },
      { at: 0.802, c: [0, 0.004], r: [0.118, 0.086], n: 2.7, w: w1('hips'), shade: 0.5 },
    ],
  });

  for (const s of [1, -1]) {
    const U = s > 0 ? 'upLegR' : 'upLegL';
    const L = s > 0 ? 'loLegR' : 'loLegL';
    const F = s > 0 ? 'footR' : 'footL';
    b.addLoft({
      axis: 'y', radial: 16, capStart: true, capEnd: true, uvRect: [0, 0.24, 1, 1.0],
      rings: [
        { at: 0.900, c: [s * 0.082, 0.004], r: [0.066, 0.074], n: 2.2, w: w1(U), shade: 0.7 },
        { at: 0.860, c: [s * 0.088, 0.004], r: [0.076, 0.084], n: 2.2, w: w1(U), shade: 0.86 },
        { at: 0.815, c: [s * 0.093, 0.004], r: [0.082, 0.090], n: 2.2, w: w1(U) },
        { at: 0.760, c: [s * 0.096, 0.004], r: [0.089, 0.097], n: 2.15, w: w1(U) },
        { at: 0.700, c: [s * 0.099, 0.004], r: [0.087, 0.094], n: 2.15, w: w1(U) },
        { at: 0.620, c: [s * 0.101, 0.005], r: [0.080, 0.087], n: 2.1, w: w1(U) },
        { at: 0.550, c: [s * 0.102, 0.005], r: [0.075, 0.082], n: 2.1, w: w2(U, 0.75, L, 0.25) },
        { at: 0.487, c: [s * 0.102, 0.006], r: [0.072, 0.080], n: 2.1, w: w2(U, 0.5, L, 0.5) },
        { at: 0.430, c: [s * 0.102, 0.005], r: [0.069, 0.077], n: 2.1, w: w2(U, 0.2, L, 0.8) },
        { at: 0.360, c: [s * 0.103, 0.002], r: [0.067, 0.074], n: 2.1, w: w1(L) },
        { at: 0.280, c: [s * 0.103, -0.002], r: [0.063, 0.069], n: 2.1, w: w1(L) },
        { at: 0.200, c: [s * 0.104, -0.006], r: [0.059, 0.065], n: 2.1, w: w1(L) },
        { at: 0.150, c: [s * 0.104, -0.009], r: [0.058, 0.066], n: 2.1, w: w1(L) },   // hem bunch
        { at: 0.112, c: [s * 0.104, -0.010], r: [0.057, 0.066], n: 2.1, w: w2(L, 0.85, F, 0.15) },
        { at: 0.106, c: [s * 0.104, -0.010], r: [0.046, 0.053], n: 2.1, w: w2(L, 0.85, F, 0.15), shade: 0.45 },
      ],
    });
  }
  return b.build(THREE);
}

function skinGeometry(THREE) {
  const b = new SkinBuilder();
  for (const s of [1, -1]) {
    const F = s > 0 ? 'foreArmR' : 'foreArmL';
    const H = s > 0 ? 'handR' : 'handL';
    // thumb bulge toward the front of the body
    const thumb = (t) => [0, -0.013 * Math.max(0, -Math.sin(t)) ** 3, 0];
    b.addLoft({
      axis: 'y', radial: 12, capStart: true, capEnd: true, uvRect: [0, 0.35, 1, 1.0],
      rings: [
        { at: 0.872, c: [s * 0.200, 0.020], r: [0.027, 0.031], w: w2(F, 0.6, H, 0.4), shade: 0.7 },
        { at: 0.845, c: [s * 0.200, 0.020], r: [0.028, 0.033], w: w1(H) },
        { at: 0.818, c: [s * 0.201, 0.021], r: [0.028, 0.039], w: w1(H), warp: thumb },
        { at: 0.788, c: [s * 0.202, 0.022], r: [0.027, 0.043], w: w1(H), warp: thumb },
        { at: 0.757, c: [s * 0.202, 0.022], r: [0.026, 0.044], w: w1(H), warp: thumb },
        { at: 0.726, c: [s * 0.201, 0.021], r: [0.024, 0.041], w: w1(H) },
        { at: 0.700, c: [s * 0.199, 0.019], r: [0.020, 0.034], w: w1(H) },
        { at: 0.684, c: [s * 0.197, 0.017], r: [0.010, 0.017], w: w1(H) },
      ],
    });
  }
  return b.build(THREE);
}

/** Short thick neck straight into the jaw — a slim column reads instantly wrong. */
const SKULL = [
  // at,     cz,     rx,    rz
  [1.395, -0.010, 0.080, 0.075],
  [1.462, -0.010, 0.075, 0.070],
  [1.522, -0.010, 0.072, 0.068],
  [1.564, -0.008, 0.075, 0.071],
  [1.592, -0.002, 0.081, 0.084],
  [1.617, 0.004, 0.089, 0.094],
  [1.650, 0.008, 0.094, 0.100],
  [1.686, 0.010, 0.095, 0.101],
  [1.721, 0.010, 0.091, 0.095],
  [1.753, 0.010, 0.081, 0.084],
  [1.779, 0.010, 0.063, 0.065],
  [1.796, 0.010, 0.035, 0.036],
  [1.803, 0.010, 0.011, 0.011],
];

function headGeometry(THREE) {
  const b = new SkinBuilder();
  const nose = (t) => [0, -0.017 * Math.max(0, -Math.sin(t)) ** 6, 0];
  const rings = SKULL.map(([at, cz, rx, rz], i) => {
    let w;
    if (at <= 1.430) w = w2('chest', 0.55, 'neck', 0.45);
    else if (at <= 1.500) w = w1('neck');
    else if (at <= 1.562) w = [[BI.neck, 0.45], [BI.head, 0.55]];
    else w = w1('head');
    return {
      at, c: [0, cz], r: [rx, rz], n: 2.0, w,
      shade: at < 1.46 ? 0.62 : (at < 1.60 ? 0.86 : 1),
      warp: (at > 1.600 && at < 1.680) ? nose : undefined,
    };
  });
  b.addLoft({ axis: 'y', radial: 20, capStart: true, capEnd: true, rings, uvRect: [0, 0, 1, 1] });

  // ears
  for (const s of [1, -1]) {
    b.addLoft({
      axis: 'x', radial: 10, capEnd: true, uvRect: [0.02, 0.30, 0.09, 0.42],
      rings: [
        { at: s * 0.074, c: [0.010, 1.658], r: [0.028, 0.036], w: w1('head'), shade: 0.8 },
        { at: s * 0.090, c: [0.012, 1.658], r: [0.028, 0.036], w: w1('head') },
        { at: s * 0.100, c: [0.014, 1.657], r: [0.019, 0.025], w: w1('head') },
      ],
    });
  }
  return b.build(THREE);
}

function hairGeometry(THREE) {
  const b = new SkinBuilder();
  const smooth = (a, b2, x) => {
    const t = Math.max(0, Math.min(1, (x - a) / (b2 - a)));
    return t * t * (3 - 2 * t);
  };
  const rings = SKULL.filter(([at]) => at >= 1.596).map(([at, cz, rx, rz]) => {
    const warp = (t) => {
      const front = Math.max(0, -Math.sin(t));          // 1 at the face
      const limit = 1.616 + 0.128 * smooth(0.15, 0.95, front);
      const off = -0.034 + 0.034 * smooth(limit - 0.016, limit + 0.016, at);
      return [Math.cos(t) * off, Math.sin(t) * off, 0];
    };
    return { at, c: [0, cz], r: [rx + 0.011, rz + 0.011], n: 2.0, w: w1('head'), warp };
  });
  b.addLoft({ axis: 'y', radial: 20, capEnd: true, rings });
  return b.build(THREE);
}

function shoeGeometry(THREE) {
  const b = new SkinBuilder();
  for (const s of [1, -1]) {
    const F = s > 0 ? 'footR' : 'footL';
    const T = s > 0 ? 'toeR' : 'toeL';
    b.addLoft({
      axis: 'z', radial: 14, capStart: true, capEnd: true, uvRect: [0, 0, 1, 1],
      rings: [
        { at: 0.090, c: [s * 0.104, 0.058], r: [0.032, 0.052], n: 3.2, w: w1(F), shade: 0.8 },
        { at: 0.068, c: [s * 0.104, 0.064], r: [0.041, 0.058], n: 3.2, w: w1(F) },
        { at: 0.030, c: [s * 0.104, 0.064], r: [0.048, 0.058], n: 3.2, w: w1(F) },
        { at: -0.020, c: [s * 0.104, 0.057], r: [0.052, 0.051], n: 3.2, w: w1(F) },
        { at: -0.070, c: [s * 0.105, 0.050], r: [0.053, 0.044], n: 3.2, w: w1(F) },
        { at: -0.112, c: [s * 0.105, 0.044], r: [0.052, 0.038], n: 3.2, w: w2(F, 0.6, T, 0.4) },
        { at: -0.148, c: [s * 0.105, 0.040], r: [0.049, 0.034], n: 3.2, w: w1(T) },
        { at: -0.178, c: [s * 0.104, 0.039], r: [0.045, 0.032], n: 3.0, w: w1(T) },
        { at: -0.198, c: [s * 0.104, 0.038], r: [0.035, 0.030], n: 2.8, w: w1(T), shade: 0.92 },
        { at: -0.210, c: [s * 0.104, 0.039], r: [0.017, 0.027], n: 2.4, w: w1(T), shade: 0.8 },
      ],
    });
  }
  return b.build(THREE);
}

/* ------------------------------------------------------------------- kit --- */

/**
 * Build every garment geometry once. Pedestrians reuse these buffers and only
 * pay for their own Skeleton + materials.
 */
export function buildGeometryKit(THREE) {
  return {
    jacket: jacketGeometry(THREE),
    tee: teeGeometry(THREE),
    denim: denimGeometry(THREE),
    skin: skinGeometry(THREE),
    head: headGeometry(THREE),
    hair: hairGeometry(THREE),
    shoes: shoeGeometry(THREE),
  };
}

export const BONE_INDEX = BI;
