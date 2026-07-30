/**
 * 60-actors / loft.js — procedural skinned-mesh builder.
 *
 * Everything a human body needs here is a stack of super-elliptical cross
 * sections swept along one of the world axes. That is enough to describe a
 * torso, a limb, a skull, a shoe — and because every ring carries its own bone
 * weights, the result binds straight onto a Skeleton with no rigging tools.
 *
 * No imported assets: this file only emits typed arrays.
 */

const TAU = Math.PI * 2;

/**
 * Super-ellipse: n = 2 is a plain ellipse, n > 2 squares off the corners
 * (a torso reads as a rounded box, a sneaker sole reads flat).
 */
function superEllipse(theta, n) {
  const c = Math.cos(theta);
  const s = Math.sin(theta);
  if (n === 2) return [c, s];
  const e = 2 / n;
  return [
    Math.sign(c) * Math.pow(Math.abs(c), e),
    Math.sign(s) * Math.pow(Math.abs(s), e),
  ];
}

/** axis -> (ringA, ringB, along) => [x, y, z] */
const AXIS_MAP = {
  y: (a, b, t) => [a, t, b],
  z: (a, b, t) => [a, b, t],
  x: (a, b, t) => [t, b, a],
};

export class SkinBuilder {
  constructor() {
    this.pos = [];
    this.uv = [];
    this.skinIndex = [];
    this.skinWeight = [];
    this.color = [];
    this.index = [];
    this.seams = []; // [aIndex, bIndex] pairs to weld normals across the UV seam
  }

  get vertexCount() { return this.pos.length / 3; }

  /**
   * Sweep a chain of rings.
   *
   * ring = {
   *   at:    coordinate along `axis`
   *   c:     [p, q]  ring-plane centre           (axis 'y' -> [x, z])
   *   r:     [a, b]  ring-plane radii
   *   n:     super-ellipse exponent (default 2)
   *   w:     [[boneIndex, weight], ...] (up to 4)
   *   shade: baked AO multiplier, default 1. May be a (theta) => number so a
   *          contact term can hug one side of a tube (armpit) instead of
   *          darkening the whole ring.
   *   warp:  optional (theta) => [dp, dq, dAlong] displacement
   * }
   *
   * NOTE ON HARD EDGES: build() runs computeVertexNormals over the whole buffer
   * and rings inside one addLoft share vertices, so every ring boundary inside a
   * single loft is smoothed. A garment edge that must read as an EDGE — a hem, a
   * cuff, a collar lip — therefore has to be its own addLoft whose first ring is
   * positionally identical to the last ring of the piece it continues (same at,
   * c, r, n, radial, warp). Identical positions = no crack; independent normals
   * = a real crease.
   */
  addLoft({
    axis = 'y', rings, radial = 16, capStart = false, capEnd = false,
    uvRect = [0, 0, 1, 1], vFlip = false,
  }) {
    const place = AXIS_MAP[axis];
    const base = this.vertexCount;
    const cols = radial + 1; // duplicate the seam column so u wraps 0 -> 1

    // v runs with cumulative distance so texture stretch follows real length.
    const dist = [0];
    for (let i = 1; i < rings.length; i++) {
      dist.push(dist[i - 1] + Math.abs(rings[i].at - rings[i - 1].at) + 1e-5);
    }
    const total = dist[dist.length - 1] || 1;

    const [u0, v0, u1, v1] = uvRect;

    for (let i = 0; i < rings.length; i++) {
      const ring = rings[i];
      const n = ring.n ?? 2;
      const shade = ring.shade ?? 1;
      let vt = dist[i] / total;
      if (vFlip) vt = 1 - vt;
      for (let j = 0; j < cols; j++) {
        const theta = (j / radial) * TAU;
        const [ca, cb] = superEllipse(theta, n);
        let p = ring.c[0] + ca * ring.r[0];
        let q = ring.c[1] + cb * ring.r[1];
        let along = ring.at;
        if (ring.warp) {
          const d = ring.warp(theta, vt);
          p += d[0]; q += d[1]; along += d[2] || 0;
        }
        const xyz = place(p, q, along);
        this.pos.push(xyz[0], xyz[1], xyz[2]);
        this.uv.push(u0 + (u1 - u0) * (j / radial), v0 + (v1 - v0) * vt);
        this._pushWeights(ring.w);
        // Cheap directional AO: rings can darken, plus a touch of crease dark on
        // the inner (body-facing) side of limbs.
        this.color.push(shade, shade, shade);
      }
      this.seams.push([base + i * cols, base + i * cols + radial]);
    }

    for (let i = 0; i < rings.length - 1; i++) {
      for (let j = 0; j < radial; j++) {
        const a = base + i * cols + j;
        const b = a + 1;
        const c = a + cols;
        const d = c + 1;
        this.index.push(a, c, b, b, c, d);
      }
    }

    if (capStart) this._cap(rings[0], axis, base, cols, radial, true);
    if (capEnd) {
      const last = rings.length - 1;
      this._cap(rings[last], axis, base + last * cols, cols, radial, false);
    }
  }

