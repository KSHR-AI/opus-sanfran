/**
 * 50-vehicles-traffic / carbody.js
 *
 * Procedural vehicle hulls.
 *
 * A body is a LOFT: ~50 cross-section "stations" run from the rear bumper to the
 * nose, each one an 18-point closed outline (underside -> rocker -> flank ->
 * beltline -> side glass -> roof rail -> roof -> mirrored back down). The loft is
 * cut into ZONES along its length — tail, deck, backlight, roof, windshield,
 * hood, nose — and each zone drives the top-surface height and greenhouse width,
 * which is what turns a tube into a recognisable sedan / coupe / SUV / van / bus.
 *
 * Two details do most of the visual work:
 *
 *  1. VERTICES ARE SPLIT AT EVERY ZONE BOUNDARY and at every material boundary,
 *     so `computeVertexNormals()` keeps the cowl, the roof rails, the A- and
 *     C-pillars and the backlight crease HARD while everything inside a panel
 *     stays smooth. A loft smoothed straight through those transitions renders
 *     as melted soap; the creases are what read as "car".
 *  2. Glass is not a separate object — the same loft emits its window quads into
 *     a different material group, so the glass sits perfectly flush in the
 *     aperture and the pillars frame it.
 *
 * Everything is merged into ONE BufferGeometry with contiguous material groups,
 * so a whole car (body, bumpers, lamps, mirrors, arches, plate) is a single mesh.
 */
import * as THREE from 'three';

/* ------------------------------------------------------------ material slots -- */
/** Fixed order — the material array handed to the Mesh must match this exactly. */
export const MAT_SLOTS = ['paint', 'glass', 'trim', 'chrome', 'tail', 'head', 'plate', 'accent'];

/* --------------------------------------------------------------- geo builder -- */

export class GeoBuilder {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.byMat = new Map();
    this._v = new THREE.Vector3();
    this._nm = new THREE.Matrix3();
  }

  _idx(mat) {
    let a = this.byMat.get(mat);
    if (!a) { a = []; this.byMat.set(mat, a); }
    return a;
  }

  /** Append a BufferGeometry (indexed or not), optionally transformed. */
  add(geom, mat, matrix) {
    const p = geom.getAttribute('position');
    if (!p) return;
    const n = geom.getAttribute('normal');
    const u = geom.getAttribute('uv');
    const base = this.pos.length / 3;
    const v = this._v;
    if (matrix) this._nm.getNormalMatrix(matrix);
    for (let i = 0; i < p.count; i++) {
      v.fromBufferAttribute(p, i);
      if (matrix) v.applyMatrix4(matrix);
      this.pos.push(v.x, v.y, v.z);
      if (n) {
        v.fromBufferAttribute(n, i);
        if (matrix) v.applyMatrix3(this._nm).normalize();
        this.nor.push(v.x, v.y, v.z);
      } else this.nor.push(0, 1, 0);
      if (u) this.uv.push(u.getX(i), u.getY(i));
      else this.uv.push(0, 0);
    }
    const idx = this._idx(mat);
    const gi = geom.getIndex();
    if (gi) { const a = gi.array; for (let i = 0; i < a.length; i++) idx.push(base + a[i]); }
    else { for (let i = 0; i < p.count; i++) idx.push(base + i); }
  }

  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    const index = [];
    const used = [];
    for (let s = 0; s < MAT_SLOTS.length; s++) {
      const arr = this.byMat.get(MAT_SLOTS[s]);
      if (!arr || !arr.length) continue;
      const start = index.length;
      for (let i = 0; i < arr.length; i++) index.push(arr[i]);
      used.push({ slot: MAT_SLOTS[s], start, count: arr.length });
    }
    g.setIndex(index);
    // Contiguous groups, emitted in slot order. `used` also tells the caller which
    // material slots this geometry actually references.
    used.forEach((u, i) => g.addGroup(u.start, u.count, i));
    g.computeBoundingBox();
    g.computeBoundingSphere();
    g.userData.slots = used.map((u) => u.slot);
    return g;
  }
}

/** Indexed quad-grid patch with smooth normals inside, hard edges at its border. */
function gridPatch(rows, cols, xyz) {
  const pos = new Float32Array(rows * cols * 3);
  const uv = new Float32Array(rows * cols * 2);
  const idx = [];
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      const p = xyz(r, c);
      pos[i * 3] = p[0]; pos[i * 3 + 1] = p[1]; pos[i * 3 + 2] = p[2];
      uv[i * 2] = cols > 1 ? c / (cols - 1) : 0;
      uv[i * 2 + 1] = rows > 1 ? r / (rows - 1) : 0;
    }
  }
  // Ring index increases counter-clockwise in XY; row index increases along +Z.
  // (b-a) x (d-a) = ringTangent x +Z, which points OUT of the hull. Do not flip.
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c, b = a + 1, d = a + cols, e = d + 1;
      idx.push(a, b, d, b, e, d);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(idx);
  g.computeVertexNormals();
  return g;
}

/* ------------------------------------------------------------------ profile -- */

