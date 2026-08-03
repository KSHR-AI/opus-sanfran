/**
 * 10-terrain-streets / geo.js
 *
 * A tiny append-only mesh builder. Every surface in the piece — roadway,
 * sidewalk, curb face, lane paint, rail — is a quad soup accumulated into one
 * of these per material, so the whole city ground is about a dozen draw calls
 * rather than a few thousand.
 *
 * Winding is resolved per quad against the supplied normal, which removes a
 * whole family of "why is half the street invisible" bugs when strips run in
 * different directions along different axes.
 */

/**
 * ONE NORMAL, OR ONE PER VERTEX?
 *
 * Both builders below accept either, and both used to decide by COUNTING —
 * `nr.length === 4` in `quad`, `nr.length === 3` in `tri`. That is right for a
 * quad and wrong for a triangle, because a single normal is itself three
 * numbers: `tri(p, [0, 1, 0], uv)` read `[0, 1, 0]` as three per-vertex normals
 * and took `nr[0]`, the number `0`, as the face normal. Two things followed,
 * and the second is the one that showed:
 *
 *   - every vertex got `nrm[0..2]` off a number — `undefined`, i.e. NaN
 *     normals, so the triangle shaded as garbage;
 *   - the winding test dotted against `undefined` and came out NaN, and
 *     `NaN < 0` is false, so the flip NEVER fired. Half of every fan therefore
 *     wound backwards and was culled — invisible, and skipped by the raycaster
 *     too, which is why the district's intersection corners read as holes in
 *     the ground on exactly two of their four quadrants.
 *
 * Ask what the thing IS instead of how long it is.
 */
const perVertex = (nr) => Array.isArray(nr[0]);

export class Builder {
  constructor(withUv2 = false) {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.uv2 = withUv2 ? [] : null;
    this.idx = [];
    this.n = 0;
  }

  get empty() { return this.idx.length === 0; }

  vertex(p, nrm, uv, uv2) {
    this.pos.push(p[0], p[1], p[2]);
    this.nor.push(nrm[0], nrm[1], nrm[2]);
    this.uv.push(uv[0], uv[1]);
    if (this.uv2) this.uv2.push(uv2 ? uv2[0] : uv[0], uv2 ? uv2[1] : uv[1]);
    return this.n++;
  }

