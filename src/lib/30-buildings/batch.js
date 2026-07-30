/**
 * 30-buildings / batch — a tiny retained-mode geometry accumulator.
 *
 * Everything a building emits goes into one of a handful of named batches (one
 * per material). Each batch is flushed to a single indexed BufferGeometry at the
 * end, so the whole built edge of the city is ~10 draw calls.
 *
 * Every batch carries position / normal / uv / color so merged geometry has a
 * consistent attribute set. `color` is the per-vertex tint that lets one grey
 * stucco tile serve forty differently painted Victorians.
 *
 * A transform stack (`push`/`pop`) lets a building be authored in a convenient
 * local frame: +Z points OUT of the front facade toward the street, +X runs
 * along the frontage, y = 0 is the finished floor level.
 *
 * UV scale `s` may be a number (isotropic, metres per tile) or [sx, sy].
 */

const SX = (s) => (Array.isArray(s) ? s[0] : s);
const SY = (s) => (Array.isArray(s) ? s[1] : s);

export class Builder {
  constructor(THREE) {
    this.THREE = THREE;
    this.batches = new Map();
    this._m = new THREE.Matrix4();
    this._nm = new THREE.Matrix3();
    this._stack = [];
    this._v = new THREE.Vector3();
    this._n = new THREE.Vector3();
    this._a = new THREE.Vector3();
    this._b = new THREE.Vector3();
  }

  batch(key) {
    let b = this.batches.get(key);
    if (!b) {
      b = { pos: [], nor: [], uv: [], col: [], idx: [], n: 0 };
      this.batches.set(key, b);
    }
    return b;
  }

  /**
   * World-space direction of a local basis axis under the current transform.
   * i = 0 -> local +X, 1 -> +Y, 2 -> +Z. Used by the facade grammar to work out
   * which side of an opening the sun is on without every caller having to plumb
   * its own orientation down through six layers of options objects.
   */
  localAxis(i) {
    const e = this._m.elements, o = i * 4;
    const x = e[o], y = e[o + 1], z = e[o + 2];
    const l = Math.hypot(x, y, z) || 1;
    return [x / l, y / l, z / l];
  }

  push(mat4) {
    this._stack.push(this._m.clone());
    this._m.multiply(mat4);
    this._nm.getNormalMatrix(this._m);
    return this;
  }

  pop() {
    this._m.copy(this._stack.pop());
    this._nm.getNormalMatrix(this._m);
    return this;
  }

  /** Run fn() with an extra local matrix applied. */
  with(mat4, fn) {
    this.push(mat4);
    try { fn(); } finally { this.pop(); }
    return this;
  }

  /**
   * Quad from four local points, counter-clockwise seen from the front.
   * p  = [ax,ay,az, bx,by,bz, cx,cy,cz, dx,dy,dz]
   * uv = [au,av, bu,bv, cu,cv, du,dv]
   * col = [r,g,b] for a flat quad, or 12 floats (one rgb per corner, same
   *       winding as p) for a graded one — used for the wet/kicked base band.
   */
  quad(key, p, uv, col) {
    const B = this.batch(key);
    const m = this._m, nm = this._nm;
    const v = this._v, a = this._a, b = this._b, n = this._n;

    a.set(p[3] - p[0], p[4] - p[1], p[5] - p[2]);
    b.set(p[9] - p[0], p[10] - p[1], p[11] - p[2]);
    n.crossVectors(a, b).applyMatrix3(nm);
    if (n.lengthSq() > 1e-12) n.normalize(); else n.set(0, 1, 0);

    const base = B.n;
    const graded = col.length >= 12;
    for (let i = 0; i < 4; i++) {
      v.set(p[i * 3], p[i * 3 + 1], p[i * 3 + 2]).applyMatrix4(m);
      B.pos.push(v.x, v.y, v.z);
      B.nor.push(n.x, n.y, n.z);
      B.uv.push(uv[i * 2], uv[i * 2 + 1]);
      const o = graded ? i * 3 : 0;
      B.col.push(col[o], col[o + 1], col[o + 2]);
    }
    B.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    B.n += 4;
    return this;
  }

  /**
   * Same quad, wound the other way round. Reverses points, UVs *and* per-corner
   * colours together — reversing only the points mirrors the texture and, on a
   * graded quad, puts the dark end at the wrong corner.
   */
  quadBack(key, p, uv, col) {
    const rp = [p[9], p[10], p[11], p[6], p[7], p[8], p[3], p[4], p[5], p[0], p[1], p[2]];
    const ruv = [uv[6], uv[7], uv[4], uv[5], uv[2], uv[3], uv[0], uv[1]];
    const rc = col.length >= 12
      ? [col[9], col[10], col[11], col[6], col[7], col[8], col[3], col[4], col[5], col[0], col[1], col[2]]
      : col;
    return this.quad(key, rp, ruv, rc);
  }

  /**
   * Axis-aligned rectangle in the local XY plane at depth z, facing +Z.
   * UVs are world-scaled: u = (x + uo)/sx, v = (y + vo)/sy.
   */
  rect(key, x0, y0, x1, y1, z, col, s = 1, uo = 0, vo = 0) {
    const sx = SX(s), sy = SY(s);
    return this.quad(key,
      [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z],
      [(x0 + uo) / sx, (y0 + vo) / sy, (x1 + uo) / sx, (y0 + vo) / sy,
       (x1 + uo) / sx, (y1 + vo) / sy, (x0 + uo) / sx, (y1 + vo) / sy],
      col);
  }