const clamp = (x, a, b) => (x < a ? a : x > b ? b : x);
const smoothstep = (a, b, x) => { const t = clamp((x - a) / (b - a || 1e-6), 0, 1); return t * t * (3 - 2 * t); };

/** Cubic Hermite between (0,y0) and (1,y1) with tangent scale controlled by `curve`. */
function hermite(u, y0, y1, curve) {
  const d = y1 - y0;
  let m0 = 0, m1 = 0;
  if (curve === 'line') { m0 = d; m1 = d; }
  else if (curve === 'lineIn') { m0 = d; m1 = 0; }
  else if (curve === 'lineOut') { m0 = 0; m1 = d; }
  const u2 = u * u, u3 = u2 * u;
  const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
  return h00 * y0 + h10 * m0 + h01 * y1 + h11 * m1;
}

/* ---------------------------------------------------------------- archetypes -- */
/**
 * `zones` are ordered nose-ward. t is the fraction of the total length measured
 * from the rear bumper. `y` is the TOP-surface height as a fraction of total
 * height; `w` is the greenhouse half-width as a fraction of the body half-width
 * at that station.
 */
export const ARCHETYPES = {
  sedan: {
    len: 4.80, wid: 1.85, hgt: 1.47, clearance: 0.145, belt: 0.665, tyre: 0.335, tyreW: 0.225,
    cab: [0.28, 0.735], axle: [0.185, 0.815], spokes: 5,
    zones: [
      { z: 'tail', t: 0.030, y: [0.662, 0.700], w: [0.86, 0.93], c: 'ease', tip: 0.10 },
      { z: 'deck', t: 0.230, y: [0.700, 0.712], w: [0.93, 0.96], c: 'ease' },
      { z: 'backlight', t: 0.375, y: [0.712, 1.000], w: [0.96, 0.795], c: 'line' },
      { z: 'roof', t: 0.618, y: [1.000, 0.994], w: [0.795, 0.800], c: 'ease' },
      { z: 'windshield', t: 0.760, y: [0.994, 0.690], w: [0.800, 0.955], c: 'line' },
      { z: 'hood', t: 0.955, y: [0.690, 0.660], w: [0.955, 0.930], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.660, 0.500], w: [0.930, 0.740], c: 'ease', tip: 0.24 },
    ],
    detail: { mirrors: true, exhaust: 2, antenna: true, handles: true, plate: true },
  },
  coupe: {
    len: 4.62, wid: 1.945, hgt: 1.295, clearance: 0.115, belt: 0.695, tyre: 0.335, tyreW: 0.255,
    cab: [0.255, 0.700], axle: [0.180, 0.820], spokes: 5,
    zones: [
      { z: 'tail', t: 0.028, y: [0.716, 0.760], w: [0.88, 0.95], c: 'ease', tip: 0.10 },
      { z: 'deck', t: 0.190, y: [0.760, 0.775], w: [0.95, 0.97], c: 'ease' },
      { z: 'backlight', t: 0.400, y: [0.775, 1.000], w: [0.97, 0.795], c: 'line' },
      { z: 'roof', t: 0.545, y: [1.000, 0.992], w: [0.795, 0.800], c: 'ease' },
      { z: 'windshield', t: 0.700, y: [0.992, 0.720], w: [0.800, 0.960], c: 'line' },
      { z: 'hood', t: 0.950, y: [0.720, 0.672], w: [0.960, 0.930], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.672, 0.520], w: [0.930, 0.760], c: 'ease', tip: 0.22 },
    ],
    detail: { mirrors: true, exhaust: 2, spoiler: true, handles: true, plate: true, wide: true },
  },
  suv: {
    len: 4.92, wid: 1.965, hgt: 1.795, clearance: 0.205, belt: 0.585, tyre: 0.385, tyreW: 0.245,
    cab: [0.170, 0.790], axle: [0.185, 0.830], spokes: 5,
    zones: [
      { z: 'tail', t: 0.030, y: [0.918, 0.955], w: [0.88, 0.95], c: 'ease', tip: 0.08 },
      { z: 'backlight', t: 0.120, y: [0.955, 0.998], w: [0.95, 0.865], c: 'line' },
      { z: 'roof', t: 0.660, y: [0.998, 0.992], w: [0.865, 0.870], c: 'ease' },
      { z: 'windshield', t: 0.790, y: [0.992, 0.700], w: [0.870, 0.955], c: 'line' },
      { z: 'hood', t: 0.955, y: [0.700, 0.672], w: [0.955, 0.930], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.672, 0.520], w: [0.930, 0.760], c: 'ease', tip: 0.22 },
    ],
    detail: { mirrors: true, exhaust: 2, rails: true, handles: true, plate: true },
  },
  hatch: {
    len: 4.15, wid: 1.775, hgt: 1.520, clearance: 0.155, belt: 0.635, tyre: 0.315, tyreW: 0.205,
    cab: [0.220, 0.735], axle: [0.185, 0.825], spokes: 5,
    zones: [
      { z: 'tail', t: 0.032, y: [0.840, 0.880], w: [0.87, 0.94], c: 'ease', tip: 0.09 },
      { z: 'backlight', t: 0.230, y: [0.880, 0.998], w: [0.94, 0.830], c: 'line' },
      { z: 'roof', t: 0.590, y: [0.998, 0.985], w: [0.830, 0.835], c: 'ease' },
      { z: 'windshield', t: 0.745, y: [0.985, 0.690], w: [0.835, 0.950], c: 'line' },
      { z: 'hood', t: 0.950, y: [0.690, 0.660], w: [0.950, 0.925], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.660, 0.510], w: [0.925, 0.740], c: 'ease', tip: 0.22 },
    ],
    detail: { mirrors: true, exhaust: 1, handles: true, plate: true },
  },
  van: {
    len: 5.85, wid: 2.06, hgt: 2.42, clearance: 0.215, belt: 0.560, tyre: 0.375, tyreW: 0.225,
    cab: [0.680, 0.880], axle: [0.155, 0.815], spokes: 6,
    zones: [
      { z: 'tail', t: 0.022, y: [0.968, 0.995], w: [0.94, 0.975], c: 'ease', tip: 0.05 },
      { z: 'roof', t: 0.760, y: [0.995, 0.985], w: [0.975, 0.960], c: 'ease' },
      { z: 'windshield', t: 0.885, y: [0.985, 0.640], w: [0.960, 0.955], c: 'line' },
      { z: 'hood', t: 0.965, y: [0.640, 0.610], w: [0.955, 0.930], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.610, 0.470], w: [0.930, 0.760], c: 'ease', tip: 0.20 },
    ],
    detail: { mirrors: true, boxy: true, plate: true, cargo: true },
  },
  pickup: {
    len: 5.45, wid: 2.00, hgt: 1.86, clearance: 0.225, belt: 0.600, tyre: 0.390, tyreW: 0.245,
    cab: [0.470, 0.775], axle: [0.170, 0.815], spokes: 6,
    zones: [
      { z: 'tail', t: 0.028, y: [0.606, 0.640], w: [0.90, 0.965], c: 'ease', tip: 0.07 },
      { z: 'deck', t: 0.400, y: [0.640, 0.645], w: [0.965, 0.970], c: 'ease' },
      { z: 'backlight', t: 0.470, y: [0.645, 0.995], w: [0.970, 0.900], c: 'line' },
      { z: 'roof', t: 0.660, y: [0.995, 0.990], w: [0.900, 0.900], c: 'ease' },
      { z: 'windshield', t: 0.790, y: [0.990, 0.700], w: [0.900, 0.955], c: 'line' },
      { z: 'hood', t: 0.958, y: [0.700, 0.672], w: [0.955, 0.930], c: 'ease' },
      { z: 'nose', t: 1.000, y: [0.672, 0.520], w: [0.930, 0.770], c: 'ease', tip: 0.20 },
    ],
    detail: { mirrors: true, exhaust: 1, plate: true, bed: true },
  },
  bus: {
    len: 12.2, wid: 2.60, hgt: 3.28, clearance: 0.245, belt: 0.545, tyre: 0.505, tyreW: 0.285,
    cab: [0.035, 0.965], axle: [0.135, 0.845], spokes: 8,
    zones: [
      { z: 'tail', t: 0.014, y: [0.982, 0.996], w: [0.965, 0.985], c: 'ease', tip: 0.03 },
      { z: 'roof', t: 0.952, y: [0.996, 0.992], w: [0.985, 0.975], c: 'ease' },
      { z: 'windshield', t: 0.984, y: [0.992, 0.760], w: [0.975, 0.965], c: 'line' },
      { z: 'nose', t: 1.000, y: [0.760, 0.520], w: [0.965, 0.800], c: 'ease', tip: 0.10 },
    ],
    detail: { mirrors: true, bus: true, plate: true },
  },
};

