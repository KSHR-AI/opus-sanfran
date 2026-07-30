/**
 * 30-buildings / parts — the facade grammar.
 *
 * Everything here is authored in a building-local frame:
 *   +X runs along the frontage, +Y is up, +Z points OUT of the front facade
 *   toward the street, y = 0 is the finished floor of the ground storey.
 *
 * The two bands that decide whether a facade reads as a building or as a
 * textured box are the bottom three metres (roll-ups, stoops, grilles, base
 * course) and the roofline (cornice, brackets, parapet, clutter). Both get the
 * bulk of the detail budget here.
 */

import { signCellUV, SIGN_COUNT, vsignCellUV } from './textures.js';

/** metres of world per texture tile, per material key */
export const TILE = {
  stucco: 2.45,
  siding: 1.85,
  brick: 1.22,
  concrete: 3.1,
  corrugated: 1.24,
  slat: 2.15,
  trim: 3.4,
  roof: 1.7,
  awning: 1.5,
  metal: 2.0,
  glass: 2.0,
  curtain: [4.0, 3.45],
};

/* ------------------------------------------------------------------ walls -- */

/**
 * A rectangle of wall with rectangular openings punched through it, decomposed
 * into solid strips (no CSG). Rows must not overlap vertically; columns within a
 * row must not overlap horizontally. Both must be sorted ascending.
 *
 * o = { key, x0, x1, y0, y1, z, col, s, uo, vo, rows:[{y0,y1,cols:[opening]}] }
 */
/** Splash zone: metres of wall above the finished floor that carry road dirt. */
const SPLASH_H = 2.0;
/** Vertex-colour multiplier at the very bottom of that band. */
const SPLASH_K = 0.78;

/** Wall darkening from road splash at height y, for a wall whose base is wy0. */
function splashK(y, wy0) {
  return y >= wy0 + SPLASH_H
    ? 1
    : SPLASH_K + (1 - SPLASH_K) * Math.max(0, (y - wy0) / SPLASH_H);
}

/* -------------------------------------------------------- reveal shading -- */

/**
 * Baked occlusion for a punched opening. A 0.2-0.3 m recess is far below what
 * a city-scale shadow map can resolve, and a strong sky/IBL fill would wash it
 * out even if it could — so the light/dark rhythm that makes a facade read as
 * holes cut into a wall rather than decals pasted on one has to be baked into
 * vertex colour. These are the preset-independent ambient-occlusion terms and
 * they are safe under any lighting.
 */
const AO = {
  head: 0.30,        // soffit over the pane: sees almost no sky
  jamb: 0.55,        // both sides, before any sun modifier
  sillTop: 1.02,     // up-facing, sees the whole sky
  sillUnder: 0.34,   // underside of the projecting sill
  hoodUnder: 0.38,   // underside of a pediment / hood
  glassHead: 0.30,   // head shadow falling across the top of the pane
  contact: 0.44,     // wall directly under a sill, at its darkest
};
/**
 * How far the head shadow reaches down a pane. This is a DISTANCE, not a
 * fraction: a 0.30 m reveal under a 57-degree sun throws its soffit shadow
 * 0.30*tan(57) = 0.46 m down the glass, and that drop is the same whether the
 * pane below it is a 1.8 m sash or a 2.6 m shopfront. Expressing it as one
 * fraction for every opening is what would be arbitrary — it would put a
 * two-thirds-of-a-metre shadow on the storefronts.
 *
 * The fractional cap only bites on unusually short openings (clerestory strips,
 * transom lights), where a full 0.46 m would swallow the whole pane.
 */
const HEAD_DROP = 0.46;
const HEAD_MAX_F = 0.34;

/** Height at which the head shadow ends, for a pane spanning py0..py1. */
function headSplit(py0, py1) {
  return py1 - Math.min((py1 - py0) * HEAD_MAX_F, HEAD_DROP);
}

/**
 * Directional-sun modifier state, set once per build from the resolved preset.
 * `d` is the world unit vector TOWARD the sun, `k` is 0..1 confidence that a
 * hard sun-side highlight belongs in this frame at all — it collapses to 0 for
 * a low sun or an overcast sky, so dusk and overcast never get a baked
 * highlight pointing at a sun that is not there.
 */
let SUN = null;

export function setSunBake(s) {
  SUN = s && s.k > 0.01 && s.d ? { d: s.d, k: Math.min(1, s.k) } : null;
}

/**
 * Per-jamb multipliers for the opening currently being emitted. Reads the
 * builder's live transform, so a building on either side of the street gets the
 * right answer with no plumbing. Returns the flat AO pair whenever the facade
 * itself is turned away from the sun — a bright return on a shaded wall is a
 * worse artefact than no return at all.
 */
function jambShade(B) {
  if (!SUN) return [AO.jamb, AO.jamb];
  const zx = B.localAxis(2);
  const face = zx[0] * SUN.d[0] + zx[1] * SUN.d[1] + zx[2] * SUN.d[2];
  if (face <= 0.06) return [AO.jamb, AO.jamb];
  const xa = B.localAxis(0);
  const sx = xa[0] * SUN.d[0] + xa[1] * SUN.d[1] + xa[2] * SUN.d[2];
  // Fade in with how far off-normal the sun is: a sun square-on to the facade
  // lights both jambs equally and neither should be picked out.
  const t = SUN.k * Math.min(1, Math.abs(sx) / 0.22) * Math.min(1, face / 0.20);
  if (t < 0.02) return [AO.jamb, AO.jamb];
  const lit = AO.jamb + (1.25 - AO.jamb) * t;
  const shade = AO.jamb + (0.25 - AO.jamb) * t;
  // The jamb at x0 faces local +X, the one at x1 faces local -X.
  return sx > 0 ? [lit, shade] : [shade, lit];
}