  _cap(ring, axis, ringBase, cols, radial, front) {
    const place = AXIS_MAP[axis];
    const centre = place(ring.c[0], ring.c[1], ring.at);
    const idx = this.vertexCount;
    this.pos.push(centre[0], centre[1], centre[2]);
    this.uv.push(0.5, 0.5);
    this._pushWeights(ring.w);
    const shade = (ring.shade ?? 1) * 0.72;
    this.color.push(shade, shade, shade);
    for (let j = 0; j < radial; j++) {
      const a = ringBase + j;
      const b = ringBase + j + 1;
      if (front) this.index.push(idx, a, b);
      else this.index.push(idx, b, a);
    }
  }

  _pushWeights(w) {
    const out = [0, 0, 0, 0];
    const wi = [0, 0, 0, 0];
    let sum = 0;
    for (let k = 0; k < 4; k++) {
      if (w && w[k]) { wi[k] = w[k][0]; out[k] = Math.max(0, w[k][1]); sum += out[k]; }
    }
    if (sum <= 1e-6) { wi[0] = w && w[0] ? w[0][0] : 0; out[0] = 1; sum = 1; }
    for (let k = 0; k < 4; k++) out[k] /= sum;
    this.skinIndex.push(wi[0], wi[1], wi[2], wi[3]);
    this.skinWeight.push(out[0], out[1], out[2], out[3]);
  }

  build(THREE, { smoothSeams = true, aoFromNormals = 0.26 } = {}) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(this.skinIndex, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(this.skinWeight, 4));
    g.setIndex(this.index);
    g.computeVertexNormals();

    if (smoothSeams) {
      const nrm = g.attributes.normal;
      for (const [a, b] of this.seams) {
        const nx = (nrm.getX(a) + nrm.getX(b)) * 0.5;
        const ny = (nrm.getY(a) + nrm.getY(b)) * 0.5;
        const nz = (nrm.getZ(a) + nrm.getZ(b)) * 0.5;
        const l = Math.hypot(nx, ny, nz) || 1;
        nrm.setXYZ(a, nx / l, ny / l, nz / l);
        nrm.setXYZ(b, nx / l, ny / l, nz / l);
      }
      nrm.needsUpdate = true;
    }

    // Bake a soft downward-occlusion term into the vertex colour: surfaces that
    // face the ground pick up less sky, which is most of what sells cloth volume.
    const cols = this.color.slice();
    if (aoFromNormals > 0) {
      const nrm = g.attributes.normal;
      for (let i = 0; i < cols.length / 3; i++) {
        const up = nrm.getY(i) * 0.5 + 0.5;          // 1 = faces sky, 0 = faces ground
        const m = Math.max(0.55, 1 - aoFromNormals * (1 - up));
        cols[i * 3] *= m; cols[i * 3 + 1] *= m; cols[i * 3 + 2] *= m;
      }
    }
    g.setAttribute('color', new THREE.Float32BufferAttribute(cols, 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Linear ramp helper used all over the body profiles. */
export function lerp(a, b, t) { return a + (b - a) * t; }

/** Smooth 0..1 blend used for bone weight cross-fades around a joint. */
export function blend(v, joint, half) {
  const t = (v - (joint - half)) / (2 * half);
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}