/* ------------------------------------------------------------- wheel arches -- */

/**
 * THE WHEEL ARCH IS THE SILHOUETTE.
 *
 * The loft's bottom edge is NOT a constant ride-height line. Over each axle it
 * swings up on an ellipse a little wider than the tyre, so roughly the lower half
 * of the wheel stands proud of the bodywork and the flank gets a real scallop cut
 * out of it. Every other detail on the car is optional next to this one: a body
 * whose lower edge runs flat from bumper to bumper buries the tyres inside the
 * hull, and the car reads as a wedge SLIDING along the road instead of rolling on
 * it — from every angle, at every distance, in every light.
 *
 * A ring decal pasted on the flank cannot do this job. It paints an arch on a slab
 * and leaves the outline untouched, so it vanishes the moment the camera is not
 * square to the side of the car (dead astern in the chase framing, for instance).
 * The opening has to exist in the geometry.
 *
 * `top` is tuned so ring()'s point 2 — the actual lower lip of the flank, which
 * sits `rise` above the bottom edge — exposes ~55% of the tyre's height, which is
 * what the reference sedans read at street distance. `span` is wider than the tyre
 * radius so there is daylight between rubber and lip at the mouth.
 */
function archTop(spec) { return spec.tyre * 0.88; }
function archSpan(spec) { return spec.tyre * 1.22; }