export function wall(B, o) {
  const { key, x0, x1, y0, y1 } = o;
  const z = o.z ?? 0, col = o.col, s = o.s ?? 1, uo = o.uo ?? 0, vo = o.vo ?? 0;
  const sx = Array.isArray(s) ? s[0] : s, sy = Array.isArray(s) ? s[1] : s;
  const rows = o.rows || [];
  const yb = y0 + SPLASH_H;

  // Every wall in this city meets a pavement that throws rain, exhaust and tyre
  // grit at its bottom two metres, and that dark base band is one of the first
  // things the eye uses to decide a facade is a real object rather than a
  // painted box. Graded through vertex colour so it costs no texture and no
  // extra draw call — only the quads that reach into the band are split.
  const splash = (y) => splashK(y, y0);

  function strip(px0, py0, px1, py1) {
    if (py0 < yb - 1e-4 && py1 > yb + 1e-4) {     // straddles — split so the
      strip(px0, py0, px1, yb);                   // ramp stays piecewise-exact
      strip(px0, yb, px1, py1);
      return;
    }
    const fb = splash(py0), ft = splash(py1);
    if (fb > 0.9995 && ft > 0.9995) {
      B.rect(key, px0, py0, px1, py1, z, col, s, uo, vo);
      return;
    }
    const cb = [col[0] * fb, col[1] * fb, col[2] * fb];
    const ct = [col[0] * ft, col[1] * ft, col[2] * ft];
    B.quad(key,
      [px0, py0, z, px1, py0, z, px1, py1, z, px0, py1, z],
      [(px0 + uo) / sx, (py0 + vo) / sy, (px1 + uo) / sx, (py0 + vo) / sy,
       (px1 + uo) / sx, (py1 + vo) / sy, (px0 + uo) / sx, (py1 + vo) / sy],
      [cb[0], cb[1], cb[2], cb[0], cb[1], cb[2], ct[0], ct[1], ct[2], ct[0], ct[1], ct[2]]);
  }

  let yc = y0;
  for (const row of rows) {
    const ry0 = Math.max(y0, row.y0), ry1 = Math.min(y1, row.y1);
    if (ry1 <= ry0) continue;
    if (ry0 > yc + 1e-4) strip(x0, yc, x1, ry0);
    let xc = x0;
    for (const c of row.cols) {
      const cx0 = Math.max(x0, c.x0), cx1 = Math.min(x1, c.x1);
      if (cx1 <= cx0) continue;
      if (cx0 > xc + 1e-4) strip(xc, ry0, cx0, ry1);
      opening(B, { ...c, x0: cx0, x1: cx1, y0: ry0, y1: ry1, z, wallKey: key, wallCol: col, wallS: s, uo, vo, wallY0: y0 });
      xc = cx1;
    }
    if (x1 > xc + 1e-4) strip(xc, ry0, x1, ry1);
    yc = ry1;
  }
  if (y1 > yc + 1e-4) strip(x0, yc, x1, y1);
}

/* --------------------------------------------------------------- openings -- */

/**
 * One punched opening. Emits the reveal (the four inward-facing jamb/head/sill
 * faces), whatever sits at the back of the recess, and the surface trim.
 * The recess is what makes the facade read as real under a hard 57 degree sun —
 * coplanar window decals look fake at any distance.
 */
