/**
 * 70-gameplay / collision.js — the city's collision world.
 *
 * WHAT THIS IS
 *   A 2D solver on the XZ plane. The world is a heightfield with boxes standing
 *   on it, every actor is a vertical cylinder and every car is a box, so the
 *   whole problem collapses to circle-vs-rectangle. There is no reason to raise
 *   a physics engine or shoot rays at triangles for that, and both would cost
 *   more per frame than the entire rest of this module.
 *
 * WHAT IS SOLID
 *   STATIC   axis-aligned building footprints, taken from `buildings.boxes`.
 *            They are already world-space AABBs with the facade plane on the
 *            near face, which is exactly the surface a player walks into.
 *   DYNAMIC  every vehicle, as an oriented box built from `{x, z, yaw}` and
 *            `spec.len/wid`; and every actor, as a circle.
 *
 * HOW IT RESOLVES — SLIDING, NOT STOPPING
 *   `moveCircle` walks the requested displacement in substeps no longer than
 *   0.7r (so nothing can step through a wall between frames), and after each
 *   substep pushes the circle out of anything it overlaps along the surface
 *   NORMAL only. Removing just the normal component is the whole trick: the
 *   tangential part of the move survives untouched, so walking into a facade at
 *   an angle slides you along it and only a dead-on approach actually stops.
 *
 * BROAD PHASE
 *   One uniform grid, CELL metres per bucket, shared by statics (built once)
 *   and dynamics (refilled each frame into reused arrays, so a steady frame
 *   allocates nothing). A query touches the 1-4 buckets its circle overlaps,
 *   never the whole world.
 *
 * DEGENERATE STARTS
 *   Things spawn inside walls in this city — a third of the pedestrians do.
 *   When a circle's centre is already inside a box there is no surface normal
 *   to push along, so the solver exits by the nearest face; every query also
 *   takes a `maxPush` budget, because a 20 m correction that teleports a body
 *   through a block is a worse failure than a body clipping a wall for a frame.
 */

const CELL = 16;
const CELL_INV = 1 / CELL;
/**
 * Contact skin. Every solid is fattened by this much, so a body at rest sits
 * 2 cm clear of the surface instead of exactly on it. Two reasons: a shape that
 * comes to rest exactly tangent re-penetrates on the next frame's float error
 * and jitters, and "is the car inside the footprint?" is otherwise a coin toss
 * decided by the last bit of a sine.
 */
const SKIN = 0.02;
/* Bucket key packing. |ix| stays under 1024 for any world this game can reach
   (the terrain grid tops out around ±900 m), so one integer is enough. */
const bkey = (ix, iz) => (ix + 1024) * 4096 + (iz + 1024);

/* Dynamic-body layers. A query picks which ones it cares about: the player is
   pushed out of cars but never out of pedestrians, because being shoved around
   by an NPC is the single worst thing a third-person controller can do. */
export const MASK_VEHICLE = 1;
export const MASK_ACTOR = 2;
export const MASK_ALL = 3;

/* Scratch — the solver runs 30+ times a frame and must not allocate. */
const _push = { x: 0, z: 0 };

/**
 * Push a circle out of an AABB along the shortest exit.
 * Returns the penetration depth (0 when clear) and writes the correction to
 * `out`. This is the one primitive everything else is built from.
 */
function pushOutAABB(px, pz, r, x0, z0, x1, z1, out) {
  // Closest point on the box to the circle centre.
  const qx = px < x0 ? x0 : (px > x1 ? x1 : px);
  const qz = pz < z0 ? z0 : (pz > z1 ? z1 : pz);
  const dx = px - qx;
  const dz = pz - qz;
  const d2 = dx * dx + dz * dz;

  if (d2 > 1e-10) {
    // Centre is outside the box: the normal is the vector to the closest point.
    if (d2 >= r * r) return 0;
    const d = Math.sqrt(d2);
    const k = (r - d) / d;
    out.x = dx * k;
    out.z = dz * k;
    return r - d;
  }

  // Centre is inside the box — no normal exists, so leave by the nearest face.
  const ex0 = px - x0, ex1 = x1 - px;
  const ez0 = pz - z0, ez1 = z1 - pz;
  let m = ex0, ax = -1, az = 0;
  if (ex1 < m) { m = ex1; ax = 1; az = 0; }
  if (ez0 < m) { m = ez0; ax = 0; az = -1; }
  if (ez1 < m) { m = ez1; ax = 0; az = 1; }
  const dist = m + r;
  out.x = ax * dist;
  out.z = az * dist;
  return dist;
}