  /** Same, but facing -Z (back walls of recesses). */
  rectBack(key, x0, y0, x1, y1, z, col, s = 1, uo = 0, vo = 0) {
    const sx = SX(s), sy = SY(s);
    return this.quad(key,
      [x1, y0, z, x0, y0, z, x0, y1, z, x1, y1, z],
      [(x1 + uo) / sx, (y0 + vo) / sy, (x0 + uo) / sx, (y0 + vo) / sy,
       (x0 + uo) / sx, (y1 + vo) / sy, (x1 + uo) / sx, (y1 + vo) / sy],
      col);
  }

  /** Explicit-UV rectangle facing +Z (used for the sign atlas). */
  rectUV(key, x0, y0, x1, y1, z, col, u0, v0, u1, v1) {
    return this.quad(key,
      [x0, y0, z, x1, y0, z, x1, y1, z, x0, y1, z],
      [u0, v0, u1, v0, u1, v1, u0, v1],
      col);
  }

  /**
   * Axis-aligned box in local space. `faces` is a bitmask:
   *   1 +Z  2 -Z  4 +X  8 -X  16 +Y  32 -Y
   */
  box(key, x0, y0, z0, x1, y1, z1, col, s = 1, faces = 63, uo = 0, vo = 0) {
    const sx = SX(s), sy = SY(s);
    if (faces & 1) this.quad(key,
      [x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1],
      uvRect((x0 + uo) / sx, (y0 + vo) / sy, (x1 + uo) / sx, (y1 + vo) / sy), col);
    if (faces & 2) this.quad(key,
      [x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0],
      uvRect((-x1 + uo) / sx, (y0 + vo) / sy, (-x0 + uo) / sx, (y1 + vo) / sy), col);
    if (faces & 4) this.quad(key,
      [x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1],
      uvRect((-z1 + uo) / sx, (y0 + vo) / sy, (-z0 + uo) / sx, (y1 + vo) / sy), col);
    if (faces & 8) this.quad(key,
      [x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0],
      uvRect((z0 + uo) / sx, (y0 + vo) / sy, (z1 + uo) / sx, (y1 + vo) / sy), col);
    if (faces & 16) this.quad(key,
      [x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0],
      uvRect(x0 / sx, -z1 / sy, x1 / sx, -z0 / sy), col);
    if (faces & 32) this.quad(key,
      [x0, y0, z0, x1, y0, z0, x1, y0, z1, x0, y0, z1],
      uvRect(x0 / sx, z0 / sy, x1 / sx, z1 / sy), col);
    return this;
  }

  /**
   * Extrude an open polyline (local XZ) between y0 and y1. Walking direction d
   * yields an outward normal of (-dz, 0, dx).
   */
  extrudeSides(key, pts, y0, y1, col, s = 1, uOff = 0) {
    const sx = SX(s), sy = SY(s);
    let u = uOff;
    for (let i = 0; i < pts.length - 1; i++) {
      const ax = pts[i][0], az = pts[i][1];
      const bx = pts[i + 1][0], bz = pts[i + 1][1];
      const len = Math.hypot(bx - ax, bz - az);
      this.quad(key,
        [ax, y0, az, bx, y0, bz, bx, y1, bz, ax, y1, az],
        [u / sx, y0 / sy, (u + len) / sx, y0 / sy, (u + len) / sx, y1 / sy, u / sx, y1 / sy],
        col);
      u += len;
    }
    return u;
  }

  /** Convex polygon cap (local XZ) at height y. dir = +1 up, -1 down. */
  capPoly(key, pts, y, col, s = 1, dir = 1) {
    const B = this.batch(key);
    const m = this._m, nm = this._nm, v = this._v, n = this._n;
    const sx = SX(s), sy = SY(s);
    n.set(0, dir, 0).applyMatrix3(nm).normalize();
    const list = dir > 0 ? pts : pts.slice().reverse();
    const base = B.n;
    for (let i = 0; i < list.length; i++) {
      v.set(list[i][0], y, list[i][1]).applyMatrix4(m);
      B.pos.push(v.x, v.y, v.z);
      B.nor.push(n.x, n.y, n.z);
      B.uv.push(list[i][0] / sx, (-dir * list[i][1]) / sy);
      B.col.push(col[0], col[1], col[2]);
    }
    for (let i = 1; i < list.length - 1; i++) B.idx.push(base, base + i, base + i + 1);
    B.n += list.length;
    return this;
  }

  build(key) {
    const B = this.batches.get(key);
    if (!B || B.n === 0) return null;
    const THREE = this.THREE;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(B.pos), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(B.nor), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(B.uv), 2));
    g.setAttribute('color', new THREE.BufferAttribute(new Float32Array(B.col), 3));
    const IdxArray = B.n > 65535 ? Uint32Array : Uint16Array;
    g.setIndex(new THREE.BufferAttribute(new IdxArray(B.idx), 1));
    g.computeBoundingSphere();
    return g;
  }

  keys() { return [...this.batches.keys()]; }

  triangles() {
    let t = 0;
    for (const b of this.batches.values()) t += b.idx.length / 3;
    return t;
  }
}

function uvRect(u0, v0, u1, v1) {
  return [u0, v0, u1, v0, u1, v1, u0, v1];
}