export function opening(B, o) {
  const kind = o.kind || 'sash';
  const d = o.depth ?? 0.20;
  const z = o.z ?? 0;
  const zb = z - d;
  const { x0, x1, y0, y1 } = o;
  const rk = o.revealKey || o.wallKey;
  const rc = o.revealCol || mul(o.wallCol, 0.94);
  const rs = o.wallS ?? 1;

  // Reveal: head, sill, two jambs, all facing INTO the hole. Wound with
  // quadBack because in this vertex order the front face points out of the
  // recess — i.e. straight into the wall, where a FrontSide material culls it
  // and the recess renders as nothing at all.
  const [jL, jR] = jambShade(B);
  B.quadBack(rk, [x0, y1, z, x1, y1, z, x1, y1, zb, x0, y1, zb],
    uvStrip(x0, x1, d, rs), mul(rc, AO.head));                   // head (down-facing)
  B.quadBack(rk, [x1, y0, z, x0, y0, z, x0, y0, zb, x1, y0, zb],
    uvStrip(x0, x1, d, rs), mul(rc, AO.sillTop));                // sill (up-facing)
  B.quadBack(rk, [x0, y0, zb, x0, y0, z, x0, y1, z, x0, y1, zb],
    uvStrip(y0, y1, d, rs), mul(rc, jL));                        // left jamb (faces +X)
  B.quadBack(rk, [x1, y0, z, x1, y0, zb, x1, y1, zb, x1, y1, z],
    uvStrip(y0, y1, d, rs), mul(rc, jR));                        // right jamb (faces -X)

  const gc = o.glass || [0.055, 0.075, 0.098];
  // A window whose "glass" tint is bright is a lit interior at dusk — route it
  // to the unlit basic material so it actually glows instead of going black.
  const gk = (gc[0] + gc[1] + gc[2]) > 0.9 ? 'lit' : 'glass';

  /**
   * The pane, with the head soffit's shadow across its top. This is the loudest
   * of the three depth cues on a real facade and it cannot be done with vertex
   * colour alone: a dark pane's on-screen value is almost entirely reflection,
   * which `color` does not touch. The shaded band therefore goes to a sibling
   * material whose reflection is stripped out in the shader — an occluded pane
   * can mirror neither the sky nor the sun. Measured against a black-surface
   * reference, this lands within a couple of levels of the darkest value the
   * renderer can produce at this scale, so there is nothing left to win here.
   */
  function pane(px0, py0, px1, py1, pz, col, tile) {
    const hy = headSplit(py0, py1);
    if (gk === 'lit') {
      // Emissive interior: no reflection to kill, so plain darkening is right,
      // and a shallower one — a lit room still spills light onto its own head.
      B.rect(gk, px0, py0, px1, hy, pz, col, tile);
      B.rect(gk, px0, hy, px1, py1, pz, mul(col, 0.62), tile);
      return;
    }
    B.rect('glass', px0, py0, px1, hy, pz, col, tile);
    B.rect('glassShade', px0, hy, px1, py1, pz, mul(col, AO.glassHead), tile);
  }

  if (kind === 'garage') {
    // vo = -y0 pins texture v = 0 to the sill, so the rust-through band the
    // slat tile carries across its seam always lands at the base of the door
    // instead of wherever the storey height happens to put it.
    B.rect('slat', x0, y0, x1, y1, zb, o.door || [0.35, 0.44, 0.46], TILE.slat, o.x0, -y0);
    // lintel plate
    B.box('metal', x0, y1 - 0.10, zb, x1, y1, z - 0.02, [0.16, 0.17, 0.18], TILE.metal, 1 | 16);
  } else if (kind === 'door') {
    const dc = o.door || [0.10, 0.12, 0.14];
    B.rect('trim', x0 + 0.06, y0, x1 - 0.06, y1 - 0.52, zb, dc, TILE.trim);
    // recessed door panels
    B.box('trim', x0 + 0.20, y0 + 0.24, zb, x1 - 0.20, y1 - 0.92, zb + 0.035, mul(dc, 1.22), TILE.trim, 1 | 4 | 8 | 16 | 32);
    // transom light over the door
    B.rect('glass', x0 + 0.05, y1 - 0.46, x1 - 0.05, y1 - 0.06, zb + 0.02, o.transom || [0.09, 0.10, 0.115], TILE.glass);
    B.box('trim', x0, y1 - 0.55, zb, x1, y1 - 0.44, zb + 0.06, mul(o.trim || [0.8, 0.79, 0.75], 1), TILE.trim, 1 | 16);
    // knob
    B.box('metal', x1 - 0.34, y0 + 1.02, zb + 0.03, x1 - 0.26, y0 + 1.10, zb + 0.09, [0.42, 0.36, 0.16], TILE.metal);
  } else if (kind === 'blank') {
    B.rect(rk, x0, y0, x1, y1, zb, mul(rc, 0.55), rs, o.uo, o.vo);
  } else if (kind === 'grille') {
    const ghy = headSplit(y0, y1);
    B.rect('glass', x0, y0, x1, ghy, zb, [0.02, 0.022, 0.026], TILE.glass);
    B.rect('glassShade', x0, ghy, x1, y1, zb, [0.012, 0.013, 0.016], TILE.glass);
    const n = Math.max(3, Math.round((x1 - x0) / 0.16));
    for (let i = 0; i <= n; i++) {
      const gx = x0 + (x1 - x0) * (i / n);
      B.box('metal', gx - 0.014, y0, zb + 0.02, gx + 0.014, y1, zb + 0.05, [0.055, 0.058, 0.062], TILE.metal, 1 | 4 | 8);
    }
  } else if (kind === 'store') {
    // shopfront: bulkhead, big glass, transom bar, mullions
    const bulk = o.bulkhead ?? 0.46;
    const tr = o.trim || [0.72, 0.70, 0.66];
    B.rect('trim', x0, y0, x1, y0 + bulk, zb + 0.045, mul(tr, 0.55), TILE.trim);
    B.box('trim', x0, y0 + bulk - 0.05, zb, x1, y0 + bulk + 0.02, zb + 0.09, mul(tr, 0.75), TILE.trim, 1 | 16);
    // Plate glass gets the head shadow plus a sky-to-street vertical grade:
    // the top of a shopfront window mirrors bright sky, the bottom mirrors the
    // dark road and the shop interior, and a single flat fill across two-plus
    // metres of pane is one of the loudest procedural tells there is.
    const gh0 = y0 + bulk, gh1 = headSplit(gh0, y1);
    B.quad('glass',
      [x0, gh0, zb, x1, gh0, zb, x1, gh1, zb, x0, gh1, zb],
      [x0 / TILE.glass, gh0 / TILE.glass, x1 / TILE.glass, gh0 / TILE.glass,
       x1 / TILE.glass, gh1 / TILE.glass, x0 / TILE.glass, gh1 / TILE.glass],
      [...mul(gc, 0.62), ...mul(gc, 0.62), ...mul(gc, 1.30), ...mul(gc, 1.30)]);
    B.rect('glassShade', x0, gh1, x1, y1, zb, mul(gc, AO.glassHead), TILE.glass);
    const bays = Math.max(1, Math.round((x1 - x0) / 1.35));
    for (let i = 1; i < bays; i++) {
      const mx = x0 + (x1 - x0) * (i / bays);
      B.box('trim', mx - 0.035, y0 + bulk, zb, mx + 0.035, y1, zb + 0.055, tr, TILE.trim, 1 | 4 | 8);
    }
    if (y1 - y0 > 2.4) {
      const tb = y1 - 0.55;
      B.box('trim', x0, tb, zb, x1, tb + 0.075, zb + 0.055, tr, TILE.trim, 1 | 16 | 32);
    }
  } else {
    // 'sash' — double-hung timber window, the Victorian workhorse
    const tr = o.trim || [0.80, 0.78, 0.73];
    const inset = 0.045;
    // sash frame + meeting rail, sitting just in front of the glass
    pane(x0, y0, x1, y1, zb, gc, TILE.glass);
    const midY = y0 + (y1 - y0) * (o.split ?? 0.52);
    B.box('trim', x0, midY - 0.045, zb + inset - 0.03, x1, midY + 0.045, zb + inset + 0.02, tr, TILE.trim, 1 | 16 | 32);
    B.box('trim', x0, y0, zb + inset - 0.03, x1, y0 + 0.055, zb + inset + 0.02, tr, TILE.trim, 1 | 16);
    B.box('trim', x0, y1 - 0.055, zb + inset - 0.03, x1, y1, zb + inset + 0.02, tr, TILE.trim, 1 | 32);
    B.box('trim', x0, y0, zb + inset - 0.03, x0 + 0.055, y1, zb + inset + 0.02, tr, TILE.trim, 1 | 4);
    B.box('trim', x1 - 0.055, y0, zb + inset - 0.03, x1, y1, zb + inset + 0.02, tr, TILE.trim, 1 | 8);
    if (o.muntin) {
      const mx = (x0 + x1) * 0.5;
      B.box('trim', mx - 0.022, midY, zb + inset - 0.02, mx + 0.022, y1, zb + inset + 0.01, tr, TILE.trim, 1 | 4 | 8);
    }
    if (o.blind) {
      // A blind hangs from the head, which is exactly where the head shadow
      // falls — so it gets the same two-band split as the glass behind it.
      // Left whole it becomes a pale patch in the one place the facade most
      // needs to be dark, and it cancels the cue this whole file is built on.
      const bh = y0 + (y1 - y0) * (o.blind);
      const bc = o.blindCol || [0.30, 0.29, 0.26];
      const hy = headSplit(y0, y1);
      const bz = zb + 0.012;
      if (bh < hy - 0.01) B.rect('trim', x0 + 0.05, bh, x1 - 0.05, hy, bz, bc, TILE.trim);
      B.rect('trim', x0 + 0.05, Math.max(bh, hy), x1 - 0.05, y1 - 0.02, bz, mul(bc, AO.head), TILE.trim);
    }
  }

  // surface casing / architrave around the hole
  if (o.casing !== false) {
    const t = o.casingW ?? 0.085;
    const p = o.casingD ?? 0.042;
    const tc = o.trim || [0.82, 0.80, 0.75];
    B.box('trim', x0 - t, y0, z, x0, y1 + t, z + p, tc, TILE.trim, 1 | 4 | 8 | 16 | 32);
    B.box('trim', x1, y0, z, x1 + t, y1 + t, z + p, tc, TILE.trim, 1 | 4 | 8 | 16 | 32);
    B.box('trim', x0 - t, y1, z, x1 + t, y1 + t, z + p, tc, TILE.trim, 1 | 16 | 32);
    if (o.sill !== false) {
      const sw = o.sillOut ?? 0.075;
      const sx0 = x0 - t - 0.04, sx1 = x1 + t + 0.04, sy = y0 - 0.085;
      // Everything but the -Y face at the lit value, then the underside on its
      // own and much darker. A projecting sill that is the same value top and
      // bottom is a plank floating on a wall, not a ledge attached to one.
      B.box('trim', sx0, sy, z, sx1, y0, z + p + sw, mul(tc, 1.04), TILE.trim, 63 & ~32);
      B.box('trim', sx0, sy, z, sx1, y0, z + p + sw, mul(tc, AO.sillUnder), TILE.trim, 32);
      contactBand(B, o, sx0 - 0.05, sx1 + 0.05, sy, o.contactH ?? 0.15);
    } else {
      B.box('trim', x0 - t, y0 - t, z, x1 + t, y0, z + p, tc, TILE.trim, 1 | 16 | 32);
    }
    // pediment / hood over the head — Italianate signature
    if (o.hood) {
      const hw = o.hoodOut ?? 0.17;
      B.box('trim', x0 - t - 0.07, y1 + t, z, x1 + t + 0.07, y1 + t + 0.13, z + p + hw, mul(tc, 1.02), TILE.trim, 63 & ~32);
      B.box('trim', x0 - t - 0.07, y1 + t, z, x1 + t + 0.07, y1 + t + 0.13, z + p + hw, mul(tc, AO.hoodUnder), TILE.trim, 32);
      B.box('trim', x0 - t - 0.02, y1 + t - 0.02, z + p, x0 + 0.02, y1 + t + 0.02, z + p + hw, mul(tc, 0.9), TILE.trim, 63);
      B.box('trim', x1 - 0.02, y1 + t - 0.02, z + p, x1 + t + 0.02, y1 + t + 0.02, z + p + hw, mul(tc, 0.9), TILE.trim, 63);
    }
  }
}

