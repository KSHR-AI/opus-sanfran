/**
 * Prop factories for 40-street-props. Everything emits into a Batcher bucket so
 * the whole street collapses to a handful of draw calls.
 *
 * Coordinate convention: the street runs along Z, the camera looks down -Z,
 * +X is camera-right. `side` is -1 or +1 and names which sidewalk a prop is on;
 * `out = -side` is the direction from that building line toward the roadway.
 *
 * Rotation note: `M()` builds an XYZ Euler, which applies rz FIRST, then ry,
 * then rx. So "lay a plane flat and spin it" is (rx=-PI/2, rz=spin).
 */
import * as THREE from 'three';

const TAU = Math.PI * 2;

const BOX = new THREE.BoxGeometry(1, 1, 1);
const PLANE = new THREE.PlaneGeometry(1, 1);
const DISC = new THREE.CircleGeometry(0.5, 16);

const _cylCache = new Map();
function cyl(rt, rb, seg = 10, open = false) {
  const k = `${rt}|${rb}|${seg}|${open}`;
  let g = _cylCache.get(k);
  if (!g) { g = new THREE.CylinderGeometry(rt, rb, 1, seg, 1, open); _cylCache.set(k, g); }
  return g;
}
/** Ring geometry (annulus) in the XY plane — visor rims, lens bezels. */
const _ringCache = new Map();
function ring(ri, ro, seg = 20) {
  const k = `${ri}|${ro}|${seg}`;
  let g = _ringCache.get(k);
  if (!g) { g = new THREE.RingGeometry(ri, ro, seg); _ringCache.set(k, g); }
  return g;
}
const _sphCache = new Map();
function sph(seg = 12, rings = 8) {
  const k = `${seg}|${rings}`;
  let g = _sphCache.get(k);
  if (!g) { g = new THREE.SphereGeometry(0.5, seg, rings); _sphCache.set(k, g); }
  return g;
}

const _m = new THREE.Matrix4();
const _q = new THREE.Quaternion();
const _e = new THREE.Euler();
const _v = new THREE.Vector3();
const _s = new THREE.Vector3();

function M(px, py, pz, rx, ry, rz, sx, sy, sz) {
  _v.set(px, py, pz);
  _e.set(rx || 0, ry || 0, rz || 0);
  _q.setFromEuler(_e);
  _s.set(sx, sy === undefined ? sx : sy, sz === undefined ? sx : sz);
  return _m.compose(_v, _q, _s);
}

/** Palette — muted, weathered, San Francisco. */
export const PAL = {
  poleGreen: 0x59635b,      // SFPUC green street furniture, weathered pale
  poleGrey: 0x6d7077,
  galv: 0x9aa0a4,
  signalDark: 0x38403c,
  wood: 0x86705a,
  concrete: 0x9d9a92,
  hydrantRed: 0xa8352a,
  hydrantWhite: 0xd0cabc,
  hydrantBlue: 0x24507f,
  meterBody: 0x3b3f43,
  trashGreen: 0x2f483a,
  dumpsterGreen: 0x36523e,
  dumpsterBlue: 0x2b4b70,
  bagBlack: 0x1c1c1f,
  wire: 0x191a1c,
};

export class Props {
  /**
   * @param {import('./batch.js').Batcher} B
   * @param {*} rng
   * @param {*} art   atlas uv rects
   * @param {{lightLevel:number}} mood   0 = midday, 1 = fully lit night
   */
  constructor(B, rng, art, mood) {
    this.B = B;
    this.rng = rng;
    this.art = art;
    this.mood = mood;
    this.lampHeads = [];
  }

  add(g, bucket, matrix, opts) { this.B.add(g, bucket, matrix, opts); }

  /* ------------------------------------------------------------- helpers -- */

  /** Baked soft contact shadow: props read as *sitting on* the pavement even
   *  outside the sun's shadow cascade, which is where GTA gets its weight. */
  contact(x, z, y0, rx, rz, strength = 1) {
    // A lighter prop throws a tighter, weaker patch — the falloff texture does
    // the rest, so scaling the quad is enough to vary the read.
    const k = 2 * (0.72 + 0.28 * Math.max(0.1, Math.min(1, strength)));
    this.add(PLANE, 'decal', M(x, y0 + 0.014, z, -Math.PI / 2, 0, this.rng() * TAU, rx * k, rz * k, 1), {
      color: 0xffffff, grime: 0, noise: 0,
    });
  }