/**
 * Bottom-edge height of the hull at station `t`.
 * `k` is 0 on the rocker and 1 at the crown of an arch — it also flares the
 * underside out to meet the fender lip so the tyre is not shadowed by the sill.
 */
function underside(spec, t) {
  const top = archTop(spec);
  const a = archSpan(spec);
  let k = 0;
  for (const ax of spec.axle) {
    const dz = (t - ax) * spec.len;
    const q = Math.abs(dz) / a;
    if (q < 1) k = Math.max(k, Math.sqrt(1 - q * q));
  }
  return { y: spec.clearance + (top - spec.clearance) * k, k };
}

/* ---------------------------------------------------------------- stations --- */

/**
 * Station list for the loft.
 *
 * Break points are every zone edge (a HARD crease — the cowl, the roof rails, the
 * base of the backlight) plus the two cabin glass limits (a material change only)
 * and the three arch stations per axle (both mouths + the crown).
 * `hardAt[i]` marks stations where the patch builder must split vertices so
 * `computeVertexNormals()` cannot average a crease away.
 */
function buildStations(spec) {
  const zones = spec.zones;
  const key = (v) => +v.toFixed(6);
  const hardT = new Set(zones.map((z) => key(z.t)));
  const bps = [0, ...zones.map((z) => z.t)];
  for (const t of spec.cab) if (t > 0.002 && t < 0.998) bps.push(t);
  // Land stations exactly on each arch mouth and crown. At the default ~0.075 m
  // station spacing an arch that falls between samples comes out as a soft dimple
  // instead of a cut, and the mouth — where the ellipse is near-vertical — is
  // where the shape lives. The mouths are creases; the crown is not.
  const aFrac = archSpan(spec) / spec.len;
  for (const ax of spec.axle) {
    for (const t of [ax - aFrac, ax, ax + aFrac]) {
      if (!(t > 0.004 && t < 0.996)) continue;
      bps.push(t);
      if (t !== ax) hardT.add(key(t));
    }
  }
  const uniq = [...new Set(bps.map(key))].sort((a, b) => a - b);
  if (uniq[uniq.length - 1] < 0.999999) uniq.push(1);

  const zoneOf = (t) => {
    for (let i = 0; i < zones.length; i++) if (t <= zones[i].t + 1e-9) return i;
    return zones.length - 1;
  };

  const ts = [];
  for (let s = 0; s < uniq.length - 1; s++) {
    const a = uniq[s], b = uniq[s + 1];
    const steps = Math.max(1, Math.ceil((b - a) * 58));
    for (let k = 0; k < steps; k++) ts.push(a + (b - a) * (k / steps));
  }
  ts.push(1);

  const stations = [];
  const hardAt = [];
  for (const t of ts) {
    const zi = zoneOf(t);
    const zone = zones[zi];
    const zA = zi === 0 ? 0 : zones[zi - 1].t;
    stations.push(makeStation(spec, t, zone, zA, zone.t));
    hardAt.push(hardT.has(key(t)));
  }
  return { stations, hardAt };
}

/** Body half-width envelope, independent of the greenhouse. */
function bodyWidth(spec, t) {
  let w = 1 - 0.135 * smoothstep(0.17, 0.0, t) - 0.105 * smoothstep(0.85, 1.0, t);
  if (spec.detail && spec.detail.boxy) w = 1 - 0.05 * smoothstep(0.12, 0.0, t) - 0.06 * smoothstep(0.88, 1.0, t);
  if (spec.detail && spec.detail.bus) w = 1 - 0.03 * smoothstep(0.06, 0.0, t) - 0.05 * smoothstep(0.94, 1.0, t);
  return w;
}

function makeStation(spec, t, zone, zA, zB) {
  const u = clamp((t - zA) / Math.max(1e-6, zB - zA), 0, 1);
  const yTopFrac = hermite(u, zone.y[0], zone.y[1], zone.c);
  const wTopFrac = hermite(u, zone.w[0], zone.w[1], 'line');

  let bw = bodyWidth(spec, t);
  if (zone.tip) {
    // Round the very tip of the nose / tail in plan view.
    const local = zone.z === 'nose' ? u : 1 - u;
    bw *= Math.sqrt(Math.max(0.02, 1 - zone.tip * local * local));
  }

  const halfW = spec.wid * 0.5 * bw;
  const yTop = spec.hgt * yTopFrac;
  const und = underside(spec, t);
  const yB = und.y;
  const yBelt = Math.min(spec.hgt * spec.belt, yTop - 0.035);
  return {
    t,
    z: -spec.len * 0.5 + t * spec.len,
    yB,
    // Un-arched ride height. The flank's character line and shoulder are measured
    // from THIS, not from yB, so they stay dead level down the side of the car
    // instead of undulating over the arches.
    yFloor: spec.clearance,
    yBelt,
    yTop,
    // The sill tucks inboard between the wheels and flares back out to (nearly)
    // full width at the arch lip, so what you see beside a tyre is rubber, not
    // rocker.
    wB: halfW * (0.905 + 0.075 * und.k),
    wBelt: halfW,
    wTop: halfW * wTopFrac,
    zone: zone.z,
  };
}