/**
 * The shadow a ledge drops onto the wall directly beneath it. Emitted as a
 * graded strip in the wall's own material and UV frame, a centimetre proud of
 * the wall plane, so it reads as shading on the stucco rather than as a decal
 * pasted over it — and it stays put under every light in the game, which a
 * shadow map at this scale never would.
 */
function contactBand(B, o, bx0, bx1, byTop, h, k = AO.contact) {
  const key = o.wallKey;
  if (!key || !o.wallCol) return;
  const wy0 = o.wallY0 ?? 0;
  const byBot = byTop - h;
  if (byBot < wy0 + 0.02) return;              // no wall left below the ledge
  const s = o.wallS ?? 1;
  const sx = Array.isArray(s) ? s[0] : s, sy = Array.isArray(s) ? s[1] : s;
  const uo = o.uo ?? 0, vo = o.vo ?? 0;
  const zc = (o.z ?? 0) + 0.012;
  const c = o.wallCol;
  const kb = splashK(byBot, wy0);
  const kt = splashK(byTop, wy0) * k;
  B.quad(key,
    [bx0, byBot, zc, bx1, byBot, zc, bx1, byTop, zc, bx0, byTop, zc],
    [(bx0 + uo) / sx, (byBot + vo) / sy, (bx1 + uo) / sx, (byBot + vo) / sy,
     (bx1 + uo) / sx, (byTop + vo) / sy, (bx0 + uo) / sx, (byTop + vo) / sy],
    [c[0] * kb, c[1] * kb, c[2] * kb, c[0] * kb, c[1] * kb, c[2] * kb,
     c[0] * kt, c[1] * kt, c[2] * kt, c[0] * kt, c[1] * kt, c[2] * kt]);
}