  /** Catenary-ish wire between two points. */
  wire(a, b, sag, radius = 0.026, color = PAL.wire) {
    const N = 8;
    const pts = [];
    for (let i = 0; i <= N; i++) {
      const t = i / N;
      pts.push(new THREE.Vector3(
        a[0] + (b[0] - a[0]) * t,
        a[1] + (b[1] - a[1]) * t - sag * 4 * t * (1 - t),
        a[2] + (b[2] - a[2]) * t,
      ));
    }
    const g = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts), N * 2, radius, 4, false);
    this.add(g, 'wire', null, { color, grime: 0, noise: 0.03 });
    g.dispose();
  }

  /** Tube through an explicit point list (mast arms, goosenecks, bike racks). */
  tube(pts, radius, bucket, opts) {
    if (pts.length < 2) return;
    const curve = new THREE.CatmullRomCurve3(pts.map((p) => new THREE.Vector3(p[0], p[1], p[2])));
    const g = new THREE.TubeGeometry(curve, Math.max(8, pts.length * 3), radius, 6, false);
    this.add(g, bucket, null, opts);
    g.dispose();
  }

  /* --------------------------------------------------------- streetlight -- */

  /**
   * SF steel streetlight: stepped base, tapered mast, curved arm reaching out
   * over the roadway, cobra-head luminaire.
   */
  streetlight(x, z, y0, side, opts = {}) {
    const r = this.rng;
    const H = opts.height || 8.3 + r() * 0.6;
    const reach = opts.reach || 2.9 + r() * 0.7;
    const armDir = -side;
    const col = PAL.poleGreen;

    this.add(cyl(0.20, 0.25, 8), 'paint', M(x, y0 + 0.24, z, 0, 0, 0, 1, 0.48, 1),
      { color: col, y0, grime: 0.55, grimeH: 0.7, uvRepeat: [2, 0.5] });
    this.add(cyl(0.155, 0.20, 8), 'paint', M(x, y0 + 0.62, z, 0, 0, 0, 1, 0.3, 1),
      { color: col, y0, grime: 0.48, grimeH: 0.9, uvRepeat: [2, 0.4] });
    this.add(cyl(0.082, 0.145, 12), 'paint', M(x, y0 + 0.8 + H / 2, z, 0, 0, 0, 1, H, 1),
      { color: col, y0, grime: 0.34, grimeH: 1.8, uvRepeat: [2.2, H / 2.4] });
    this.add(BOX, 'paint', M(x + side * 0.09, y0 + 1.3, z, 0, 0, 0, 0.1, 0.34, 0.17),
      { color: 0x262e29, y0, grime: 0.42, grimeH: 1.4 });

    // mast arm — a quarter sweep, which is what actually sells the silhouette
    const top = y0 + 0.8 + H;
    const pts = [];
    for (let i = 0; i <= 6; i++) {
      const t = i / 6;
      pts.push([
        x + armDir * reach * Math.sin(t * Math.PI * 0.5),
        top + 0.92 * Math.sin(t * Math.PI * 0.5) - 0.26 * t * t,
        z,
      ]);
    }
    // Weathering on the arm has to be gentle: the pole below it reads clean at
    // this height, so a hard grime step at the joint looks like a seam, not dirt.
    this.tube(pts, 0.072, 'paint',
      { color: col, y0: top - 0.5, grime: 0.16, grimeH: 1.6, noise: 0.08, uvRepeat: [1, 3] });

    const hx = x + armDir * reach;
    const hy = top + 0.66;
    this.add(sph(12, 8), 'paint', M(hx + armDir * 0.18, hy, z, 0, 0, 0, 0.4, 0.27, 0.9),
      { color: 0x39443d, y0: hy - 0.16, grime: 0.34, grimeH: 0.3, noise: 0.08 });
    this.add(cyl(0.11, 0.165, 8), 'paint', M(hx - armDir * 0.24, hy + 0.02, z, 0, 0, Math.PI / 2, 1, 0.26, 1),
      { color: 0x39443d, y0: hy - 0.14, grime: 0.34, grimeH: 0.3, noise: 0.08 });

    const lit = this.mood.lightLevel;
    this.add(DISC, 'emit', M(hx + armDir * 0.16, hy - 0.135, z, -Math.PI / 2, 0, 0, 0.36, 0.8, 1),
      { color: lit > 0.4 ? 0xfff2d4 : 0x8e9791, grime: 0, noise: 0 });

    if (lit > 0.4) {
      this.lampHeads.push({ x: hx + armDir * 0.16, y: hy - 0.18, z, y0, dir: armDir });
      this.glowQuad(hx + armDir * 0.16, hy - 0.1, z, 3.0, 0xffd9a0, 0.62);
    }
    this.contact(x, z, y0, 0.5, 0.5, 0.9);
    return { x, z, top, headX: hx };
  }

  /**
   * Neighbourhood banner on a lamp mast — two brackets and a fabric panel.
   * SF hangs these on half its commercial-strip poles, and they are the only
   * saturated colour at eye-to-roofline height on an otherwise grey pole.
   */
  banner(x, z, y0, side, opts = {}) {
    const r = this.rng;
    const rect = this.art.verticals[(r() * this.art.verticals.length) | 0];
    const out = -side;
    const w = 0.78, h = 2.3;
    const yTop = y0 + (opts.y || 5.5);
    const cx = x + out * (w / 2 + 0.24);
    for (const ty of [yTop, yTop - h]) {
      this.add(BOX, 'steel', M(x + out * (w * 0.5 + 0.2), ty, z, 0, 0, 0, w + 0.42, 0.045, 0.045),
        { color: 0x40474a, y0: ty - 0.03, grime: 0.34, grimeH: 0.06, noise: 0.09 });
    }
    this.add(PLANE, 'sign', M(cx, yTop - h / 2, z + 0.012, 0, 0, 0, w, h, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.05 });
    this.add(PLANE, 'sign', M(cx, yTop - h / 2, z - 0.012, 0, Math.PI, 0, w, h, 1), { uvRect: rect, color: 0xdadada, grime: 0, noise: 0.05 });
  }

  /* -------------------------------------------------------- traffic light -- */

  /**
   * One three-lens head. `face` is +1 (lenses look toward +Z) or -1.
   *
   * Three things make a signal head read as a signal head rather than a black
   * rectangle, and all three have to survive full midday sun:
   *
   *  1. The active lens is a *lamp behind glass*, not paint. It has to sit above
   *     the composer's daylight bloom threshold (postConfig.bloomThreshold =
   *     1.15 display-linear) or ACES + the shadow-crush grade flattens it into
   *     the housing. LENS_ON below is calibrated against that, NOT against
   *     `mood.lightLevel` — the sun does not dim a traffic signal.
   *  2. Every lens, lit or not, carries a specular sky glint. That highlight is
   *     the whole difference between "dark glass" and "hole".
   *  3. The silhouette needs an outline. California hangs a retroreflective
   *     yellow-green strip around the backplate; against a dark building it is
   *     often the only thing separating the head from the wall behind it.
   */
  signalHead(x, y, z, face, active) {
    const lit = this.mood.lightLevel;
    const F = face;
    const white = new THREE.Color(0xffffff);

    const BW = 0.76, BH = 1.38;      // backplate incl. retroreflective border
    const BORDER = 0.043;            // CA-standard edge strip width
    const SEC = 0.345;               // one lens section, 12-inch head
    const yBot = y - BH / 2;         // grime anchor: dirt climbs from the bottom

    // Photometric scale for a switched-on lens. 1.0 would land right on the
    // daylight bloom knee; the core disc is pushed past it so the middle of the
    // lens clips hot the way a real one does through a camera.
    const LENS_ON = 2.0 * (1 - 0.42 * lit);   // dusk needs less: knee drops to 0.75

    /* -- backplate: yellow-green plate with the black plate inset on top of it.
     *    The retroreflective strip is only applied to the approach face, so the
     *    plate needs a dark skin behind it — half the heads at any crossing show
     *    the camera their backs, and without this they read as solid highlighter
     *    slabs hanging over the street. */
    this.add(BOX, 'paint', M(x, y, z - F * 0.034, 0, 0, 0, BW, BH, 0.008),
      { color: 0x262b26, y0: yBot, grime: 0.42, grimeH: 0.9, noise: 0.12 });
    this.add(BOX, 'paint', M(x, y, z - F * 0.013, 0, 0, 0, BW, BH, 0.024),
      { color: 0x7f8a35, y0: yBot, grime: 0.38, grimeH: 1.5, noise: 0.13 });
    this.add(BOX, 'paint', M(x, y, z + F * 0.005, 0, 0, 0, BW - 2 * BORDER, BH - 2 * BORDER, 0.03),
      { color: 0x1b1e1f, y0: yBot, grime: 0.42, grimeH: 0.85, noise: 0.11 });

    /* -- housing: three separate sections so the seams read at distance ------ */
    const cols = [0xd8241c, 0xdda022, 0x21bd55];
    const shell = 0x2c352f;
    const HW = 0.40, HD = 0.30;
    const zf = z + F * HD;                        // housing front face
    for (let i = 0; i < 3; i++) {
      const yy = y + SEC - i * SEC;
      const on = i === active;
      const base = new THREE.Color(cols[i]);

      // section body — a 0.03 gap between sections leaves the black backplate
      // showing through, which is what a segment seam actually looks like
      this.add(BOX, 'paint', M(x, yy, z + F * (HD / 2), 0, 0, 0, HW, SEC - 0.03, HD),
        { color: shell, y0: yy - SEC / 2, grime: 0.34, grimeH: 0.42, noise: 0.09 });
      // door lip around the lens opening: catches the sun as a bright edge
      this.add(BOX, 'paint', M(x, yy, z + F * (HD - 0.012), 0, 0, 0, HW + 0.018, SEC - 0.055, 0.026),
        { color: 0x333d36, y0: yy - SEC / 2, grime: 0.26, grimeH: 0.5, noise: 0.09 });

      /* lens ------------------------------------------------------------- */
      const lz = zf + F * 0.006;
      const ry = F > 0 ? 0 : Math.PI;
      if (on) {
        // Ring of saturated colour with a small hot core: read the whole lens
        // as white and it stops being a *red* light, which is the identity.
        // Keep white OUT of the ring: ACES already desaturates anything this
        // bright, and a lens whose whole face reads white has stopped being a
        // *red* light. Saturated ring, small clipped core.
        const outer = base.clone().multiplyScalar(LENS_ON * 0.9);
        this.add(DISC, 'emit', M(x, yy, lz, 0, ry, 0, 0.27, 0.27, 1),
          { color: outer.getHex(), grime: 0, noise: 0 });
        const core = base.clone().lerp(white, 0.5).multiplyScalar(LENS_ON * 1.8);
        this.add(DISC, 'emit', M(x, yy + 0.005, lz + F * 0.004, 0, ry, 0, 0.10, 0.10, 1),
          { color: core.getHex(), grime: 0, noise: 0 });
        // additive halo — works at noon too, unlike glowQuad which is dusk-only
        this.addGlow(x, yy, lz + F * 0.012, ry, 0.52, cols[i], 0.42 + 0.5 * lit);
        if (lit > 0.4) this.glowQuad(x, yy, lz + F * 0.05, 1.0, cols[i], 0.5);
      } else {
        // dark glass, not a black hole: enough body colour to be identifiable
        const off = base.clone().multiplyScalar(0.17).lerp(new THREE.Color(0x101210), 0.42);
        this.add(DISC, 'emit', M(x, yy, lz, 0, ry, 0, 0.27, 0.27, 1),
          { color: off.getHex(), grime: 0, noise: 0 });
      }
      // sky glint, up-left toward the sun — on every lens, lit or not
      this.addGlow(x - 0.042, yy + 0.05, lz + F * 0.016, ry, 0.085, 0xcfe4ff, on ? 0.35 : 0.6);
      // bezel ring: the metal collar the lens is screwed into
      this.add(ring(0.135, 0.158, 18), 'paint', M(x, yy, zf + F * 0.003, 0, ry, 0, 1, 1, 1),
        { color: 0x4a544c, grime: 0.2, grimeH: 0.4, y0: yy - 0.16, noise: 0.06 });

      /* visor — a short flared tunnel, wide mouth so the lens stays open ---- */
      this.add(cyl(0.186, 0.150, 12, true), 'paint',
        M(x, yy + 0.028, zf + F * 0.072, F * (Math.PI / 2 + 0.20), 0, 0, 1, 0.145, 1),
        { color: 0x252d27, y0: yy - 0.18, grime: 0.3, grimeH: 0.42, noise: 0.09 });
    }

    /* -- hardware: hanger bracket and the bolt strip down the back ---------- */
    this.add(BOX, 'steel', M(x, y + BH / 2 + 0.07, z + F * 0.06, 0, 0, 0, 0.2, 0.14, 0.18),
      { color: 0x555d55, y0: y + BH / 2, grime: 0.3, grimeH: 0.3, noise: 0.08 });
    this.add(BOX, 'paint', M(x, y, z - F * 0.03, 0, 0, 0, 0.12, BH - 0.14, 0.05),
      { color: 0x232a25, y0: yBot, grime: 0.4, grimeH: 1.0, noise: 0.08 });
  }

  /** Additive quad that works in daylight (glowQuad is gated to lit scenes). */
  addGlow(x, y, z, ry, size, color, strength) {
    const c = new THREE.Color(color).multiplyScalar(strength);
    this.add(PLANE, 'glow', M(x, y, z, 0, ry, 0, size, size, 1),
      { color: c.getHex(), grime: 0, noise: 0 });
  }

  /**
   * Mast-arm signal on a corner: head over the roadway, head on the pole,
   * pedestrian countdown, and a green street-name blade at the arm tip.
   */
  trafficSignal(x, z, y0, side, face, opts = {}) {
    const r = this.rng;
    const col = PAL.poleGreen;
    const H = 5.85;
    const armDir = -side;
    const reach = opts.reach || 5.6 + r() * 0.8;
    const active = opts.active === undefined ? 0 : opts.active;

    this.add(cyl(0.26, 0.32, 10), 'concrete', M(x, y0 + 0.18, z, 0, 0, 0, 1, 0.36, 1),
      { color: PAL.concrete, y0, grime: 0.55, grimeH: 0.5, uvRepeat: [2, 0.4] });
    this.add(cyl(0.115, 0.19, 12), 'paint', M(x, y0 + 0.36 + H / 2, z, 0, 0, 0, 1, H, 1),
      { color: col, y0, grime: 0.34, grimeH: 1.8, uvRepeat: [2, H / 2.4] });

    const top = y0 + 0.36 + H;
    const pts = [];
    for (let i = 0; i <= 5; i++) {
      const t = i / 5;
      pts.push([x + armDir * reach * t, top - 0.5 + 0.34 * Math.sin(t * Math.PI * 0.55), z]);
    }
    this.tube(pts, 0.082, 'paint',
      { color: col, y0: top - 1.6, grime: 0.16, grimeH: 1.8, noise: 0.08, uvRepeat: [1, 4] });
    const tipY = top - 0.5 + 0.34 * Math.sin(Math.PI * 0.55);

    // Hanger length is head half-height + bracket, so the head sits directly
    // under the arm. Combined with H above this puts the bottom of the head at
    // ~4.8 m over the roadway (MUTCD minimum is 4.6 m) and — the reason the
    // number matters — keeps all three lenses inside the on-foot frustum at the
    // closest corner. Hang it any higher and the top two lenses crop away, and
    // no amount of lens brightness can make a one-lens stub read as a signal.
    this.signalHead(x + armDir * reach * 0.94, tipY - 0.79, z, face, active);
    this.signalHead(x + armDir * 0.36, top - 2.35, z, face, active);

    // pedestrian head — countdown box with a hood, not a flat tile
    const px = x + side * 0.3;
    const py = y0 + 3.25;
    this.add(BOX, 'paint', M(px, py, z, 0, 0, 0, 0.46, 0.5, 0.3),
      { color: 0x24292a, y0: py - 0.25, grime: 0.4, grimeH: 0.45, noise: 0.09 });
    this.add(BOX, 'paint', M(px, py + 0.28, z + face * 0.07, 0, 0, 0, 0.5, 0.06, 0.44),
      { color: 0x1b201f, y0: py, grime: 0.25, grimeH: 0.4, noise: 0.07 });
    const lit = this.mood.lightLevel;
    this.add(PLANE, 'emit', M(px, py, z + face * 0.16, 0, face > 0 ? 0 : Math.PI, 0, 0.3, 0.34, 1),
      { color: lit > 0.4 ? 0xe8801e : 0x2a1a10, grime: 0, noise: 0 });
    // the raised hand is on in daylight too — a dead ped head reads as broken
    this.addGlow(px - side * 0.05, py + 0.03, z + face * 0.18, face > 0 ? 0 : Math.PI, 0.26,
      0xff8c1e, 0.7 + 0.5 * lit);

    // street-name blade at the arm tip, readable from the roadway
    const nm = this.art.streetNames[(r() * this.art.streetNames.length) | 0];
    const bx = x + armDir * reach * 0.6;
    this.add(PLANE, 'sign', M(bx, tipY + 0.28, z + 0.03, 0, 0, 0, 1.7, 0.37, 1),
      { uvRect: nm, color: 0xf0efe8, grime: 0.28, grimeH: 0.42, y0: tipY + 0.09, noise: 0.07 });
    this.add(PLANE, 'sign', M(bx, tipY + 0.28, z - 0.03, 0, Math.PI, 0, 1.7, 0.37, 1),
      { uvRect: nm, color: 0xf0efe8, grime: 0.28, grimeH: 0.42, y0: tipY + 0.09, noise: 0.07 });
    this.add(BOX, 'paint', M(bx, tipY + 0.28, z, 0, 0, 0, 1.7, 0.37, 0.03),
      { color: 0x1c4a30, grime: 0.35, grimeH: 0.4, y0: tipY + 0.09, noise: 0.08 });

    this.contact(x, z, y0, 0.6, 0.6);
  }

  /* --------------------------------------------------------- utility pole -- */

  utilityPole(x, z, y0, side, opts = {}) {
    const r = this.rng;
    const H = opts.height || 11.0 + r() * 1.6;
    const rb = 0.20;
    this.add(cyl(0.125, rb, 10), 'wood', M(x, y0 + H / 2 - 0.2, z, 0, 0, 0, 1, H, 1), {
      color: PAL.wood, y0, grime: 0.42, grimeH: 2.4, uvRepeat: [1.4, H / 3.0], noise: 0.10,
    });

    const anchors = [];
    const arms = opts.arms === undefined ? 2 : opts.arms;
    for (let a = 0; a < arms; a++) {
      const ay = y0 + H - 0.55 - a * 1.15;
      const len = 2.5 - a * 0.3;
      this.add(BOX, 'wood', M(x, ay, z, 0, 0, 0, len, 0.11, 0.10),
        { color: 0x5f4c3d, y0: ay - 0.06, grime: 0.34, grimeH: 0.13, noise: 0.13, uvRepeat: [3, 0.4] });
      this.add(BOX, 'steel', M(x - len * 0.23, ay - 0.3, z, 0, 0, 0.7, 0.7, 0.03, 0.05),
        { color: 0x54595b, y0: ay - 0.55, grime: 0.4, grimeH: 0.5, noise: 0.10 });
      this.add(BOX, 'steel', M(x + len * 0.23, ay - 0.3, z, 0, 0, -0.7, 0.7, 0.03, 0.05),
        { color: 0x54595b, y0: ay - 0.55, grime: 0.4, grimeH: 0.5, noise: 0.10 });
      for (let i = 0; i < 4; i++) {
        const ox = (i / 3 - 0.5) * len * 0.9;
        this.add(cyl(0.032, 0.042, 6), 'steel', M(x + ox, ay + 0.11, z, 0, 0, 0, 1, 0.11, 1),
          { color: 0x62676a, y0: ay + 0.05, grime: 0.38, grimeH: 0.14, noise: 0.10 });
        this.add(cyl(0.052, 0.068, 8), 'paint', M(x + ox, ay + 0.21, z, 0, 0, 0, 1, 0.12, 1),
          { color: 0x6f8a76, y0: ay + 0.15, grime: 0.30, grimeH: 0.14, noise: 0.12 });
        anchors.push([x + ox, ay + 0.27, z]);
      }
    }
    // telco / service level
    anchors.push([x + 0.06, y0 + H - 3.3, z]);
    anchors.push([x - 0.06, y0 + H - 3.9, z]);

    if (opts.transformer) {
      this.add(cyl(0.33, 0.33, 10), 'paint', M(x + side * 0.44, y0 + H - 3.5, z, 0, 0, 0, 1, 1.05, 1),
        { color: 0x8b8e8a, grime: 0.2, grimeH: 6, noise: 0.07, uvRepeat: [2, 1] });
      this.add(cyl(0.35, 0.3, 10), 'paint', M(x + side * 0.44, y0 + H - 2.93, z, 0, 0, 0, 1, 0.12, 1),
        { color: 0x7c7f7c, y0: y0 + H - 2.99, grime: 0.28, grimeH: 0.14, noise: 0.09 });
      this.add(BOX, 'steel', M(x + side * 0.2, y0 + H - 3.5, z, 0, 0, 0, 0.4, 0.95, 0.06),
        { color: 0x6a6f70, y0: y0 + H - 3.98, grime: 0.4, grimeH: 1.0, noise: 0.10 });
    }
    if (r() < 0.55) {
      const rect = this.art.blades[(r() * this.art.blades.length) | 0];
      this.add(PLANE, 'sign',
        M(x + side * (rb + 0.006), y0 + 1.9 + r() * 0.7, z, 0, side * Math.PI / 2, (r() - 0.5) * 0.24, 0.32, 0.42, 1),
        { uvRect: rect, color: 0xb0a894, grime: 0.1, grimeH: 4, noise: 0.12 });
    }
    this.contact(x, z, y0, 0.45, 0.45);
    return { x, z, y0, top: y0 + H, anchors };
  }

  /* -------------------------------------------------------------- hydrant -- */

  hydrant(x, z, y0) {
    const r = this.rng;
    const scheme = r();
    const body = scheme < 0.45 ? PAL.hydrantRed : scheme < 0.75 ? PAL.hydrantWhite : 0xb3a63c;
    const bonnet = scheme < 0.45 ? 0xc4beb0 : scheme < 0.75 ? PAL.hydrantBlue : 0x30406e;
    this.add(cyl(0.19, 0.24, 10), 'paint', M(x, y0 + 0.06, z, 0, 0, 0, 1, 0.12, 1), { color: 0x4a4a46, y0, grime: 0.6, grimeH: 0.3 });
    this.add(cyl(0.15, 0.185, 10), 'paint', M(x, y0 + 0.36, z, 0, 0, 0, 1, 0.5, 1), { color: body, y0, grime: 0.4, grimeH: 0.55, uvRepeat: [2, 0.6] });
    this.add(cyl(0.175, 0.15, 10), 'paint', M(x, y0 + 0.655, z, 0, 0, 0, 1, 0.1, 1), { color: body, y0, grime: 0.25, grimeH: 0.7 });
    for (const s of [-1, 1]) {
      this.add(cyl(0.072, 0.084, 8), 'paint', M(x + s * 0.17, y0 + 0.46, z, 0, 0, Math.PI / 2, 1, 0.15, 1),
        { color: bonnet, y0, grime: 0.2, grimeH: 0.7 });
    }
    this.add(sph(10, 6), 'paint', M(x, y0 + 0.74, z, 0, 0, 0, 0.34, 0.3, 0.34), { color: bonnet, y0, grime: 0.15, grimeH: 0.9 });
    this.add(cyl(0.048, 0.06, 6), 'paint', M(x, y0 + 0.885, z, 0, 0, 0, 1, 0.1, 1), { color: bonnet, y0, grime: 0.1 });
    this.contact(x, z, y0, 0.32, 0.32);
  }

  /* -------------------------------------------------------- parking meter -- */

  parkingMeter(x, z, y0, ry) {
    this.add(cyl(0.145, 0.175, 8), 'concrete', M(x, y0 + 0.03, z, 0, 0, 0, 1, 0.06, 1), { color: 0x8e8b83, y0, grime: 0.55, grimeH: 0.3 });
    this.add(cyl(0.034, 0.044, 8), 'paint', M(x, y0 + 0.62, z, 0, 0, 0, 1, 1.22, 1), { color: PAL.meterBody, y0, grime: 0.42, grimeH: 0.9, uvRepeat: [1, 2] });
    this.add(BOX, 'paint', M(x, y0 + 1.43, z, 0, ry, 0, 0.18, 0.42, 0.15), { color: PAL.meterBody, y0, grime: 0.16, grimeH: 1.5 });
    this.add(BOX, 'paint', M(x, y0 + 1.65, z, 0, ry, 0, 0.2, 0.05, 0.17), { color: 0x2a2d30, y0, grime: 0.1 });
    const lit = this.mood.lightLevel;
    this.add(PLANE, 'emit', M(x + Math.sin(ry) * 0.077, y0 + 1.48, z + Math.cos(ry) * 0.077, 0, ry, 0, 0.11, 0.13, 1),
      { color: lit > 0.4 ? 0x35c878 : 0x1d2a24, grime: 0, noise: 0 });
    this.contact(x, z, y0, 0.18, 0.18, 0.7);
  }

  /* ------------------------------------------------------ newspaper boxes -- */

  newsboxRow(x, z, y0, ry, n) {
    const r = this.rng;
    const w = 0.44;
    const dirX = Math.cos(ry), dirZ = -Math.sin(ry);   // along the row
    const nx = Math.sin(ry), nz = Math.cos(ry);        // facing
    for (let i = 0; i < n; i++) {
      const off = (i - (n - 1) / 2) * (w + 0.06);
      const px = x + dirX * off;
      const pz = z + dirZ * off;
      const rect = this.art.newsboxes[(r() * this.art.newsboxes.length) | 0];
      const bodyCol = [0x2c5c95, 0xa8322b, 0xb59a35, 0x357544][(r() * 4) | 0];
      for (const a of [-0.16, 0.16]) for (const b of [-0.16, 0.16]) {
        this.add(BOX, 'steel', M(px + dirX * a + nx * b, y0 + 0.14, pz + dirZ * a + nz * b, 0, ry, 0, 0.045, 0.28, 0.045),
          { color: 0x4c5052, y0, grime: 0.65, grimeH: 0.3 });
      }
      this.add(BOX, 'paint', M(px, y0 + 0.85, pz, 0, ry, 0, w, 1.14, 0.42), { color: bodyCol, y0, grime: 0.3, grimeH: 1.1, uvRepeat: [1, 2] });
      this.add(BOX, 'paint', M(px, y0 + 1.45, pz, -0.26, ry, 0, w + 0.02, 0.06, 0.46), { color: bodyCol, y0, grime: 0.14 });
      this.add(PLANE, 'sign', M(px + nx * 0.213, y0 + 0.86, pz + nz * 0.213, 0, ry, 0, w * 0.94, 1.06, 1),
        { uvRect: rect, color: 0xffffff, grime: 0.2, grimeH: 1.1, y0, noise: 0.05 });
    }
    this.contact(x, z, y0, Math.abs(dirX) * n * 0.28 + 0.3, Math.abs(dirZ) * n * 0.28 + 0.3);
  }

  /* ---------------------------------------------------------- bus shelter -- */

  busShelter(x, z, y0, side) {
    const w = 4.4, d = 1.5, h = 2.55;
    const col = PAL.poleGreen;
    const inward = -side;               // toward the roadway
    for (const oz of [-w / 2 + 0.1, w / 2 - 0.1]) {
      for (const ox of [-d / 2 + 0.06, d / 2 - 0.06]) {
        this.add(cyl(0.05, 0.055, 8), 'paint', M(x + ox, y0 + h / 2, z + oz, 0, 0, 0, 1, h, 1),
          { color: col, y0, grime: 0.4, grimeH: 1.3, uvRepeat: [1, 2] });
      }
    }
    this.add(BOX, 'paint', M(x, y0 + h + 0.06, z, 0, 0, 0, d + 0.6, 0.09, w + 0.3),
      { color: 0x2b332f, y0: y0 + h + 0.02, grime: 0.34, grimeH: 0.1, noise: 0.10 });
    this.add(BOX, 'paint', M(x + inward * (d / 2 + 0.26), y0 + h - 0.03, z, 0, 0, 0, 0.09, 0.18, w + 0.3),
      { color: 0x2b332f, y0: y0 + h - 0.12, grime: 0.38, grimeH: 0.2, noise: 0.09 });
    this.add(PLANE, 'glass', M(x - inward * d / 2, y0 + 1.55, z, 0, Math.PI / 2, 0, w - 0.35, 1.9, 1), { color: 0xc6d6dc, grime: 0, noise: 0.03 });
    this.add(PLANE, 'glass', M(x, y0 + 1.55, z - w / 2 + 0.12, 0, 0, 0, d - 0.2, 1.9, 1), { color: 0xc6d6dc, grime: 0, noise: 0.03 });

    // lit ad panel at the far end
    this.add(BOX, 'paint', M(x, y0 + 1.5, z + w / 2 - 0.14, 0, 0, 0, d - 0.12, 2.05, 0.13), { color: 0x252b28, y0, grime: 0.2, grimeH: 1.4 });
    const lit = this.mood.lightLevel;
    this.add(PLANE, 'sign', M(x, y0 + 1.5, z + w / 2 - 0.215, 0, Math.PI, 0, d - 0.34, 1.85, 1),
      { uvRect: this.art.ad, color: 0xffffff, grime: 0, noise: 0.02 });
    this.add(PLANE, 'sign', M(x, y0 + 1.5, z + w / 2 - 0.065, 0, 0, 0, d - 0.34, 1.85, 1),
      { uvRect: this.art.ad, color: 0xffffff, grime: 0, noise: 0.02 });
    if (lit > 0.4) {
      this.glowQuad(x, y0 + 1.5, z + w / 2 - 0.3, 2.4, 0xcadcff, 0.34);
      this.glowQuad(x, y0 + h - 0.2, z, 3.2, 0xffe2b0, 0.22);
    }

    this.add(BOX, 'paint', M(x - inward * 0.3, y0 + 0.47, z, 0, 0, 0, 0.46, 0.07, w - 1.2), { color: 0x3c4a3f, y0, grime: 0.3, grimeH: 1.0 });
    for (const oz of [-w / 2 + 0.75, 0, w / 2 - 0.75]) {
      this.add(BOX, 'steel', M(x - inward * 0.3, y0 + 0.23, z + oz, 0, 0, 0, 0.38, 0.44, 0.05), { color: 0x4a5250, y0, grime: 0.55, grimeH: 0.5 });
    }
    this.add(cyl(0.035, 0.042, 6), 'paint', M(x + inward * (d / 2 + 0.55), y0 + 1.6, z - w / 2 - 0.5, 0, 0, 0, 1, 3.2, 1),
      { color: col, y0, grime: 0.45, grimeH: 1.1 });
    this.add(BOX, 'paint', M(x + inward * (d / 2 + 0.55), y0 + 3.15, z - w / 2 - 0.5, 0, 0, 0, 0.05, 0.5, 0.36),
      { color: 0xa8241f, y0: y0 + 2.9, grime: 0.3, grimeH: 0.5, noise: 0.09 });
    this.contact(x, z, y0, d * 0.75, w * 0.55, 0.85);
  }

  /* ------------------------------------------------------ bins and refuse -- */

  trashCan(x, z, y0) {
    const r = this.rng;
    this.add(cyl(0.30, 0.27, 12), 'paint', M(x, y0 + 0.48, z, 0, 0, 0, 1, 0.96, 1), { color: PAL.trashGreen, y0, grime: 0.45, grimeH: 0.9, uvRepeat: [2, 1] });
    this.add(cyl(0.32, 0.31, 12), 'paint', M(x, y0 + 1.0, z, 0, 0, 0, 1, 0.11, 1), { color: 0x1f2c24, y0, grime: 0.14 });
    this.add(sph(12, 6), 'paint', M(x, y0 + 1.06, z, 0, 0, 0, 0.62, 0.3, 0.62), { color: 0x1f2c24, y0, grime: 0.12 });
    const a = r() * TAU;
    this.add(BOX, 'dark', M(x + Math.cos(a) * 0.28, y0 + 0.86, z + Math.sin(a) * 0.28, 0, -a, 0, 0.12, 0.26, 0.34), { color: 0x101512, grime: 0 });
    if (r() < 0.5) this.add(sph(8, 6), 'dark', M(x + (r() - 0.5) * 0.2, y0 + 1.16, z + (r() - 0.5) * 0.2, r(), r() * TAU, 0, 0.42, 0.3, 0.38), { color: PAL.bagBlack, grime: 0 });
    this.contact(x, z, y0, 0.38, 0.38);
  }

  dumpster(x, z, y0, ry) {
    const r = this.rng;
    const col = r() < 0.5 ? PAL.dumpsterGreen : PAL.dumpsterBlue;
    const w = 1.9, d = 1.3, h = 1.25;
    this.add(BOX, 'paint', M(x, y0 + h / 2 + 0.12, z, 0, ry, 0, w, h, d), { color: col, y0, grime: 0.5, grimeH: 1.2, uvRepeat: [3, 2], noise: 0.10 });
    const cx = Math.cos(ry), sz = Math.sin(ry);
    this.add(BOX, 'paint', M(x + cx * w * 0.24, y0 + h + 0.21, z - sz * w * 0.24, 0.07, ry, 0, w * 0.5, 0.07, d + 0.08), { color: col, y0, grime: 0.22, grimeH: 2 });
    this.add(BOX, 'paint', M(x - cx * w * 0.24, y0 + h + 0.24, z + sz * w * 0.24, -0.07, ry, 0, w * 0.5, 0.07, d + 0.08), { color: col, y0, grime: 0.22, grimeH: 2 });
    this.add(BOX, 'steel', M(x, y0 + 0.92, z, 0, ry, 0, w + 0.04, 0.06, d + 0.04), { color: 0x4e5750, y0, grime: 0.32, grimeH: 1.3 });
    for (const a of [-0.72, 0.72]) for (const b of [-0.48, 0.48]) {
      this.add(cyl(0.09, 0.09, 8), 'dark',
        M(x + cx * a + sz * b, y0 + 0.09, z - sz * a + cx * b, 0, 0, Math.PI / 2, 1, 0.07, 1),
        { color: 0x17191a, y0, grime: 0.4, grimeH: 0.2 });
    }
    this.contact(x, z, y0, Math.abs(cx) * w * 0.6 + 0.4, Math.abs(sz) * w * 0.6 + 0.5, 1);
  }

  trashBags(x, z, y0, n) {
    const r = this.rng;
    for (let i = 0; i < n; i++) {
      const px = x + (r() - 0.5) * 1.4;
      const pz = z + (r() - 0.5) * 1.1;
      const s = 0.32 + r() * 0.24;
      const col = r() < 0.75 ? PAL.bagBlack : 0x3c4a3e;
      this.add(sph(9, 7), 'dark', M(px, y0 + s * 0.52, pz, r() * 0.4, r() * TAU, r() * 0.35, s * 1.3, s * 1.05, s * 1.12),
        { color: col, y0, grime: 0.35, grimeH: 0.4, noise: 0.14 });
      this.add(sph(6, 5), 'dark', M(px + (r() - 0.5) * 0.14, y0 + s * 1.0, pz + (r() - 0.5) * 0.14, 0, 0, 0, 0.14, 0.22, 0.14), { color: col, grime: 0 });
    }
    for (let i = 0; i < 2; i++) {
      this.add(BOX, 'concrete', M(x + (r() - 0.5) * 1.6, y0 + 0.09 + i * 0.17, z + (r() - 0.5) * 1.2, 0, r() * TAU, (r() - 0.5) * 0.18, 0.55 + r() * 0.45, 0.15, 0.42 + r() * 0.3),
        { color: 0x9c8465, y0, grime: 0.5, grimeH: 0.5, noise: 0.13, uvRepeat: [1, 1] });
    }
    this.contact(x, z, y0, 1.05, 0.85, 0.9);
  }

  /* ------------------------------------------------------------- signage -- */

  /**
   * Projecting blade sign: its face normal runs along the street, so it is
   * exactly the shape you read walking down a commercial block.
   */
  bladeSign(fx, z, y0, side, opts = {}) {
    const r = this.rng;
    const y = y0 + (opts.y || 4.0 + r() * 0.6);
    const w = opts.w || 1.6 + r() * 0.6;
    const h = opts.h || 0;
    const hh = h || w * 0.5;
    const out = -side;
    const rect = this.art.blades[(r() * this.art.blades.length) | 0];
    const cx = fx + out * (w / 2 + 0.3);

    this.add(BOX, 'steel', M(fx + out * (w * 0.5 + 0.3), y + hh / 2 + 0.2, z, 0, 0, 0, w + 0.55, 0.055, 0.055),
      { color: 0x2d3134, y0: y + hh / 2 + 0.17, grime: 0.36, grimeH: 0.07, noise: 0.10 });
    this.add(cyl(0.02, 0.02, 5), 'steel', M(fx + out * 0.36, y + hh * 0.75, z, 0, 0, 0, 1, 0.5, 1),
      { color: 0x2d3134, y0: y + hh * 0.5, grime: 0.36, grimeH: 0.5, noise: 0.10 });
    this.add(cyl(0.02, 0.02, 5), 'steel', M(cx + out * (w * 0.42), y + hh * 0.75, z, 0, 0, 0, 1, 0.5, 1),
      { color: 0x2d3134, y0: y + hh * 0.5, grime: 0.36, grimeH: 0.5, noise: 0.10 });
    this.add(PLANE, 'sign', M(cx, y, z + 0.031, 0, 0, 0, w, hh, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.04 });
    this.add(PLANE, 'sign', M(cx, y, z - 0.031, 0, Math.PI, 0, w, hh, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.04 });
    this.add(BOX, 'paint', M(cx, y, z, 0, 0, 0, w + 0.04, hh + 0.04, 0.06),
      { color: 0x2b2b2c, y0: y - hh / 2, grime: 0.34, grimeH: hh * 0.6, noise: 0.09 });
    if (this.mood.lightLevel > 0.4 && r() < 0.7) this.glowQuad(cx, y, z, w * 1.6, 0xffc98a, 0.4);
  }

  /** Flat sign band above a storefront, with gooseneck lamps. */
  wallSign(fx, z, y0, side, opts = {}) {
    const r = this.rng;
    const rect = this.art.walls[(r() * this.art.walls.length) | 0];
    const w = opts.w || 5.0 + r() * 2.6;
    const h = opts.h || 1.0 + r() * 0.3;
    const y = y0 + (opts.y || 4.6 + r() * 0.5);
    const out = -side;
    this.add(BOX, 'paint', M(fx + out * 0.1, y, z, 0, 0, 0, 0.18, h + 0.16, w + 0.18), { color: 0x2f2e2c, grime: 0.1, grimeH: 8, noise: 0.05 });
    this.add(PLANE, 'sign', M(fx + out * 0.2, y, z, 0, out * Math.PI / 2, 0, w, h, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.04 });
    for (let i = -1; i <= 1; i += 2) {
      const lz = z + i * w * 0.28;
      this.tube([
        [fx + out * 0.06, y + h * 0.5, lz],
        [fx + out * 0.22, y + h * 0.95, lz],
        [fx + out * 0.66, y + h * 0.84, lz],
      ], 0.028, 'paint', { color: 0x2c302f, y0: y + h * 0.4, grime: 0.34, grimeH: 0.6, noise: 0.09 });
      this.add(cyl(0.12, 0.05, 10), 'paint', M(fx + out * 0.72, y + h * 0.78, lz, Math.PI, 0, 0, 1, 0.16, 1),
        { color: 0x2c302f, y0: y + h * 0.7, grime: 0.34, grimeH: 0.18, noise: 0.09 });
      if (this.mood.lightLevel > 0.4) {
        this.add(DISC, 'emit', M(fx + out * 0.72, y + h * 0.70, lz, -Math.PI / 2, 0, 0, 0.2, 0.2, 1), { color: 0xffe6b6, grime: 0, noise: 0 });
        this.glowQuad(fx + out * 0.72, y + h * 0.70, lz, 1.6, 0xffca82, 0.45);
      }
    }
  }

  /** Tall vertical projecting sign — the SF hotel blade that breaks the skyline. */
  verticalSign(fx, z, y0, side, opts = {}) {
    const r = this.rng;
    const rect = this.art.verticals[(r() * this.art.verticals.length) | 0];
    const w = opts.w || 1.3;
    const h = opts.h || 5.4 + r() * 2.0;
    const yb = y0 + (opts.y || 4.8);
    const out = -side;
    const cx = fx + out * (w / 2 + 0.45);
    this.add(PLANE, 'sign', M(cx, yb + h / 2, z + 0.05, 0, 0, 0, w, h, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.03 });
    this.add(PLANE, 'sign', M(cx, yb + h / 2, z - 0.05, 0, Math.PI, 0, w, h, 1), { uvRect: rect, color: 0xffffff, grime: 0, noise: 0.03 });
    this.add(BOX, 'paint', M(cx, yb + h / 2, z, 0, 0, 0, w + 0.05, h + 0.05, 0.1),
      { color: 0x27272b, y0: yb, grime: 0.36, grimeH: h * 0.5, noise: 0.09 });
    for (const ty of [yb + h * 0.1, yb + h * 0.88]) {
      this.add(BOX, 'steel', M(fx + out * (w * 0.5 + 0.24), ty, z, 0, 0, 0, w + 0.55, 0.07, 0.07),
        { color: 0x2b2f31, y0: ty - 0.05, grime: 0.36, grimeH: 0.1, noise: 0.10 });
    }
    if (this.mood.lightLevel > 0.4) this.glowQuad(cx, yb + h / 2, z, h * 0.85, 0xffb867, 0.4);
  }

  /** Fabric awning over a storefront. */
  awning(fx, z, y0, side, opts = {}) {
    const r = this.rng;
    const spec = this.art.awnings[(r() * this.art.awnings.length) | 0];
    const w = opts.w || 3.6 + r() * 2.4;
    const proj = opts.proj || 1.5 + r() * 0.55;
    const drop = 0.6;
    const yHigh = y0 + (opts.y || 3.5 + r() * 0.4);
    const out = -side;
    const len = Math.hypot(proj, drop);
    const rz = Math.atan2(-drop, out * proj);
    const midX = fx + out * proj * 0.5;
    const midY = yHigh - drop * 0.5;

    this.add(BOX, 'fabric', M(midX, midY, z, 0, 0, rz, len, 0.05, w),
      { uvRect: spec.rect, color: 0xffffff, grime: 0, noise: 0.05 });
    // valance
    this.add(BOX, 'paint', M(fx + out * proj, yHigh - drop - 0.19, z, 0, 0, 0, 0.05, 0.38, w),
      { color: spec.a, grime: 0, noise: 0.06 });
    // frame
    for (const s of [-1, 1]) {
      const lz = z + s * w * 0.5;
      this.add(BOX, 'steel', M(midX, midY - 0.04, lz, 0, 0, rz, len, 0.045, 0.045),
        { color: 0x33383a, y0: yHigh - drop - 0.1, grime: 0.34, grimeH: drop + 0.2, noise: 0.09 });
      this.add(BOX, 'steel', M(fx + out * proj, yHigh - drop - 0.02, lz, 0, 0, 0, 0.05, 0.36, 0.05),
        { color: 0x33383a, y0: yHigh - drop - 0.2, grime: 0.38, grimeH: 0.4, noise: 0.09 });
    }
    this.add(BOX, 'steel', M(fx + out * proj, yHigh - drop + 0.02, z, 0, 0, 0, 0.06, 0.06, w),
      { color: 0x33383a, y0: yHigh - drop - 0.02, grime: 0.34, grimeH: 0.08, noise: 0.09 });
  }

  /* ------------------------------------------------------ small furniture -- */

  regulationSign(x, z, y0, ry, kind) {
    const r = this.rng;
    const h = 2.3 + r() * 0.25;
    this.add(cyl(0.026, 0.032, 6), 'steel', M(x, y0 + h / 2, z, 0, 0, 0, 1, h, 1), { color: PAL.galv, y0, grime: 0.45, grimeH: 1.1, uvRepeat: [1, 2] });
    const rect = this.art.parking[kind % this.art.parking.length];
    this.add(PLANE, 'sign', M(x + Math.sin(ry) * 0.014, y0 + h - 0.44, z + Math.cos(ry) * 0.014, 0, ry, 0, 0.44, 0.64, 1),
      { uvRect: rect, color: 0xffffff, grime: 0.06, grimeH: 8, noise: 0.04 });
    this.add(BOX, 'paint', M(x, y0 + h - 0.44, z, 0, ry, 0, 0.44, 0.64, 0.022),
      { color: 0xb2b2ab, y0: y0 + h - 0.76, grime: 0.3, grimeH: 0.42, noise: 0.09 });
    this.contact(x, z, y0, 0.13, 0.13, 0.6);
  }

  bollard(x, z, y0) {
    this.add(cyl(0.072, 0.084, 10), 'paint', M(x, y0 + 0.44, z, 0, 0, 0, 1, 0.88, 1), { color: 0x2f3a34, y0, grime: 0.45, grimeH: 0.6, uvRepeat: [1, 1] });
    this.add(sph(10, 6), 'paint', M(x, y0 + 0.9, z, 0, 0, 0, 0.17, 0.14, 0.17), { color: 0x2f3a34, y0, grime: 0.2 });
    this.contact(x, z, y0, 0.14, 0.14, 0.7);
  }

  mailbox(x, z, y0, ry) {
    const nx = Math.sin(ry), nz = Math.cos(ry);
    this.add(BOX, 'paint', M(x, y0 + 0.72, z, 0, ry, 0, 0.62, 0.98, 0.54), { color: 0x1f4a86, y0, grime: 0.35, grimeH: 1.0, uvRepeat: [2, 2] });
    this.add(sph(12, 6), 'paint', M(x, y0 + 1.21, z, 0, ry, 0, 0.62, 0.42, 0.54), { color: 0x1f4a86, y0, grime: 0.2, grimeH: 1.5 });
    this.add(BOX, 'dark', M(x + nx * 0.28, y0 + 1.12, z + nz * 0.28, 0, ry, 0, 0.42, 0.22, 0.06),
      { color: 0x141b26, y0, grime: 0.35, grimeH: 1.2, noise: 0.08 });
    for (const a of [-0.2, 0.2]) {
      this.add(BOX, 'steel', M(x + Math.cos(ry) * a, y0 + 0.12, z - Math.sin(ry) * a, 0, ry, 0, 0.08, 0.24, 0.32), { color: 0x394046, y0, grime: 0.6, grimeH: 0.3 });
    }
    this.contact(x, z, y0, 0.4, 0.36);
  }

  bikeRack(x, z, y0, ry) {
    const dirX = Math.cos(ry), dirZ = -Math.sin(ry);
    const pts = [];
    for (let i = 0; i <= 12; i++) {
      const t = i / 12;
      const a = Math.PI * t;
      pts.push([x - dirX * Math.cos(a) * 0.42, y0 + Math.sin(a) * 0.88, z - dirZ * Math.cos(a) * 0.42]);
    }
    this.tube(pts, 0.034, 'steel', { color: PAL.galv, grime: 0.3, grimeH: 0.7, y0 });
    this.contact(x, z, y0, Math.abs(dirX) * 0.5 + 0.12, Math.abs(dirZ) * 0.5 + 0.12, 0.5);
  }

  utilityBox(x, z, y0, ry) {
    const r = this.rng;
    const w = 0.95 + r() * 0.5, h = 1.15 + r() * 0.35, d = 0.5 + r() * 0.2;
    this.add(BOX, 'paint', M(x, y0 + h / 2 + 0.05, z, 0, ry, 0, w, h, d), { color: 0x6f7469, y0, grime: 0.42, grimeH: 1.1, uvRepeat: [2, 2], noise: 0.08 });
    this.add(BOX, 'paint', M(x, y0 + h + 0.09, z, 0, ry, 0, w + 0.06, 0.07, d + 0.06), { color: 0x62675e, y0, grime: 0.15, grimeH: 2 });
    this.add(BOX, 'concrete', M(x, y0 + 0.03, z, 0, ry, 0, w + 0.3, 0.06, d + 0.3), { color: 0x94918a, y0, grime: 0.6, grimeH: 0.2 });
    this.contact(x, z, y0, w * 0.7, d * 0.9);
  }

  planter(x, z, y0) {
    const r = this.rng;
    this.add(cyl(0.44, 0.36, 10), 'concrete', M(x, y0 + 0.3, z, 0, r() * TAU, 0, 1, 0.6, 1), { color: 0x8f8b80, y0, grime: 0.5, grimeH: 0.8, uvRepeat: [2, 1] });
    this.add(cyl(0.46, 0.46, 10), 'concrete', M(x, y0 + 0.62, z, 0, 0, 0, 1, 0.08, 1), { color: 0x99958a, y0, grime: 0.3, grimeH: 1.2 });
    this.add(cyl(0.4, 0.4, 10), 'dark', M(x, y0 + 0.6, z, 0, 0, 0, 1, 0.06, 1), { color: 0x2a2318, grime: 0 });
    for (let i = 0; i < 8; i++) {
      const a = r() * TAU, rad = r() * 0.34;
      this.add(sph(6, 5), 'shrub', M(x + Math.cos(a) * rad, y0 + 0.76 + r() * 0.26, z + Math.sin(a) * rad, r(), r() * TAU, 0, 0.36 + r() * 0.22, 0.3, 0.34),
        { color: 0x4e6540, grime: 0, noise: 0.24 });
    }
    this.contact(x, z, y0, 0.52, 0.52);
  }

  /** Metal tree grate + soil: what SF sidewalk trees actually sit in. */
  treeWell(x, z, y0, guard) {
    const s = 1.35;
    this.add(BOX, 'dark', M(x, y0 + 0.012, z, 0, 0, 0, s, 0.02, s), { color: 0x241d16, grime: 0, noise: 0.16 });
    for (const [ox, oz, sx, sz] of [[-s / 2, 0, 0.13, s], [s / 2, 0, 0.13, s], [0, -s / 2, s, 0.13], [0, s / 2, s, 0.13]]) {
      this.add(BOX, 'steel', M(x + ox, y0 + 0.032, z + oz, 0, 0, 0, sx, 0.055, sz), { color: 0x4b4a45, y0, grime: 0.55, grimeH: 0.2, noise: 0.08 });
    }
    for (let i = -2; i <= 2; i++) {
      this.add(BOX, 'steel', M(x + i * 0.24, y0 + 0.028, z, 0, 0, 0, 0.05, 0.045, s - 0.22), { color: 0x4b4a45, y0, grime: 0.55, grimeH: 0.2, noise: 0.08 });
      this.add(BOX, 'steel', M(x, y0 + 0.028, z + i * 0.24, 0, 0, 0, s - 0.22, 0.045, 0.05), { color: 0x4b4a45, y0, grime: 0.55, grimeH: 0.2, noise: 0.08 });
    }
    if (guard) {
      for (const a of [-1, 1]) {
        this.add(cyl(0.033, 0.038, 6), 'wood', M(x + a * 0.44, y0 + 1.0, z, 0, 0, 0, 1, 2.0, 1), { color: 0x7a6448, y0, grime: 0.35, grimeH: 1.1, uvRepeat: [1, 2] });
      }
    }
  }

  /* ----------------------------------------------------- glow / lit stuff -- */

  /** Additive cross-quads: cheap bloom for anything emissive. Dusk only. */
  glowQuad(x, y, z, size, color, strength = 0.5) {
    if (this.mood.lightLevel <= 0.05) return;
    const c = new THREE.Color(color).multiplyScalar(strength * this.mood.lightLevel);
    for (let i = 0; i < 2; i++) {
      this.add(PLANE, 'glow', M(x, y, z, 0, i * Math.PI / 2, 0, size, size, 1), { color: c.getHex(), grime: 0, noise: 0 });
    }
  }

  /** Elliptical pool of light thrown onto the road under a luminaire. */
  lightPool(x, y0, z, rx, rz, color, strength) {
    const c = new THREE.Color(color).multiplyScalar(strength);
    this.add(PLANE, 'glow', M(x, y0 + 0.04, z, -Math.PI / 2, 0, 0, rx * 2, rz * 2, 1), { color: c.getHex(), grime: 0, noise: 0 });
  }

  /* -------------------------------------------------------------- litter -- */

  litter(x, z, y0, spreadX, spreadZ, n) {
    const r = this.rng;
    const cells = this.art.litter;
    for (let i = 0; i < n; i++) {
      const px = x + (r() - 0.5) * spreadX;
      const pz = z + (r() - 0.5) * spreadZ;
      const s = 0.21 + r() * 0.32;      // a spread newspaper page is ~0.4 m
      const rect = cells[(r() * cells.length) | 0];
      this.add(PLANE, 'litter',
        M(px, y0 + 0.018 + r() * 0.006, pz, -Math.PI / 2 + (r() - 0.5) * 0.2, 0, r() * TAU, s, s * (0.7 + r() * 0.6), 1),
        { uvRect: rect, color: 0xcfc8ba, grime: 0.2, grimeH: 0.5, y0, noise: 0.16 });
    }
  }

  /** Gutter line: leaves and grit hugging the curb, sampled on the real grade. */
  gutterDebris(x, z0, z1, yAt, n) {
    const r = this.rng;
    const cells = this.art.litter;
    for (let i = 0; i < n; i++) {
      const pz = z0 + (z1 - z0) * r();
      const px = x + (r() - 0.5) * 0.45;
      const y0 = yAt(px, pz);
      const s = 0.14 + r() * 0.24;
      this.add(PLANE, 'litter',
        M(px, y0 + 0.017, pz, -Math.PI / 2, 0, r() * TAU, s, s, 1),
        { uvRect: cells[2], color: 0x6b6350, grime: 0.35, grimeH: 0.4, y0, noise: 0.22 });
    }
  }
}