/** 18 outline points, index 0 = bottom centre, 9 = top centre. */
function ring(st) {
  const g = Math.max(0.02, st.yTop - st.yBelt);
  const low = st.yFloor + (st.yBelt - st.yFloor) * 0.60;
  const shoulder = st.yBelt - Math.min(0.055, (st.yBelt - st.yFloor) * 0.22);
  const wGlassMid = Math.min(st.wTop * 1.04, st.wBelt * 0.998);
  // Roofs, bonnets and boot lids are crowned a couple of centimetres — dead flat
  // top surfaces are the single loudest "this is a toy" tell at street distance.
  const crown = Math.min(0.030, st.wTop * 0.055);
  // Height of the flank's lower lip above the bottom edge. Capped so a tall van
  // or bus does not open an arch you could stand in.
  const rise = Math.min(0.14, (st.yBelt - st.yFloor) * 0.17);
  const r = [
    [0, st.yB],
    [st.wB * 0.60, st.yB * 0.965],
    [st.wB, st.yB + rise],
    [st.wBelt * 0.972, low],
    [st.wBelt, shoulder],
    [st.wBelt * 0.982, st.yBelt],
    [wGlassMid, st.yBelt + g * 0.52],
    [st.wTop, st.yTop - g * 0.13 - crown],
    [st.wTop * 0.70, st.yTop - crown * 0.42],
    [0, st.yTop],
  ];
  for (let i = 8; i >= 1; i--) r.push([-r[i][0], r[i][1]]);
  return r; // length 18
}

/* --------------------------------------------------------- material mapping -- */

const STRIPS = [
  [16, 17, 0, 1, 2],   // underside (wraps through bottom centre)
  [2, 3, 4, 5],        // right flank, rocker -> beltline
  [5, 6, 7],           // right glass band
  [7, 8, 9, 10, 11],   // roof / windscreen / backlight span
  [11, 12, 13],        // left glass band
  [13, 14, 15, 16],    // left flank
];

function segMaterial(j, st, spec) {
  if (j <= 1 || j >= 16) return 'trim';
  if (j === 2 || j === 3 || j === 4 || j === 13 || j === 14 || j === 15) return 'paint';
  if (j === 7 || j === 10) return 'paint';
  const glassy = st.yTop - st.yBelt > 0.13;
  if (j === 5 || j === 6 || j === 11 || j === 12) {
    return glassy && st.t > spec.cab[0] + 1e-9 && st.t < spec.cab[1] + 1e-9 ? 'glass' : 'paint';
  }
  // j === 8 || 9 : the top span.
  return st.zone === 'windshield' || st.zone === 'backlight' ? 'glass' : 'paint';
}

/* -------------------------------------------------------------- hull build --- */