function uvStrip(a0, a1, d, s) {
  const sx = Array.isArray(s) ? s[0] : s;
  return [a0 / sx, 0, a1 / sx, 0, a1 / sx, d / sx, a0 / sx, d / sx];
}

/* ---------------------------------------------------------------- cornice -- */

/**
 * Italianate bracketed cornice + parapet. This silhouette is more than half of
 * what makes a box read as a San Francisco Victorian.
 */
export function cornice(B, o) {
  const { x0, x1, y } = o;
  const col = o.col || [0.85, 0.84, 0.80];
  const proj = o.proj ?? 0.42;
  const h = o.h ?? 0.50;
  const z = o.z ?? 0;
  const key = 'trim';

  // frieze band the brackets sit against
  const fr = o.frieze ?? 0.55;
  B.box(key, x0, y - fr, z, x1, y, z + 0.07, mul(col, 0.96), TILE.trim, 1 | 16 | 32);

  // The cornice is the deepest ledge on the building and drops the largest
  // shadow of anything on the facade. Softer and taller than a sill's, because
  // it projects nearly half a metre.
  if (o.wallKey && o.wallCol) {
    contactBand(B, {
      wallKey: o.wallKey, wallCol: o.wallCol, wallS: o.wallS, wallY0: o.wallY0 ?? 0, z,
    }, x0, x1, y - fr, 0.38, 0.56);
  }

  // brackets
  if (o.brackets !== false) {
    const step = o.bracketStep ?? 0.82;
    const n = Math.max(2, Math.floor((x1 - x0) / step));
    const gap = (x1 - x0) / n;
    for (let i = 0; i <= n; i++) {
      const bx = x0 + i * gap;
      const bw = o.bracketW ?? 0.115;
      B.box(key, bx - bw, y - (o.bracketH ?? 0.46), z + 0.02, bx + bw, y, z + proj * 0.72, mul(col, 0.90), TILE.trim, 63);
      B.box(key, bx - bw - 0.03, y - 0.09, z + 0.02, bx + bw + 0.03, y, z + proj * 0.80, mul(col, 0.97), TILE.trim, 63);
    }
    // dentil course between the brackets
    if (o.dentils !== false) {
      const dn = Math.max(4, Math.round((x1 - x0) / 0.21));
      for (let i = 0; i < dn; i++) {
        const dx = x0 + (x1 - x0) * ((i + 0.5) / dn);
        B.box(key, dx - 0.045, y - 0.155, z + 0.03, dx + 0.045, y - 0.03, z + 0.14, mul(col, 1.03), TILE.trim, 63);
      }
    }
  }

  // crown: two stepped bands projecting over the street
  B.box(key, x0 - 0.05, y, z, x1 + 0.05, y + h * 0.44, z + proj * 0.66, col, TILE.trim, 63);
  B.box(key, x0 - 0.09, y + h * 0.40, z, x1 + 0.09, y + h, z + proj, mul(col, 1.05), TILE.trim, 63);

  // parapet above the cornice
  const ph = o.parapet ?? 0.42;
  if (ph > 0) {
    B.box(o.parapetKey || key, x0, y + h, z - (o.depth ?? 0.5), x1, y + h + ph, z + 0.03,
      o.parapetCol || mul(col, 0.98), o.parapetS || TILE.trim, 1 | 4 | 8 | 16);
    B.box(key, x0 - 0.04, y + h + ph, z - (o.depth ?? 0.5) - 0.03, x1 + 0.04, y + h + ph + 0.09, z + 0.07,
      mul(col, 1.08), TILE.trim, 63);
  }
}