/** Same, for a box rotated by (cos, sin): work in box space, rotate back. */
function pushOutOBB(px, pz, r, cx, cz, hx, hz, c, s, out) {
  const rx = px - cx, rz = pz - cz;
  // Box local axes: right = (c, -s), forward = (s, c).
  const lx = rx * c - rz * s;
  const lz = rx * s + rz * c;
  const d = pushOutAABB(lx, lz, r, -hx, -hz, hx, hz, out);
  if (d <= 0) return 0;
  const ox = out.x, oz = out.z;
  out.x = ox * c + oz * s;
  out.z = -ox * s + oz * c;
  return d;
}

/**
 * Minimum translation vector for one oriented box out of another, by separating
 * axis. In 2D the four face normals are a complete axis set, so this is EXACT —
 * which is why the hero car is solved this way rather than as a row of circles.
 * A stadium of three circles down the car's spine leaves each corner poking
 * 0.40 m (= halfWidth * (sqrt2 - 1)) outside the swept shape, and a corner-first
 * impact buries that much of the bodywork in the wall.
 *
 * An AABB is just an OBB with (cos, sin) = (1, 0).
 */
function pushOutBoxFromBox(ax, az, ahx, ahz, ac, as, bx, bz, bhx, bhz, bc, bs, out) {
  const dx = ax - bx, dz = az - bz;          // from B toward A
  let best = Infinity, nx = 0, nz = 0;
  // Face normals: A-right, A-forward, B-right, B-forward. All already unit.
  const px = [ac, as, bc, bs];
  const pz = [-as, ac, -bs, bc];
  for (let i = 0; i < 4; i++) {
    const qx = px[i], qz = pz[i];
    const ra = Math.abs(qx * ac - qz * as) * ahx + Math.abs(qx * as + qz * ac) * ahz;
    const rb = Math.abs(qx * bc - qz * bs) * bhx + Math.abs(qx * bs + qz * bc) * bhz;
    const d = dx * qx + dz * qz;
    const ov = ra + rb - Math.abs(d);
    if (ov <= 0) return 0;                   // a separating axis: no contact
    if (ov < best) {
      best = ov;
      const sgn = d < 0 ? -1 : 1;            // push A away from B
      nx = qx * sgn; nz = qz * sgn;
    }
  }
  out.x = nx * best;
  out.z = nz * best;
  return best;
}

export class CollisionWorld {
  constructor() {
    /* Static AABBs, flat arrays so the hot loop never chases object pointers. */
    this.sx0 = []; this.sz0 = []; this.sx1 = []; this.sz1 = [];
    this.staticGrid = new Map();

    /* Dynamic bodies. kind 0 = oriented box, 1 = circle. */
    this.dn = 0;
    this.dkind = []; this.dcx = []; this.dcz = [];
    this.dhx = []; this.dhz = []; this.dc = []; this.ds = []; this.dr = [];
    this.dref = []; this.dmask = [];
    this.dynGrid = new Map();

    this.ready = false;
    this.buildMs = 0;
    /* Per-frame instrumentation — the brief asks for a measured cost, and a
       number nobody can read off the running game is not a measurement. */
    this.perf = { queries: 0, frames: 0, totalUs: 0, frameUs: 0, maxUs: 0, meanUs: 0 };
    this._t0 = 0;
  }

  /* ------------------------------------------------------------- statics -- */

  clearStatics() {
    this.sx0.length = 0; this.sz0.length = 0;
    this.sx1.length = 0; this.sz1.length = 0;
    this.staticGrid.clear();
  }

