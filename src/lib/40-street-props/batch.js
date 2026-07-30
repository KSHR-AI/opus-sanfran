/**
 * Geometry batcher for 40-street-props.
 *
 * Every prop factory emits already-transformed geometry into a named bucket.
 * At build() time each bucket is merged into ONE BufferGeometry / ONE Mesh, so
 * a street with ~700 individual objects costs ~15 draw calls and 15 shadow
 * draws instead of 1400.
 *
 * Per-part colour lives in a baked `color` vertex attribute (linear space), so
 * a single material can carry a red hydrant body, its silver caps and its grey
 * flange. A height-driven grime ramp is baked into the same attribute — dirt
 * creeping up the bottom 40cm of every pole is one of the cheapest "this is a
 * real street" cues there is.
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';

const KEEP = ['position', 'normal', 'uv'];
const _col = new THREE.Color();

function vhash(x, y, z) {
  const s = Math.sin(x * 12.9898 + y * 78.233 + z * 37.719) * 43758.5453;
  return s - Math.floor(s);
}

export class Batcher {
  constructor() {
    /** @type {Map<string, THREE.BufferGeometry[]>} */
    this.buckets = new Map();
    this.count = 0;
  }

  /**
   * @param {THREE.BufferGeometry} geom  source geometry (not consumed — cloned)
   * @param {string} bucket              material bucket name
   * @param {THREE.Matrix4|null} matrix  world transform to bake in
   * @param {object} o
   *   color      hex, sRGB                      (default white)
   *   grime      0..1 darkening at ground level (default 0.28)
   *   grimeH     metres over which grime fades  (default 0.5)
   *   y0         world Y that counts as "ground"(default 0)
   *   noise      0..1 per-vertex value jitter   (default 0.05)
   *   uvRect     {u0,v0,u1,v1} atlas remap
   *   uvRepeat   [u,v] multiply uv
   *   uvOffset   [u,v] add to uv (after repeat)
   */
  add(geom, bucket, matrix, o = {}) {
    const g = geom.clone();
    if (matrix) g.applyMatrix4(matrix);

    for (const k of Object.keys(g.attributes)) {
      if (!KEEP.includes(k)) g.deleteAttribute(k);
    }
    if (!g.attributes.normal) g.computeVertexNormals();

    const pos = g.attributes.position;
    const n = pos.count;

    if (!g.attributes.uv) {
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }

    // ---- uv transform -----------------------------------------------------
    const uv = g.attributes.uv;
    if (o.uvRepeat || o.uvOffset || o.uvRect) {
      const rx = o.uvRepeat ? o.uvRepeat[0] : 1;
      const ry = o.uvRepeat ? o.uvRepeat[1] : 1;
      const ox = o.uvOffset ? o.uvOffset[0] : 0;
      const oy = o.uvOffset ? o.uvOffset[1] : 0;
      const r = o.uvRect;
      for (let i = 0; i < n; i++) {
        let u = uv.getX(i) * rx + ox;
        let v = uv.getY(i) * ry + oy;
        if (r) { u = r.u0 + u * (r.u1 - r.u0); v = r.v0 + v * (r.v1 - r.v0); }
        uv.setXY(i, u, v);
      }
      uv.needsUpdate = true;
    }

    // ---- baked vertex colour ---------------------------------------------
    _col.set(o.color === undefined ? 0xffffff : o.color); // -> linear working space
    const grime = o.grime === undefined ? 0.28 : o.grime;
    const grimeH = o.grimeH === undefined ? 0.5 : o.grimeH;
    const y0 = o.y0 || 0;
    const noise = o.noise === undefined ? 0.05 : o.noise;
    const arr = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
      let f = 1;
      if (grime > 0 && grimeH > 0) {
        const t = Math.min(1, Math.max(0, (y - y0) / grimeH));
        f = 1 - (1 - t * t) * grime;
      }
      if (noise > 0) f *= 1 - noise * 0.5 + vhash(x * 3.1, y * 2.7, z * 3.9) * noise;
      arr[i * 3] = _col.r * f;
      arr[i * 3 + 1] = _col.g * f;
      arr[i * 3 + 2] = _col.b * f;
    }
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));

    // ---- normalise index / groups so merge never rejects a member ---------
    if (!g.index) {
      const idx = n > 65535 ? new Uint32Array(n) : new Uint16Array(n);
      for (let i = 0; i < n; i++) idx[i] = i;
      g.setIndex(new THREE.BufferAttribute(idx, 1));
    }
    g.clearGroups();
    g.morphAttributes = {};

    if (!this.buckets.has(bucket)) this.buckets.set(bucket, []);
    this.buckets.get(bucket).push(g);
    this.count++;
    return g;
  }

  /**
   * Merge every bucket and parent the result.
   * @param {Record<string, THREE.Material>} materials
   * @param {THREE.Object3D} parent
   * @param {Record<string, {cast?:boolean, receive?:boolean, order?:number}>} flags
   */
  build(materials, parent, flags = {}) {
    const made = [];
    for (const [name, list] of this.buckets) {
      const mat = materials[name];
      if (!mat || !list.length) continue;
      const f = flags[name] || {};
      let merged = null;
      try {
        merged = list.length === 1 ? list[0] : mergeGeometries(list, false);
      } catch (err) {
        console.warn(`[40-street-props] merge failed for bucket "${name}"`, err);
      }
      if (!merged) {
        // Degrade gracefully rather than losing the whole family.
        for (const g of list) {
          const m = new THREE.Mesh(g, mat);
          m.castShadow = f.cast !== false;
          m.receiveShadow = f.receive !== false;
          parent.add(m);
          made.push(m);
        }
        continue;
      }
      merged.computeBoundingSphere();
      const mesh = new THREE.Mesh(merged, mat);
      mesh.name = `street-props:${name}`;
      mesh.castShadow = f.cast !== false;
      mesh.receiveShadow = f.receive !== false;
      if (f.order !== undefined) mesh.renderOrder = f.order;
      parent.add(mesh);
      made.push(mesh);
      if (list.length > 1) for (const g of list) g.dispose();
    }
    this.buckets.clear();
    return made;
  }
}

/* ------------------------------------------------------------ transforms -- */

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3(1, 1, 1);

/** Compose a matrix from position / euler / scale without allocating. */
export function trs(px, py, pz, rx = 0, ry = 0, rz = 0, sx = 1, sy = sx, sz = sx) {
  _v.set(px, py, pz);
  _e.set(rx, ry, rz);
  _q.setFromEuler(_e);
  _s.set(sx, sy, sz);
  return _m.compose(_v, _q, _s);
}

/** Matrix that maps a unit +Y cylinder onto the segment a->b, with given radius scale. */
const _up = new THREE.Vector3(0, 1, 0);
const _dir = new THREE.Vector3();
const _mid = new THREE.Vector3();
export function segment(ax, ay, az, bx, by, bz) {
  _dir.set(bx - ax, by - ay, bz - az);
  const len = _dir.length() || 1e-5;
  _mid.set((ax + bx) / 2, (ay + by) / 2, (az + bz) / 2);
  _q.setFromUnitVectors(_up, _dir.divideScalar(len));
  _s.set(1, len, 1);
  return { matrix: _m.compose(_mid, _q, _s), length: len };
}