/** Plain commercial parapet with a concrete coping — brick / corrugated blocks. */
export function copingParapet(B, o) {
  const { x0, x1, y } = o;
  const z = o.z ?? 0, depth = o.depth ?? 8;
  const h = o.h ?? 0.85;
  B.box(o.key || 'brick', x0, y, z - depth, x1, y + h, z, o.col || [0.8, 0.8, 0.8], o.s || TILE.brick, 1 | 4 | 8);
  B.box('concrete', x0 - 0.07, y + h, z - depth - 0.05, x1 + 0.07, y + h + 0.13, z + 0.09,
    o.copingCol || [0.72, 0.71, 0.68], TILE.concrete, 63);
}

/** Horizontal string course / belt band between storeys. */
export function belt(B, o) {
  const col = o.col || [0.84, 0.83, 0.79];
  B.box('trim', o.x0 - 0.03, o.y, o.z ?? 0, o.x1 + 0.03, o.y + (o.h ?? 0.16), (o.z ?? 0) + (o.proj ?? 0.10),
    col, TILE.trim, 63);
}

/* ------------------------------------------------------------------ stoop -- */

/** Entry stair up to a raised Victorian parlour floor, with cheek walls. */
export function stoop(B, o) {
  const cx = o.cx, w = o.w ?? 1.55, top = o.top, base = o.base ?? 0;
  const steps = Math.max(2, Math.round((top - base) / 0.185));
  const rise = (top - base) / steps;
  const run = o.run ?? 0.30;
  const col = o.col || [0.48, 0.475, 0.46];
  const z0 = o.z ?? 0;
  for (let i = 0; i < steps; i++) {
    const zf = z0 + (steps - i) * run;
    B.box('concrete', cx - w / 2, base + i * rise, z0, cx + w / 2, base + (i + 1) * rise, zf,
      i === steps - 1 ? mul(col, 1.05) : col, TILE.concrete, 1 | 4 | 8 | 16);
  }
  // cheek walls + railing caps
  const cw = 0.115;
  const tc = o.railCol || [0.86, 0.85, 0.81];
  for (const sgn of [-1, 1]) {
    const bx = cx + sgn * (w / 2 + cw / 2);
    for (let i = 0; i < steps; i++) {
      const zf = z0 + (steps - i) * run;
      B.box('trim', bx - cw / 2, base + i * rise, z0, bx + cw / 2, base + (i + 1) * rise + 0.40, zf,
        mul(tc, 0.66), TILE.trim, 63);
    }
    // newel post at the bottom
    B.box('trim', bx - 0.095, base, z0 + steps * run - 0.02, bx + 0.095, base + 0.92, z0 + steps * run + 0.19,
      mul(tc, 0.64), TILE.trim, 63);
    B.box('trim', bx - 0.125, base + 0.92, z0 + steps * run - 0.05, bx + 0.125, base + 1.02, z0 + steps * run + 0.22,
      mul(tc, 0.74), TILE.trim, 63);
  }
}

/* ------------------------------------------------------------ fire escape -- */

/** Black steel fire escape — the standard mid-block SF/industrial signature. */
export function fireEscape(B, o) {
  const cx = o.cx, w = o.w ?? 2.5, floors = o.floors ?? 3;
  const y0 = o.y0 ?? 3.2, fh = o.fh ?? 3.2;
  const proj = o.proj ?? 1.15;
  const col = o.col || [0.085, 0.090, 0.098];
  const z = o.z ?? 0;
  const key = 'metal';
  for (let f = 0; f < floors; f++) {
    const y = y0 + f * fh;
    // platform deck (grating read as a thin slab)
    B.box(key, cx - w / 2, y, z, cx + w / 2, y + 0.06, z + proj, col, TILE.metal, 63);
    // railing: top rail, mid rail, balusters
    for (const ry of [y + 1.02, y + 0.55]) {
      B.box(key, cx - w / 2, ry, z + proj - 0.05, cx + w / 2, ry + 0.045, z + proj, mul(col, 1.3), TILE.metal, 63);
    }
    for (const sgn of [-1, 1]) {
      B.box(key, cx + sgn * w / 2 - 0.025, y, z, cx + sgn * w / 2 + 0.025, y + 1.07, z + proj, mul(col, 1.15), TILE.metal, 63);
    }
    const nb = Math.max(4, Math.round(w / 0.30));
    for (let i = 0; i <= nb; i++) {
      const bx = cx - w / 2 + (w * i) / nb;
      B.box(key, bx - 0.017, y, z + proj - 0.035, bx + 0.017, y + 1.05, z + proj, mul(col, 1.2), TILE.metal, 1 | 4 | 8);
    }
    // diagonal stair down to the platform below
    if (f > 0) {
      const sx = cx - w / 2 + 0.32;
      const steps = 9;
      for (let i = 0; i < steps; i++) {
        const t = i / steps;
        const sy = y - fh + 0.1 + t * (fh - 0.2);
        const sz = z + proj * (0.18 + t * 0.62);
        B.box(key, sx - 0.32, sy, sz, sx + 0.32, sy + 0.035, sz + 0.19, mul(col, 1.25), TILE.metal, 63);
      }
      B.box(key, sx - 0.36, y - fh + 0.9, z + proj * 0.20, sx - 0.30, y + 0.9, z + proj * 0.80, mul(col, 1.3), TILE.metal, 63);
    }
    // brackets tying it back to the wall
    for (const sgn of [-1, 1]) {
      B.box(key, cx + sgn * (w / 2 - 0.12), y - 0.42, z, cx + sgn * (w / 2 - 0.06), y, z + proj * 0.85, col, TILE.metal, 63);
    }
  }
}