function buildHull(gb, spec) {
  const { stations, hardAt } = buildStations(spec);
  const rings = stations.map(ring);
  const N = stations.length;

  for (const strip of STRIPS) {
    const nSeg = strip.length - 1;
    // Material of quad-row i (stations i -> i+1) for each segment of this strip.
    const mats = [];
    for (let s = 0; s < nSeg; s++) {
      const row = [];
      for (let i = 0; i < N - 1; i++) row.push(segMaterial(strip[s], stations[i + 1], spec));
      mats.push(row);
    }
    // Merge adjacent segments whose whole material row matches, then split along
    // stations wherever the material changes or a crease is marked.
    let s0 = 0;
    while (s0 < nSeg) {
      let s1 = s0;
      while (s1 + 1 < nSeg && mats[s1 + 1].every((m, i) => m === mats[s0][i])) s1++;
      let i0 = 0;
      while (i0 < N - 1) {
        let i1 = i0;
        while (i1 + 1 < N - 1 && mats[s0][i1 + 1] === mats[s0][i0] && !hardAt[i1 + 1]) i1++;
        const rows = i1 - i0 + 2;
        const cols = s1 - s0 + 2;
        const patch = gridPatch(rows, cols, (r, c) => {
          const st = stations[i0 + r];
          const p = rings[i0 + r][strip[s0 + c]];
          return [p[0], p[1], st.z];
        });
        gb.add(patch, mats[s0][i0]);
        patch.dispose();
        i0 = i1 + 1;
      }
      s0 = s1 + 1;
    }
  }

  // End caps. Built as concentric rings around a domed centre rather than a flat
  // fan: the rear panel is the single biggest area the chase camera looks at, and
  // a dead-flat cap has ONE normal, so it renders as a solid black rectangle with
  // no gradient at all. A few centimetres of crown gives it shading.
  const RINGS = 3;
  for (const end of [0, N - 1]) {
    const st = stations[end];
    const r = rings[end];
    const dir = end === 0 ? -1 : 1;
    const cy = r.reduce((a, p) => a + p[1], 0) / r.length;
    const halfW = Math.max(...r.map((p) => p[0]));
    const crown = Math.min(dir < 0 ? 0.075 : 0.13, halfW * 0.13);
    const pos = [0, cy, st.z + dir * crown];
    const idx = [];
    for (let k = 1; k <= RINGS; k++) {
      const s = k / RINGS;
      const zk = st.z + dir * crown * (1 - s * s);
      for (let i = 0; i < 18; i++) {
        pos.push(r[i][0] * s, cy + (r[i][1] - cy) * s, k === RINGS ? st.z : zk);
      }
    }
    const ringBase = (k) => 1 + (k - 1) * 18;
    for (let i = 0; i < 18; i++) {
      const a = ringBase(1) + i, b = ringBase(1) + ((i + 1) % 18);
      if (dir < 0) idx.push(0, b, a); else idx.push(0, a, b);
    }
    for (let k = 1; k < RINGS; k++) {
      for (let i = 0; i < 18; i++) {
        const a = ringBase(k) + i, b = ringBase(k) + ((i + 1) % 18);
        const c = ringBase(k + 1) + i, d = ringBase(k + 1) + ((i + 1) % 18);
        if (dir < 0) idx.push(a, b, c, b, d, c);
        else idx.push(a, c, b, b, c, d);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(new Float32Array((pos.length / 3) * 2), 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    gb.add(g, 'paint');
    g.dispose();
  }

  return stations;
}

/* --------------------------------------------------------------- details ----- */

const M = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const V = new THREE.Vector3();
const S = new THREE.Vector3();

function place(x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  Q.setFromEuler(new THREE.Euler(rx, ry, rz));
  return M.compose(V.set(x, y, z), Q, S.set(sx, sy, sz)).clone();
}

/** Slab used for bumpers, lamps, grilles, mirror shells. */
function slab(w, h, d) {
  return new THREE.BoxGeometry(w, h, d, 1, 1, 1);
}

function stationAt(stations, t) {
  let best = stations[0];
  for (const st of stations) if (Math.abs(st.t - t) < Math.abs(best.t - t)) best = st;
  return best;
}

function addDetails(gb, spec, stations, opts) {
  const d = spec.detail || {};
  const L = spec.len, W = spec.wid, H = spec.hgt;
  const rear = stationAt(stations, 0.022);
  const front = stationAt(stations, 0.978);
  const belt = spec.belt * H;
  const lamps = { tail: [], head: [] };

  /* ---- rear fascia --------------------------------------------------- */
  const tlY = rear.yBelt * (spec.detail.bus ? 0.42 : 0.80);
  const tlX = rear.wBelt - (d.bus ? 0.34 : 0.26);
  const tlW = d.bus ? 0.30 : Math.min(0.48, rear.wBelt * 0.52);
  const tlH = d.bus ? 0.20 : 0.155;
  for (const s of [-1, 1]) {
    gb.add(slab(tlW, tlH, 0.11), 'tail', place(s * tlX, tlY, -L / 2 + 0.045));
    // dark surround so the lamp reads as a unit, not a floating red sticker
    gb.add(slab(tlW + 0.055, tlH + 0.055, 0.07), 'trim', place(s * tlX, tlY, -L / 2 + 0.028));
    lamps.tail.push({ x: s * tlX, y: tlY, z: -L / 2 - 0.01, w: tlW });
  }
  // Rear bumper: a dark plastic valance under a body-coloured cap, with a shut
  // line between them. Without the shut line the whole tail is one black mass
  // and the car loses 0.6m of readable height at chase distance.
  gb.add(slab(rear.wBelt * 1.80, 0.26, 0.34), 'trim', place(0, spec.clearance + 0.15, -L / 2 + 0.16));
  gb.add(slab(rear.wBelt * 1.86, 0.030, 0.05), 'trim', place(0, spec.clearance + 0.30, -L / 2 - 0.004));
  // rear reflector strip + diffuser slats
  gb.add(slab(rear.wBelt * 1.05, 0.035, 0.03), 'tail', place(0, spec.clearance + 0.075, -L / 2 + 0.01));
  if (!d.bus && !d.cargo) {
    for (let i = -1; i <= 1; i++) {
      gb.add(slab(0.035, 0.13, 0.14), 'trim', place(i * 0.20, spec.clearance + 0.09, -L / 2 + 0.06));
    }
  }

  if (d.plate) {
    const py = spec.clearance + (d.bus ? 0.30 : 0.44);
    gb.add(new THREE.PlaneGeometry(0.40, 0.205), 'plate', place(0, py, -L / 2 - 0.016, 0, Math.PI, 0));
    gb.add(slab(0.45, 0.25, 0.03), 'trim', place(0, py, -L / 2 + 0.008));
  }
  if (d.exhaust) {
    const n = d.exhaust;
    for (let i = 0; i < n; i++) {
      const x = n === 1 ? rear.wBelt * 0.55 : (i === 0 ? -1 : 1) * rear.wBelt * 0.52;
      const cyl = new THREE.CylinderGeometry(0.048, 0.052, 0.16, 10, 1, false);
      gb.add(cyl, 'chrome', place(x, spec.clearance + 0.075, -L / 2 - 0.03, Math.PI / 2, 0, 0));
      cyl.dispose();
    }
  }
  if (d.spoiler) {
    // A lip, not a shelf: a tall wing turns the boot lid into a stepped plateau
    // that reads as two flat plates from behind.
    const st = stationAt(stations, 0.13);
    gb.add(slab(st.wBelt * 1.82, 0.035, 0.16), 'paint', place(0, st.yTop + 0.014, st.z, -0.16, 0, 0));
  }
  // high-mount stop lamp at the base of the backlight
  let blT = null;
  { let a = 0; for (const z of spec.zones) { if (z.z === 'backlight') { blT = a; break; } a = z.t; } }
  if (blT !== null) {
    // Sunk into the boot lid so only its rear-facing sliver shows; sat on top it
    // reads as a painted red stripe down the middle of the car.
    const bl = stationAt(stations, blT + 0.004);
    gb.add(slab(0.34, 0.05, 0.05), 'tail', place(0, bl.yTop - 0.012, bl.z - 0.01));
  }

  /* ---- front fascia -------------------------------------------------- */
  const hlY = front.yBelt * (d.bus ? 0.36 : 0.86);
  const hlX = front.wBelt - 0.26;
  const hlW = Math.min(0.46, front.wBelt * 0.5);
  for (const s of [-1, 1]) {
    gb.add(slab(hlW, 0.16, 0.10), 'head', place(s * hlX, hlY, L / 2 - 0.05));
    gb.add(slab(hlW + 0.05, 0.21, 0.06), 'trim', place(s * hlX, hlY, L / 2 - 0.075));
    lamps.head.push({ x: s * hlX, y: hlY, z: L / 2 + 0.01, w: hlW });
  }
  gb.add(slab(front.wBelt * 1.0, 0.20, 0.05), 'trim', place(0, front.yBelt * 0.72, L / 2 - 0.01));
  gb.add(slab(front.wBelt * 1.02, 0.045, 0.02), 'chrome', place(0, front.yBelt * 0.72 + 0.075, L / 2 + 0.008));
  gb.add(slab(front.wBelt * 1.72, 0.30, 0.32), 'trim', place(0, spec.clearance + 0.16, L / 2 - 0.15));
  gb.add(slab(front.wBelt * 1.30, 0.16, 0.05), 'trim', place(0, spec.clearance + 0.12, L / 2 - 0.005));
  if (d.plate) {
    gb.add(new THREE.PlaneGeometry(0.34, 0.175), 'plate', place(0, spec.clearance + 0.34, L / 2 + 0.012));
  }

  /* ---- wheel wells ----------------------------------------------------- */
  // The arch itself is cut into the loft (see `underside`) — there is no decal
  // here any more. A flat ring pasted on the flank left the outline untouched and
  // disappeared entirely from behind, which is exactly the angle the chase camera
  // spends its whole life at. All that is left is the dark backing disc that stops
  // the opening from reading as a hole into a hollow shell.
  const wheels = wheelSlots(spec, stations);
  for (const w of wheels) {
    const sx = Math.sign(w.x);
    const well = new THREE.CircleGeometry(w.r * 1.02, 18);
    gb.add(well, 'trim', place(w.x - sx * 0.085, w.y, w.z, 0, sx > 0 ? Math.PI / 2 : -Math.PI / 2, 0));
    well.dispose();
  }

  /* ---- mirrors, handles, antenna -------------------------------------- */
  if (d.mirrors) {
    const mt = Math.min(0.96, spec.cab[1] - 0.035);
    const st = stationAt(stations, mt);
    for (const s of [-1, 1]) {
      gb.add(slab(0.06, 0.045, 0.10), 'trim', place(s * (st.wBelt + 0.045), st.yBelt + 0.055, st.z - 0.02));
      gb.add(slab(0.075, 0.105, 0.17), 'paint', place(s * (st.wBelt + 0.115), st.yBelt + 0.075, st.z - 0.03, 0, 0, s * 0.10));
      gb.add(new THREE.PlaneGeometry(0.135, 0.085), 'glass',
        place(s * (st.wBelt + 0.152), st.yBelt + 0.075, st.z - 0.03, 0, s * (Math.PI / 2 + 0.18), 0));
    }
  }
  if (d.handles) {
    const c0 = spec.cab[0], c1 = spec.cab[1];
    const hs = [c0 + (c1 - c0) * 0.30, c0 + (c1 - c0) * 0.68];
    for (const t of hs) {
      const st = stationAt(stations, t);
      for (const s of [-1, 1]) {
        gb.add(slab(0.035, 0.032, 0.15), 'chrome', place(s * (st.wBelt + 0.012), st.yBelt - 0.085, st.z));
      }
    }
  }
  if (d.antenna) {
    const st = stationAt(stations, spec.cab[0] + 0.045);
    gb.add(slab(0.045, 0.055, 0.16), 'trim', place(0, st.yTop + 0.028, st.z, 0.15, 0, 0));
  }
  if (d.rails) {
    const a = stationAt(stations, 0.24), b = stationAt(stations, 0.72);
    for (const s of [-1, 1]) {
      gb.add(slab(0.045, 0.045, b.z - a.z), 'trim', place(s * a.wTop * 0.86, (a.yTop + b.yTop) / 2 + 0.035, (a.z + b.z) / 2));
    }
  }
  if (d.bed) {
    // pickup bed walls + tailgate lip
    const a = stationAt(stations, 0.06), b = stationAt(stations, 0.44);
    for (const s of [-1, 1]) {
      gb.add(slab(0.07, 0.10, b.z - a.z), 'paint', place(s * (a.wBelt - 0.03), a.yTop + 0.02, (a.z + b.z) / 2));
    }
    gb.add(slab(a.wBelt * 1.9, 0.10, 0.08), 'paint', place(0, a.yTop + 0.02, a.z - 0.02));
  }
  if (d.cargo) {
    // van roof vent + rear door split line
    gb.add(slab(0.55, 0.09, 0.9), 'trim', place(0, spec.hgt - 0.02, -L * 0.18));
    gb.add(slab(0.02, rear.yBelt * 1.05, 0.02), 'trim', place(0, rear.yBelt * 0.72, -L / 2 - 0.008));
  }
  if (d.bus) {
    // roof HVAC pods, destination sign, Muni-ish stripe, trolley poles
    gb.add(slab(1.5, 0.24, 3.2), 'trim', place(0, H + 0.10, L * 0.10));
    gb.add(slab(1.4, 0.30, 0.05), 'accent', place(0, front.yTop - 0.30, L / 2 - 0.02));
    for (const s of [-1, 1]) {
      gb.add(slab(0.06, 0.17, L * 0.88), 'accent', place(s * (rear.wBelt + 0.004), belt * 0.62, -L * 0.02));
    }
    const pole = new THREE.CylinderGeometry(0.035, 0.045, 4.4, 6);
    for (const s of [-1, 1]) {
      gb.add(pole, 'trim', place(s * 0.34, H + 1.6, -L * 0.34 - 1.5, -0.42, 0, 0));
    }
    pole.dispose();
    gb.add(slab(1.3, 0.5, 0.10), 'trim', place(0, H + 0.30, -L / 2 + 0.14));
  }

  return { wheels, lamps };
}

/* ----------------------------------------------------------------- wheels ---- */

export function wheelSlots(spec, stations) {
  const out = [];
  for (const [i, t] of spec.axle.entries()) {
    const st = stationAt(stations, t);
    // Proud of the flank, not tucked behind it: dead astern the tyre has to be the
    // widest thing at the bottom of the car (ref 04) or it contributes nothing to
    // the silhouette. `buildStations` puts a station exactly on the axle, so
    // `st.wBelt` here is the real fender width over the wheel.
    const x = Math.max(0.35, st.wBelt - spec.tyreW * 0.5 + 0.034);
    for (const s of [-1, 1]) {
      out.push({ x: s * x, y: spec.tyre, z: st.z, r: spec.tyre, w: spec.tyreW, front: i === 1 });
    }
  }
  return out;
}

/* ------------------------------------------------------------------ public --- */

const geomCache = new Map();

/** Build (and memoise) the merged single-mesh geometry for an archetype. */
export function bodyGeometry(key) {
  if (geomCache.has(key)) return geomCache.get(key);
  const spec = ARCHETYPES[key];
  if (!spec) throw new Error(`unknown vehicle archetype "${key}"`);
  const gb = new GeoBuilder();
  const stations = buildHull(gb, spec);
  const { wheels, lamps } = addDetails(gb, spec, stations);
  const geometry = gb.build();
  const res = { geometry, wheels, lamps, spec, stations };
  geomCache.set(key, res);
  return res;
}

/** Shared tyre + rim geometry, sized for radius 1 / width 1 so instances scale. */
export function wheelGeometries() {
  if (geomCache.has('__wheel')) return geomCache.get('__wheel');
  const tyre = new THREE.CylinderGeometry(1, 1, 1, 22, 1, false);
  tyre.rotateZ(Math.PI / 2);
  // Slight sidewall crown so the tyre is not a perfect cylinder.
  const p = tyre.getAttribute('position');
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const r = Math.hypot(y, z);
    if (r > 0.6) {
      const bulge = 1 + 0.045 * (1 - Math.min(1, Math.abs(x) / 0.5) ** 2);
      p.setY(i, y * bulge); p.setZ(i, z * bulge);
    }
  }
  tyre.computeVertexNormals();
  const rim = new THREE.CircleGeometry(0.995, 26);
  rim.rotateY(Math.PI / 2);
  const res = { tyre, rim };
  geomCache.set('__wheel', res);
  return res;
}