  /** Add one world-space AABB footprint. Grown boxes are the caller's problem. */
  addStaticBox(x0, z0, x1, z1) {
    const i = this.sx0.length;
    this.sx0.push(Math.min(x0, x1) - SKIN); this.sx1.push(Math.max(x0, x1) + SKIN);
    this.sz0.push(Math.min(z0, z1) - SKIN); this.sz1.push(Math.max(z0, z1) + SKIN);
    const ix0 = Math.floor(this.sx0[i] * CELL_INV), ix1 = Math.floor(this.sx1[i] * CELL_INV);
    const iz0 = Math.floor(this.sz0[i] * CELL_INV), iz1 = Math.floor(this.sz1[i] * CELL_INV);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const k = bkey(ix, iz);
        let list = this.staticGrid.get(k);
        if (!list) { list = []; this.staticGrid.set(k, list); }
        list.push(i);
      }
    }
    return i;
  }

  get staticCount() { return this.sx0.length; }
  get cellCount() { return this.staticGrid.size; }

  /* ------------------------------------------------------------ dynamics -- */

  beginDynamic() {
    this.dn = 0;
    // Reuse the bucket arrays rather than dropping the Map, so a steady frame
    // allocates nothing at all.
    for (const list of this.dynGrid.values()) list.length = 0;
  }

  _bucketDynamic(i, x0, z0, x1, z1) {
    const ix0 = Math.floor(x0 * CELL_INV), ix1 = Math.floor(x1 * CELL_INV);
    const iz0 = Math.floor(z0 * CELL_INV), iz1 = Math.floor(z1 * CELL_INV);
    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const k = bkey(ix, iz);
        let list = this.dynGrid.get(k);
        if (!list) { list = []; this.dynGrid.set(k, list); }
        list.push(i);
      }
    }
  }

  /** Oriented box. `yaw` uses this project's car convention: forward = (sin, cos). */
  addDynamicBox(cx, cz, halfWid, halfLen, yaw, ref, mask = MASK_VEHICLE) {
    const i = this.dn++;
    const c = Math.cos(yaw), s = Math.sin(yaw);
    this.dkind[i] = 0;
    this.dcx[i] = cx; this.dcz[i] = cz;
    const hx = halfWid + SKIN, hz = halfLen + SKIN;
    this.dhx[i] = hx; this.dhz[i] = hz;
    this.dc[i] = c; this.ds[i] = s; this.dr[i] = 0;
    this.dref[i] = ref; this.dmask[i] = mask;
    const ex = Math.abs(c) * hx + Math.abs(s) * hz;
    const ez = Math.abs(s) * hx + Math.abs(c) * hz;
    this._bucketDynamic(i, cx - ex, cz - ez, cx + ex, cz + ez);
  }

  addDynamicCircle(cx, cz, r, ref, mask = MASK_ACTOR) {
    const i = this.dn++;
    this.dkind[i] = 1;
    this.dcx[i] = cx; this.dcz[i] = cz;
    this.dhx[i] = 0; this.dhz[i] = 0; this.dc[i] = 1; this.ds[i] = 0;
    this.dr[i] = r;
    this.dref[i] = ref; this.dmask[i] = mask;
    this._bucketDynamic(i, cx - r, cz - r, cx + r, cz + r);
  }

  /* -------------------------------------------------------------- solver -- */

  /**
   * One depenetration pass at (px, pz). Writes the accumulated correction into
   * `acc` and returns the deepest penetration seen.
   */
  _resolveOnce(px, pz, r, acc, opts) {
    const mask = opts.mask ?? MASK_ALL;
    const wantDyn = opts.dynamic !== false && mask !== 0;
    const wantStatic = opts.statics !== false;
    const self = opts.self;
    let deepest = 0;
    let cx = px, cz = pz;

    const ix0 = Math.floor((cx - r) * CELL_INV), ix1 = Math.floor((cx + r) * CELL_INV);
    const iz0 = Math.floor((cz - r) * CELL_INV), iz1 = Math.floor((cz + r) * CELL_INV);

    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const k = bkey(ix, iz);

        const sl = wantStatic ? this.staticGrid.get(k) : null;
        if (sl) {
          for (let n = 0; n < sl.length; n++) {
            const j = sl[n];
            const d = pushOutAABB(cx, cz, r, this.sx0[j], this.sz0[j], this.sx1[j], this.sz1[j], _push);
            if (d <= 0) continue;
            cx += _push.x; cz += _push.z;
            acc.x += _push.x; acc.z += _push.z;
            if (d > deepest) deepest = d;
          }
        }

        if (!wantDyn) continue;
        const dl = this.dynGrid.get(k);
        if (!dl) continue;
        for (let n = 0; n < dl.length; n++) {
          const j = dl[n];
          if (this.dref[j] === self) continue;
          if ((this.dmask[j] & mask) === 0) continue;
          let d;
          if (this.dkind[j] === 0) {
            d = pushOutOBB(cx, cz, r, this.dcx[j], this.dcz[j], this.dhx[j], this.dhz[j],
              this.dc[j], this.ds[j], _push);
          } else {
            // circle vs circle — same primitive with a zero-sized box.
            d = pushOutAABB(cx, cz, r + this.dr[j], this.dcx[j], this.dcz[j],
              this.dcx[j], this.dcz[j], _push);
          }
          if (d <= 0) continue;
          cx += _push.x; cz += _push.z;
          acc.x += _push.x; acc.z += _push.z;
          if (d > deepest) deepest = d;
        }
      }
    }
    acc.px = cx; acc.pz = cz;
    return deepest;
  }

  /**
   * Sweep a circle from (x0,z0) to (x1,z1) and resolve it. `out` receives
   * {x, z, hit, nx, nz, depth}. Sliding is implicit: only the normal component
   * of the motion is ever removed.
   */
  moveCircle(x0, z0, x1, z1, r, out, opts) {
    const o = opts || {};
    const dx = x1 - x0, dz = z1 - z0;
    const dist = Math.hypot(dx, dz);
    const maxStep = Math.max(0.08, r * 0.7);
    const steps = Math.min(24, Math.max(1, Math.ceil(dist / maxStep)));
    const sx = dx / steps, sz = dz / steps;
    const maxPush = o.maxPush ?? 1.5;
    const passes = o.passes ?? 3;

    let px = x0, pz = z0;
    let accX = 0, accZ = 0, deepest = 0;
    const acc = { x: 0, z: 0, px: 0, pz: 0 };

    for (let s = 0; s < steps; s++) {
      px += sx; pz += sz;
      for (let p = 0; p < passes; p++) {
        acc.x = 0; acc.z = 0;
        const d = this._resolveOnce(px, pz, r, acc, o);
        px = acc.px; pz = acc.pz;
        accX += acc.x; accZ += acc.z;
        if (d > deepest) deepest = d;
        if (d <= 1e-5) break;
      }
    }

    // Correction budget. A body that starts deep inside a block would otherwise
    // be flung across the street; clipping a wall briefly is the lesser evil.
    const cm = Math.hypot(accX, accZ);
    if (cm > maxPush) {
      const k = maxPush / cm;
      px -= accX * (1 - k);
      pz -= accZ * (1 - k);
      accX *= k; accZ *= k;
    }

    out.x = px; out.z = pz;
    out.hit = deepest > 0;
    out.depth = deepest;
    const m = Math.hypot(accX, accZ);
    out.nx = m > 1e-9 ? accX / m : 0;
    out.nz = m > 1e-9 ? accZ / m : 0;
    out.push = m;

    this.perf.queries++;
    return out;
  }

  /* -------------------------------------------------------- box solver -- */

  /** One depenetration pass for an oriented box. Mirrors _resolveOnce. */
  _resolveBoxOnce(px, pz, hw, hl, c, s, acc, opts) {
    const mask = opts.mask ?? MASK_ALL;
    const wantDyn = opts.dynamic !== false && mask !== 0;
    const wantStatic = opts.statics !== false;
    const self = opts.self;
    let deepest = 0;
    let cx = px, cz = pz;
    // Conservative world-space extent of the oriented box.
    const ex = Math.abs(c) * hw + Math.abs(s) * hl;
    const ez = Math.abs(s) * hw + Math.abs(c) * hl;

    const ix0 = Math.floor((cx - ex) * CELL_INV), ix1 = Math.floor((cx + ex) * CELL_INV);
    const iz0 = Math.floor((cz - ez) * CELL_INV), iz1 = Math.floor((cz + ez) * CELL_INV);

    for (let ix = ix0; ix <= ix1; ix++) {
      for (let iz = iz0; iz <= iz1; iz++) {
        const k = bkey(ix, iz);

        const sl = wantStatic ? this.staticGrid.get(k) : null;
        if (sl) {
          for (let n = 0; n < sl.length; n++) {
            const j = sl[n];
            const bx = (this.sx0[j] + this.sx1[j]) * 0.5;
            const bz = (this.sz0[j] + this.sz1[j]) * 0.5;
            const d = pushOutBoxFromBox(cx, cz, hw, hl, c, s,
              bx, bz, (this.sx1[j] - this.sx0[j]) * 0.5, (this.sz1[j] - this.sz0[j]) * 0.5,
              1, 0, _push);
            if (d <= 0) continue;
            cx += _push.x; cz += _push.z;
            acc.x += _push.x; acc.z += _push.z;
            if (d > deepest) deepest = d;
          }
        }

        if (!wantDyn) continue;
        const dl = this.dynGrid.get(k);
        if (!dl) continue;
        for (let n = 0; n < dl.length; n++) {
          const j = dl[n];
          if (this.dref[j] === self) continue;
          if ((this.dmask[j] & mask) === 0) continue;
          let d;
          if (this.dkind[j] === 0) {
            d = pushOutBoxFromBox(cx, cz, hw, hl, c, s,
              this.dcx[j], this.dcz[j], this.dhx[j], this.dhz[j], this.dc[j], this.ds[j], _push);
          } else {
            // A circle is handled the other way round: push the CIRCLE out of
            // this box, then invert, so the primitive stays exact.
            d = pushOutOBB(this.dcx[j], this.dcz[j], this.dr[j], cx, cz, hw, hl, c, s, _push);
            _push.x = -_push.x; _push.z = -_push.z;
          }
          if (d <= 0) continue;
          cx += _push.x; cz += _push.z;
          acc.x += _push.x; acc.z += _push.z;
          if (d > deepest) deepest = d;
        }
      }
    }
    acc.px = cx; acc.pz = cz;
    return deepest;
  }

  /**
   * Sweep an oriented box from (x0,z0,yaw0) to (x1,z1,yaw1) and resolve it.
   * Same substep-then-depenetrate scheme as moveCircle, so the same sliding
   * behaviour falls out: only the contact normal is ever removed.
   */
  moveBox(x0, z0, yaw0, x1, z1, yaw1, hw, hl, out, opts) {
    const o = opts || {};
    const dx = x1 - x0, dz = z1 - z0;
    const dist = Math.hypot(dx, dz);
    const maxStep = Math.max(0.10, Math.min(hw, hl) * 0.7);
    const steps = Math.min(24, Math.max(1, Math.ceil(dist / maxStep)));
    const maxPush = o.maxPush ?? 1.5;
    const passes = o.passes ?? 3;

    let px = x0, pz = z0;
    let accX = 0, accZ = 0, deepest = 0;
    const acc = { x: 0, z: 0, px: 0, pz: 0 };

    for (let s = 1; s <= steps; s++) {
      const t = s / steps;
      px += dx / steps; pz += dz / steps;
      const yaw = yaw0 + (yaw1 - yaw0) * t;
      const c = Math.cos(yaw), sn = Math.sin(yaw);
      for (let p = 0; p < passes; p++) {
        acc.x = 0; acc.z = 0;
        const d = this._resolveBoxOnce(px, pz, hw, hl, c, sn, acc, o);
        px = acc.px; pz = acc.pz;
        accX += acc.x; accZ += acc.z;
        if (d > deepest) deepest = d;
        if (d <= 1e-5) break;
      }
    }

    const cm = Math.hypot(accX, accZ);
    if (cm > maxPush) {
      const k = maxPush / cm;
      px -= accX * (1 - k);
      pz -= accZ * (1 - k);
      accX *= k; accZ *= k;
    }

    out.x = px; out.z = pz;
    out.hit = deepest > 0;
    out.depth = deepest;
    const m = Math.hypot(accX, accZ);
    out.nx = m > 1e-9 ? accX / m : 0;
    out.nz = m > 1e-9 ? accZ / m : 0;
    out.push = m;
    this.perf.queries++;
    return out;
  }

  /** Resolve in place, no sweep. Used for one-time unsticking. */
  depenetrate(px, pz, r, out, opts) {
    return this.moveCircle(px, pz, px, pz, r, out, opts);
  }

  /** Is this circle overlapping anything? Cheap yes/no, no correction applied. */
  overlaps(px, pz, r, opts) {
    const acc = { x: 0, z: 0, px: 0, pz: 0 };
    return this._resolveOnce(px, pz, r, acc, opts || {}) > 0;
  }

  /* ------------------------------------------------------------- metrics -- */

  /**
   * Timing is taken ONCE around the whole per-frame collision block, not per
   * query. Two performance.now() calls per query would have cost more than the
   * queries themselves, and Chrome quantises the clock hard enough that summing
   * 30 tiny quantised intervals reads several times the true total.
   */
  beginFrame() { this._t0 = performance.now(); }

  endFrame() {
    const p = this.perf;
    const us = (performance.now() - this._t0) * 1000;
    p.frames++;
    p.totalUs += us;
    if (us > p.maxUs) p.maxUs = us;
    p.meanUs = p.totalUs / p.frames;
    p.lastUs = us;
  }
}