/* ----------------------------------------------------------------- awning -- */

/** Sloped canvas awning over a shopfront, with a hanging valance. */
export function awning(B, o) {
  const { x0, x1, y } = o;
  const proj = o.proj ?? 1.15;
  const drop = o.drop ?? 0.42;
  const col = o.col || [0.35, 0.16, 0.14];
  const z = o.z ?? 0;
  const yEdge = y - drop;
  // top surface
  B.quad('awning',
    [x0, y, z, x1, y, z, x1, yEdge, z + proj, x0, yEdge, z + proj],
    [x0 / TILE.awning, 0, x1 / TILE.awning, 0, x1 / TILE.awning, 1.05, x0 / TILE.awning, 1.05],
    col);
  // underside (darker)
  B.quad('awning',
    [x1, y, z, x0, y, z, x0, yEdge, z + proj, x1, yEdge, z + proj],
    [x1 / TILE.awning, 0, x0 / TILE.awning, 0, x0 / TILE.awning, 1.05, x1 / TILE.awning, 1.05],
    mul(col, 0.45));
  // valance
  B.box('awning', x0, yEdge - 0.28, z + proj - 0.03, x1, yEdge + 0.02, z + proj, col, TILE.awning, 63);
  // end panels (right one faces +X, left one faces -X)
  B.quad('awning',
    [x1, y, z, x1, yEdge, z + proj, x1, yEdge - 0.28, z + proj, x1, y - 0.28, z],
    [0, 0, 1, 0, 1, 0.6, 0, 0.6], mul(col, 0.7));
  B.quad('awning',
    [x0, y - 0.28, z, x0, yEdge - 0.28, z + proj, x0, yEdge, z + proj, x0, y, z],
    [0, 0, 1, 0, 1, 0.6, 0, 0.6], mul(col, 0.7));
  // support rod
  B.box('metal', x0 + 0.05, yEdge, z + proj - 0.04, x1 - 0.05, yEdge + 0.05, z + proj, [0.10, 0.10, 0.11], TILE.metal, 63);
}

/* ------------------------------------------------------------------ signs -- */

/**
 * Flat sign panel on the fascia. The atlas cells are 2:1, so the panel is
 * width-clamped and centred rather than smeared across a whole shopfront —
 * stretched lettering is one of the loudest procedural tells there is.
 */
export function signPanel(B, o) {
  const cell = (o.cell ?? 0) % SIGN_COUNT;
  const [u0, v0, u1, v1] = signCellUV(cell);
  const z = (o.z ?? 0) + 0.06;
  const h = o.y1 - o.y0;
  const cx = (o.x0 + o.x1) / 2;
  const half = Math.min((o.x1 - o.x0) / 2, h * (o.maxAspect ?? 4.0) / 2);
  const x0 = cx - half, x1 = cx + half;
  B.box('trim', x0 - 0.07, o.y0 - 0.07, o.z ?? 0, x1 + 0.07, o.y1 + 0.07, z, o.frame || [0.12, 0.12, 0.13], TILE.trim, 63);
  B.rectUV('sign', x0, o.y0, x1, o.y1, z + 0.005, [1, 1, 1], u0, v0, u1, v1);
}

/**
 * Projecting vertical blade sign — the loudest thing a San Francisco
 * commercial block owns, and the direct analogue of ref 01's CAR WASH tower.
 */
export function bladeSign(B, o) {
  const [u0, v0, u1, v1] = vsignCellUV(o.cell ?? 0);
  const x = o.x, y0 = o.y0, y1 = o.y1;
  const z0 = (o.z ?? 0) + 0.30, z1 = z0 + (o.proj ?? 1.5);
  const t = 0.10;
  B.quad('vsign',
    [x + t, y0, z1, x + t, y0, z0, x + t, y1, z0, x + t, y1, z1],
    [u0, v0, u1, v0, u1, v1, u0, v1], [1, 1, 1]);
  B.quad('vsign',
    [x - t, y0, z0, x - t, y0, z1, x - t, y1, z1, x - t, y1, z0],
    [u0, v0, u1, v0, u1, v1, u0, v1], [1, 1, 1]);
  const fr = [0.19, 0.19, 0.20];
  B.box('trim', x - t, y0 - 0.11, z0 - 0.06, x + t, y0, z1 + 0.06, fr, TILE.trim, 63);
  B.box('trim', x - t, y1, z0 - 0.06, x + t, y1 + 0.11, z1 + 0.06, fr, TILE.trim, 63);
  B.box('trim', x - t, y0, z1, x + t, y1, z1 + 0.07, fr, TILE.trim, 63);
  B.box('trim', x - t, y0, z0 - 0.07, x + t, y1, z0, fr, TILE.trim, 63);
  for (const yy of [y1 - 0.35, y0 + 0.45]) {
    B.box('metal', x - 0.04, yy, o.z ?? 0, x + 0.04, yy + 0.09, z0 + 0.06, [0.09, 0.09, 0.10], TILE.metal, 63);
    B.box('metal', x - 0.03, yy - 0.55, (o.z ?? 0) + 0.02, x + 0.03, yy + 0.09, (o.z ?? 0) + 0.10, [0.09, 0.09, 0.10], TILE.metal, 63);
  }
}