  /**
   * @param {number[][]} p   four positions, in ring order
   * @param {number[][]} nr  four normals (or one, reused)
   * @param {number[][]} uv  four uvs
   */
  quad(p, nr, uv, uv2) {
    const per = perVertex(nr);
    const n0 = per ? nr[0] : nr;
    const ax = p[1][0] - p[0][0], ay = p[1][1] - p[0][1], az = p[1][2] - p[0][2];
    const bx = p[2][0] - p[0][0], by = p[2][1] - p[0][1], bz = p[2][2] - p[0][2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
    const flip = (cx * n0[0] + cy * n0[1] + cz * n0[2]) < 0;
    const order = flip ? [0, 3, 2, 1] : [0, 1, 2, 3];
    const base = this.n;
    for (const k of order) {
      this.vertex(p[k], per ? nr[k] : nr, uv[k], uv2 ? uv2[k] : null);
    }
    this.idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
  }

  /**
   * `uv2` matters on the asphalt builder and nowhere else: that material reads
   * uv1 as [wheel polish, gutter darkness], both 0..1, so a triangle that falls
   * back to its uv0 — world metres — asks the shader for a gutter three hundred
   * units dark. Anything drawing loose asphalt triangles (the rounded roadway
   * corner at an intersection) has to be able to say "neither", and before this
   * `tri` had no way to.
   */
  tri(p, nr, uv, uv2) {
    const per = perVertex(nr);
    const n0 = per ? nr[0] : nr;
    const ax = p[1][0] - p[0][0], ay = p[1][1] - p[0][1], az = p[1][2] - p[0][2];
    const bx = p[2][0] - p[0][0], by = p[2][1] - p[0][1], bz = p[2][2] - p[0][2];
    const cx = ay * bz - az * by, cy = az * bx - ax * bz, cz = ax * by - ay * bx;
    const flip = (cx * n0[0] + cy * n0[1] + cz * n0[2]) < 0;
    const order = flip ? [0, 2, 1] : [0, 1, 2];
    const base = this.n;
    for (const k of order) {
      this.vertex(p[k], per ? nr[k] : nr, uv[k], uv2 ? uv2[k] : null);
    }
    this.idx.push(base, base + 1, base + 2);
  }

  build(THREE, name) {
    if (this.empty) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    if (this.uv2) g.setAttribute('uv1', new THREE.Float32BufferAttribute(this.uv2, 2));
    g.setIndex(this.n > 65535
      ? new THREE.Uint32BufferAttribute(this.idx, 1)
      : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    if (name) g.name = name;
    return g;
  }
}

/** Evenly spaced samples from a to b, at most `step` apart, endpoints included. */
export function samples(a, b, step) {
  const n = Math.max(1, Math.ceil(Math.abs(b - a) / step));
  const out = new Array(n + 1);
  for (let k = 0; k <= n; k++) out[k] = a + (b - a) * (k / n);
  return out;
}

/**
 * Lay a horizontal strip along a street: `s` runs down the street, `o` runs
 * across it. Handles both street axes so callers never have to think about
 * which world coordinate is which.
 *
 * @param {object} street   from field.js — needs { axis, line }
 * @param {number[]} sList  along-street sample coordinates
 * @param {number[]} oList  across-street offsets (usually 2-4 entries)
 * @param {(x:number,z:number,o:number)=>number} yFn
 * @param {(x:number,z:number,s:number,o:number)=>number[]} uvFn
 * @param {(x:number,z:number)=>number[]} nFn   surface normal
 */
export function strip(b, street, sList, oList, yFn, uvFn, nFn, uv2Fn) {
  const isNS = street.axis === 'z';
  const line = street.line;
  const P = [], N = [], UV = [], UV2 = [];
  for (let a = 0; a < sList.length; a++) {
    const rowP = [], rowN = [], rowUV = [], rowUV2 = [];
    for (let c = 0; c < oList.length; c++) {
      const s = sList[a], o = oList[c];
      const x = isNS ? line + o : s;
      const z = isNS ? s : line + o;
      const y = yFn(x, z, o);
      rowP.push([x, y, z]);
      rowN.push(nFn(x, z));
      rowUV.push(uvFn(x, z, s, o));
      if (uv2Fn) rowUV2.push(uv2Fn(x, z, s, o));
    }
    P.push(rowP); N.push(rowN); UV.push(rowUV); UV2.push(rowUV2);
  }
  for (let a = 0; a < sList.length - 1; a++) {
    for (let c = 0; c < oList.length - 1; c++) {
      b.quad(
        [P[a][c], P[a][c + 1], P[a + 1][c + 1], P[a + 1][c]],
        [N[a][c], N[a][c + 1], N[a + 1][c + 1], N[a + 1][c]],
        [UV[a][c], UV[a][c + 1], UV[a + 1][c + 1], UV[a + 1][c]],
        uv2Fn ? [UV2[a][c], UV2[a][c + 1], UV2[a + 1][c + 1], UV2[a + 1][c]] : null,
      );
    }
  }
}

/** A vertical wall running along a street at a fixed lateral offset. */
export function wall(b, street, sList, o, topFn, botFn, facing, uvFn) {
  const isNS = street.axis === 'z';
  const line = street.line;
  const nrm = isNS ? [facing, 0, 0] : [0, 0, facing];
  for (let a = 0; a < sList.length - 1; a++) {
    const pts = [], uvs = [];
    for (const [s, hi] of [[sList[a], 1], [sList[a + 1], 1], [sList[a + 1], 0], [sList[a], 0]]) {
      const x = isNS ? line + o : s;
      const z = isNS ? s : line + o;
      const y = hi ? topFn(x, z) : botFn(x, z);
      pts.push([x, y, z]);
      uvs.push(uvFn(s, hi ? 1 : 0));
    }
    b.quad(pts, nrm, uvs);
  }
}

/** An axis-aligned horizontal rectangle, subdivided so it follows the terrain. */
export function rect(b, x0, x1, z0, z1, step, yFn, uvFn, nFn) {
  const xs = samples(x0, x1, step);
  const zs = samples(z0, z1, step);
  const P = [], N = [], UV = [];
  for (let a = 0; a < zs.length; a++) {
    const rp = [], rn = [], ru = [];
    for (let c = 0; c < xs.length; c++) {
      const x = xs[c], z = zs[a];
      rp.push([x, yFn(x, z), z]);
      rn.push(nFn(x, z));
      ru.push(uvFn(x, z));
    }
    P.push(rp); N.push(rn); UV.push(ru);
  }
  for (let a = 0; a < zs.length - 1; a++) {
    for (let c = 0; c < xs.length - 1; c++) {
      b.quad(
        [P[a][c], P[a][c + 1], P[a + 1][c + 1], P[a + 1][c]],
        [N[a][c], N[a][c + 1], N[a + 1][c + 1], N[a + 1][c]],
        [UV[a][c], UV[a][c + 1], UV[a + 1][c + 1], UV[a + 1][c]],
      );
    }
  }
}