/* ------------------------------------------------- ground-floor furniture -- */

/** Utility clutter on the bottom band: standpipe, meter box, vents, base course. */
export function groundFurniture(B, o) {
  const { x0, x1 } = o;
  const r = o.rng;
  const z = o.z ?? 0;
  // base course in a harder material
  if (o.baseCourse !== false) {
    B.box('concrete', x0, 0, z - 0.02, x1, o.baseH ?? 0.55, z + 0.055,
      o.baseCol || [0.55, 0.545, 0.53], TILE.concrete, 1 | 4 | 8 | 16);
  }
  if (r.bool(0.55)) {
    const px = r.range(x0 + 0.6, x1 - 0.6);
    B.box('metal', px - 0.055, 0.15, z, px + 0.055, 1.55, z + 0.11, [0.30, 0.06, 0.05], TILE.metal, 63);
    B.box('metal', px - 0.13, 1.05, z, px + 0.13, 1.20, z + 0.26, [0.32, 0.07, 0.06], TILE.metal, 63);
  }
  if (r.bool(0.5)) {
    const px = r.range(x0 + 0.5, x1 - 0.5);
    B.box('metal', px - 0.22, 1.25, z, px + 0.22, 1.85, z + 0.14, [0.34, 0.35, 0.33], TILE.metal, 63);
  }
  if (r.bool(0.35)) {
    const px = r.range(x0 + 0.5, x1 - 0.5);
    B.box('metal', px - 0.30, 0.30, z, px + 0.30, 0.72, z + 0.09, [0.22, 0.23, 0.22], TILE.metal, 63);
  }
}

/* ---------------------------------------------------------- roof clutter -- */

/** Silhouette above the parapet: chimneys, vents, HVAC, aerials, skylights. */
export function roofClutter(B, o) {
  const r = o.rng;
  const { x0, x1, y, depth } = o;
  const zBack = -depth + 0.6;
  const zFront = -1.2;
  const w = x1 - x0;

  if (r.bool(0.6)) {
    const cx = r.range(x0 + 0.8, x1 - 0.8);
    const cz = r.range(zBack, zFront);
    const ch = r.range(0.9, 1.9);
    B.box('brick', cx - 0.34, y, cz - 0.30, cx + 0.34, y + ch, cz + 0.30, [0.86, 0.80, 0.76], TILE.brick, 63);
    B.box('concrete', cx - 0.42, y + ch, cz - 0.38, cx + 0.42, y + ch + 0.12, cz + 0.38, [0.62, 0.61, 0.58], TILE.concrete, 63);
  }
  const vents = r.int(1, 3);
  for (let i = 0; i < vents; i++) {
    const cx = r.range(x0 + 0.5, x1 - 0.5);
    const cz = r.range(zBack, zFront);
    const h = r.range(0.5, 1.25);
    B.box('metal', cx - 0.075, y, cz - 0.075, cx + 0.075, y + h, cz + 0.075, [0.30, 0.30, 0.29], TILE.metal, 63);
    B.box('metal', cx - 0.16, y + h, cz - 0.16, cx + 0.16, y + h + 0.13, cz + 0.16, [0.34, 0.34, 0.32], TILE.metal, 63);
  }
  if (w > 7 && r.bool(0.55)) {
    const cx = r.range(x0 + 1.4, x1 - 1.4);
    const cz = r.range(zBack + 0.6, zFront - 0.4);
    B.box('metal', cx - 0.85, y, cz - 0.62, cx + 0.85, y + r.range(0.6, 1.0), cz + 0.62, [0.44, 0.45, 0.44], TILE.metal, 63);
  }
  if (r.bool(0.30)) {
    const cx = r.range(x0 + 0.7, x1 - 0.7);
    const cz = r.range(zBack, zFront);
    const h = r.range(1.8, 3.2);
    B.box('metal', cx - 0.035, y, cz - 0.035, cx + 0.035, y + h, cz + 0.035, [0.18, 0.19, 0.20], TILE.metal, 63);
    B.box('metal', cx - 0.55, y + h * 0.78, cz - 0.02, cx + 0.55, y + h * 0.78 + 0.03, cz + 0.02, [0.18, 0.19, 0.20], TILE.metal, 63);
  }
}

/* ------------------------------------------------------------------ utils -- */

export function mul(c, k) { return [c[0] * k, c[1] * k, c[2] * k]; }
