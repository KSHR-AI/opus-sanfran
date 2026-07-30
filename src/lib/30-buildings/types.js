/**
 * 30-buildings / types — the actual San Francisco building vocabulary.
 *
 *   victorian       Italianate / Queen Anne row house: slanted bay window,
 *                   bracketed cornice, raised entry over a garage.
 *   flats           Stucco three- or four-flat, squared bay, garage at grade.
 *   storefront      Neighbourhood commercial: shopfront + awning + sign band,
 *                   flats above.
 *   brickShop       Low brick commercial block with roll-up doors (ref 02).
 *   warehouse       Corrugated-steel shed over a concrete base.
 *   tower           Downtown slab / curtain wall, receding into haze.
 *   fabric          Distant residential hill block, texture only.
 *
 * All of these are authored in the building-local frame described in parts.js
 * and are expected to be called inside a Builder.with(worldMatrix, ...).
 */

import {
  TILE, wall, cornice, copingParapet, belt, stoop, fireEscape, awning,
  signPanel, bladeSign, groundFurniture, roofClutter, mul,
} from './parts.js';

/* ------------------------------------------------------------ shared bits -- */

/**
 * The box the facade hangs on: side walls, rear wall, roof deck and — the
 * detail that makes this module immune to disagreeing with whoever owns the
 * ground — a foundation skirt that runs well below the lowest sampled corner,
 * so no facade can ever float over a hill.
 */
export function envelope(B, o) {
  const { w, depth, h } = o;
  const key = o.key, col = o.col, s = o.s;
  const skirt = o.skirt ?? -6;
  const x0 = -w / 2, x1 = w / 2;
  const sideKey = o.sideKey || key;
  const sideCol = o.sideCol || mul(col, 0.93);
  const sideS = o.sideS || s;

  // side walls + rear, from the skirt bottom to the eaves
  B.box(sideKey, x0, skirt, -depth, x1, h, 0, sideCol, sideS, 2 | 4 | 8);
  // front skirt below the finished floor (hidden by the pavement when the
  // ground is level, visible as a base wall when it is not)
  B.box('concrete', x0, skirt, -0.02, x1, 0, 0.02, [0.46, 0.455, 0.44], TILE.concrete, 1);
  // roof deck
  B.box('roof', x0 + 0.05, h - 0.02, -depth + 0.05, x1 - 0.05, h, -0.05, [0.62, 0.60, 0.56], TILE.roof, 16);
}

function segFrame(THREE, a, b) {
  const dx = b[0] - a[0], dz = b[1] - a[1];
  const len = Math.hypot(dx, dz) || 1e-6;
  const yaw = Math.atan2(-dz / len, dx / len);
  const m = new THREE.Matrix4().makeRotationY(yaw);
  m.setPosition((a[0] + b[0]) / 2, 0, (a[1] + b[1]) / 2);
  return { m, len };
}

/**
 * The San Francisco bay window: a shallow projecting volume whose three (or
 * two-and-a-front) faces are almost entirely glass. Angled = Italianate,
 * squared = Edwardian / Marina stucco.
 */
export function bayWindow(B, THREE, r, o) {
  const hw = o.hw, proj = o.proj ?? 0.85;
  const fh = o.shape === 'square' ? hw : hw - proj * 0.72;
  const y0 = o.y0, y1 = o.y1;
  const cx = o.cx ?? 0;
  const pts = [[-hw, 0], [-fh, proj], [fh, proj], [hw, 0]];
  const bodyKey = o.key, bodyCol = o.col, bodyS = o.s;
  const trim = o.trim, glass = o.glass;

  const T = new THREE.Matrix4().makeTranslation(cx, 0, 0);
  B.with(T, () => {
    // soffit under the bay + its supporting apron
    B.capPoly(bodyKey, pts, y0, mul(bodyCol, 0.72), bodyS, -1);
    B.box('trim', -hw - 0.04, y0 - 0.20, 0, hw + 0.04, y0 + 0.03, proj + 0.10, mul(trim, 0.95), TILE.trim, 63);
    for (let i = 0; i < 3; i++) {
      const bx = -hw * 0.6 + i * hw * 0.6;
      B.box('trim', bx - 0.09, y0 - 0.52, proj * 0.15, bx + 0.09, y0 - 0.18, proj * 0.62, mul(trim, 0.88), TILE.trim, 63);
    }

    for (let sgi = 0; sgi < 3; sgi++) {
      const a = pts[sgi], b = pts[sgi + 1];
      const { m, len } = segFrame(THREE, a, b);
      const front = sgi === 1;
      B.with(m, () => {
        const rows = [];
        for (const f of o.floors) {
          const wy0 = f.y0 + 0.72, wy1 = f.y1 - 0.42;
          const inset = front ? 0.30 : 0.16;
          const gx0 = -len / 2 + inset, gx1 = len / 2 - inset;
          if (gx1 - gx0 < 0.35) continue;
          const cols = [];
          if (front && gx1 - gx0 > 1.15) {
            const midGap = 0.20;
            const half = (gx1 - gx0 - midGap) / 2;
            cols.push({ x0: gx0, x1: gx0 + half, kind: 'sash', depth: 0.30, glass: glass(r), trim, casingW: 0.07, casingD: 0.035, sillOut: 0.06, split: 0.5, muntin: r.bool(0.4) });
            cols.push({ x0: gx0 + half + midGap, x1: gx1, kind: 'sash', depth: 0.30, glass: glass(r), trim, casingW: 0.07, casingD: 0.035, sillOut: 0.06, split: 0.5, muntin: r.bool(0.4) });
          } else {
            cols.push({ x0: gx0, x1: gx1, kind: 'sash', depth: 0.30, glass: glass(r), trim, casingW: 0.07, casingD: 0.035, sillOut: 0.06, split: 0.5, blind: r.bool(0.16) ? r.range(0.45, 0.75) : 0 });
          }
          rows.push({ y0: wy0, y1: wy1, cols });
        }
        wall(B, {
          key: bodyKey, x0: -len / 2, x1: len / 2, y0, y1, z: 0,
          col: bodyCol, s: bodyS, uo: 0, vo: 0, rows,
        });
      });
    }
    // bay cap — reads as the cornice stepping forward over the bay
    B.capPoly('roof', pts, y1, [0.55, 0.53, 0.50], TILE.roof, 1);
  });
}

/** Storey band helper: [{y0,y1}] for `floors` storeys starting at y. */
function bands(y, n, h) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ y0: y + i * h, y1: y + (i + 1) * h });
  return out;
}

/* -------------------------------------------------------------- victorian -- */

export function victorian(B, THREE, r, o) {
  const w = o.w, depth = o.depth, lod = o.lod ?? 0;
  const bodyKey = o.bodyKey || (r.bool(0.62) ? 'siding' : 'stucco');
  const bodyS = TILE[bodyKey];
  const body = o.body;
  const trim = o.trim;
  const accent = o.accent || mul(trim, 0.85);
  const glass = o.glassFn;

  const gh = 3.35;                                 // ground / garage storey
  const fh = r.range(3.25, 3.55);                  // upper storeys
  const nUp = o.floors ?? r.int(2, 3);
  const eave = gh + nUp * fh;
  const CORN = 0.52;
  const x0 = -w / 2, x1 = w / 2;
  const entryRight = r.bool(0.5);
  const gw = Math.min(3.5, w * 0.46);              // garage bay width
  const xSplit = entryRight ? x0 + gw : x1 - gw;

  envelope(B, { w, depth, h: eave + CORN, key: bodyKey, col: body, s: bodyS, skirt: o.skirt });

  // ---- ground storey: garage on one side, raised entry on the other -------
  const stoopTop = r.range(1.05, 1.45);
  const gPanel = entryRight ? [x0, xSplit] : [xSplit, x1];
  const ePanel = entryRight ? [xSplit, x1] : [x0, xSplit];

  wall(B, {
    key: bodyKey, x0: gPanel[0], x1: gPanel[1], y0: 0, y1: gh, z: 0, col: body, s: bodyS,
    rows: [{
      y0: 0.02, y1: 2.32,
      cols: [{
        x0: gPanel[0] + 0.42, x1: gPanel[1] - 0.42, kind: 'garage', depth: 0.24,
        door: o.garage, trim, casingW: 0.15, sill: false, casingD: 0.07,
      }],
    }],
  });

  const ecx = (ePanel[0] + ePanel[1]) / 2;
  wall(B, {
    key: bodyKey, x0: ePanel[0], x1: ePanel[1], y0: 0, y1: gh, z: 0, col: body, s: bodyS,
    rows: [{
      y0: stoopTop, y1: stoopTop + 2.18,
      cols: [{
        x0: ecx - 0.62, x1: ecx + 0.62, kind: 'door', depth: 0.42,
        door: accent, trim, casingW: 0.16, casingD: 0.09, sill: false, hood: true, hoodOut: 0.26,
      }],
    }],
  });
  if (lod === 0 && r.bool(0.6)) stoop(B, { cx: ecx, w: 1.45, top: stoopTop, base: o.stoopBase ?? 0, col: [0.46, 0.455, 0.44], railCol: trim });

  // ---- upper storeys: bay over the garage bay, sash windows beside --------
  const storeys = bands(gh, nUp, fh);
  const bayHalf = Math.min(1.90, gw * 0.47);
  const bayCx = (gPanel[0] + gPanel[1]) / 2;
  const bayProj = r.range(0.72, 0.95);

  bayWindow(B, THREE, r, {
    cx: bayCx, hw: bayHalf, proj: bayProj, y0: gh, y1: eave,
    shape: r.bool(0.75) ? 'angled' : 'square',
    key: bodyKey, col: body, s: bodyS, trim, glass,
    floors: storeys,
  });

  // flat facade either side of the bay
  const segs = [[x0, bayCx - bayHalf], [bayCx + bayHalf, x1]];
  for (const [sx0, sx1] of segs) {
    if (sx1 - sx0 < 0.55) continue;
    const rows = [];
    for (const st of storeys) {
      const wy0 = st.y0 + 0.80, wy1 = st.y1 - 0.48;
      const ww = Math.min(0.95, (sx1 - sx0) - 0.72);
      if (ww < 0.5) continue;
      const cxw = (sx0 + sx1) / 2;
      rows.push({
        y0: wy0, y1: wy1,
        cols: [{
          x0: cxw - ww / 2, x1: cxw + ww / 2, kind: 'sash', depth: 0.30,
          glass: glass(r), trim, hood: lod === 0 && r.bool(0.6), muntin: r.bool(0.35),
          blind: r.bool(0.22) ? r.range(0.4, 0.8) : 0, blindCol: [0.36, 0.34, 0.30],
        }],
      });
    }
    wall(B, { key: bodyKey, x0: sx0, x1: sx1, y0: gh, y1: eave, z: 0, col: body, s: bodyS, rows });
  }

  // belt course between the ground storey and the parlour floor
  belt(B, { x0, x1, y: gh - 0.16, h: 0.20, proj: 0.13, col: mul(trim, 0.97) });

  // ---- roofline ----------------------------------------------------------
  cornice(B, {
    x0, x1, y: eave, col: trim, proj: 0.46, h: CORN, parapet: 0.44, depth: depth,
    wallKey: bodyKey, wallCol: body, wallS: bodyS, wallY0: gh,
    parapetKey: bodyKey, parapetCol: body, parapetS: bodyS,
    bracketStep: 0.86, bracketH: 0.50,
  });
  // the cornice steps forward over the bay
  B.box('trim', bayCx - bayHalf - 0.10, eave, 0, bayCx + bayHalf + 0.10, eave + CORN, bayProj + 0.30,
    mul(trim, 1.04), TILE.trim, 63);
  B.box('trim', bayCx - bayHalf - 0.16, eave + CORN - 0.08, 0, bayCx + bayHalf + 0.16, eave + CORN + 0.10, bayProj + 0.40,
    mul(trim, 1.09), TILE.trim, 63);

  if (lod === 0) {
    groundFurniture(B, { x0: ePanel[0], x1: ePanel[1], rng: r, baseCol: mul(body, 0.72) });
    roofClutter(B, { x0, x1, y: eave + CORN, depth, rng: r });
  }
}

/* ------------------------------------------------------------------ flats -- */

export function flats(B, THREE, r, o) {
  const w = o.w, depth = o.depth, lod = o.lod ?? 0;
  const bodyKey = 'stucco';
  const bodyS = TILE.stucco;
  const body = o.body, trim = o.trim, accent = o.accent || mul(trim, 0.8);
  const glass = o.glassFn;
  const gh = 3.15;
  const fh = r.range(3.05, 3.35);
  const nUp = o.floors ?? r.int(2, 3);
  const eave = gh + nUp * fh;
  const CORN = 0.42;
  const x0 = -w / 2, x1 = w / 2;

  envelope(B, { w, depth, h: eave + CORN, key: bodyKey, col: body, s: bodyS, skirt: o.skirt });

  // ground: two garage bays or a garage plus entry
  const gw = Math.min(5.0, w * 0.58);
  const gx0 = x0 + 0.5, gx1 = gx0 + gw;
  wall(B, {
    key: bodyKey, x0, x1: gx1 + 0.45, y0: 0, y1: gh, z: 0, col: body, s: bodyS,
    rows: [{ y0: 0.02, y1: 2.42, cols: [{ x0: gx0, x1: gx1, kind: 'garage', depth: 0.26, door: o.garage, trim, casingW: 0.14, sill: false }] }],
  });
  const ecx = (gx1 + 0.45 + x1) / 2;
  wall(B, {
    key: bodyKey, x0: gx1 + 0.45, x1, y0: 0, y1: gh, z: 0, col: body, s: bodyS,
    rows: [{
      y0: 0.35, y1: 2.55,
      cols: [{ x0: ecx - 0.58, x1: ecx + 0.58, kind: 'door', depth: 0.55, door: accent, trim, casingW: 0.14, sill: false, hood: true }],
    }],
  });
  if (lod === 0 && o.stoopBase !== undefined && r.bool(0.45)) {
    stoop(B, { cx: ecx, w: 1.35, top: 0.35, base: o.stoopBase, col: [0.46, 0.455, 0.44], railCol: trim });
  }

  const storeys = bands(gh, nUp, fh);

  // squared Edwardian bay running the full height, offset to one side
  const bayHalf = Math.min(2.1, w * 0.30);
  const bayCx = r.bool(0.5) ? x0 + bayHalf + 0.45 : x1 - bayHalf - 0.45;
  bayWindow(B, THREE, r, {
    cx: bayCx, hw: bayHalf, proj: r.range(0.55, 0.78), y0: gh, y1: eave,
    shape: 'square', key: bodyKey, col: body, s: bodyS, trim, glass, floors: storeys,
  });

  for (const [sx0, sx1] of [[x0, bayCx - bayHalf], [bayCx + bayHalf, x1]]) {
    if (sx1 - sx0 < 0.7) continue;
    const n = Math.max(1, Math.floor((sx1 - sx0) / 1.9));
    const rows = [];
    for (const st of storeys) {
      const cols = [];
      for (let i = 0; i < n; i++) {
        const cxw = sx0 + (sx1 - sx0) * ((i + 0.5) / n);
        const ww = Math.min(0.98, (sx1 - sx0) / n - 0.62);
        if (ww < 0.5) continue;
        cols.push({
          x0: cxw - ww / 2, x1: cxw + ww / 2, kind: 'sash', depth: 0.31,
          glass: glass(r), trim, muntin: r.bool(0.25),
          blind: r.bool(0.24) ? r.range(0.4, 0.8) : 0,
        });
      }
      rows.push({ y0: st.y0 + 0.78, y1: st.y1 - 0.5, cols });
    }
    wall(B, { key: bodyKey, x0: sx0, x1: sx1, y0: gh, y1: eave, z: 0, col: body, s: bodyS, rows });
  }

  belt(B, { x0, x1, y: gh - 0.14, h: 0.18, proj: 0.11, col: mul(trim, 0.96) });
  cornice(B, {
    x0, x1, y: eave, col: trim, proj: 0.36, h: CORN, parapet: 0.55, depth,
    wallKey: bodyKey, wallCol: body, wallS: bodyS, wallY0: gh,
    parapetKey: bodyKey, parapetCol: body, parapetS: bodyS,
    brackets: r.bool(0.5), dentils: false, bracketStep: 1.15, frieze: 0.4,
  });

  if (lod === 0) {
    if (r.bool(0.20)) fireEscape(B, { cx: bayCx > 0 ? x0 + 2.2 : x1 - 2.2, w: 2.4, y0: gh + 0.4, fh, floors: nUp, proj: 1.15 });
    groundFurniture(B, { x0, x1, rng: r, baseCol: mul(body, 0.7) });
    roofClutter(B, { x0, x1, y: eave + CORN, depth, rng: r });
  }
}

/* ------------------------------------------------------------- storefront -- */

export function storefront(B, THREE, r, o) {
  const w = o.w, depth = o.depth, lod = o.lod ?? 0;
  const bodyKey = o.bodyKey || (r.bool(0.45) ? 'brick' : 'stucco');
  const bodyS = TILE[bodyKey];
  const body = bodyKey === 'brick' ? o.brick || [0.95, 0.92, 0.9] : o.body;
  const trim = o.trim, glass = o.glassFn;
  const gh = 4.35;
  const fh = r.range(3.15, 3.45);
  const nUp = o.floors ?? (r.bool(0.35) ? 1 : r.int(2, 3));
  const eave = gh + nUp * fh;
  const CORN = 0.48;
  const x0 = -w / 2, x1 = w / 2;

  envelope(B, { w, depth, h: eave + CORN, key: bodyKey, col: body, s: bodyS, skirt: o.skirt });

  // ---- shopfront: pilasters, big glass, recessed entry -------------------
  const pil = 0.42;
  const sy0 = 0.62, sy1 = gh - 1.05;
  const inner0 = x0 + pil, inner1 = x1 - pil;
  const doorW = 1.15;
  const doorAt = r.bool(0.5) ? inner0 + 0.55 : inner1 - 0.55 - doorW;

  wall(B, {
    key: bodyKey, x0, x1, y0: 0, y1: gh, z: 0, col: body, s: bodyS,
    rows: [{
      y0: 0.12, y1: sy1,
      cols: sortCols([
        { x0: inner0, x1: doorAt - 0.10, kind: 'store', depth: 0.30, glass: glass(r), trim, bulkhead: 0.5 },
        { x0: doorAt, x1: doorAt + doorW, kind: 'door', depth: 0.62, door: mul(trim, 0.35), trim, sill: false, casingW: 0.10 },
        { x0: doorAt + doorW + 0.10, x1: inner1, kind: 'store', depth: 0.30, glass: glass(r), trim, bulkhead: 0.5 },
      ].filter((c) => c.x1 - c.x0 > 0.5)),
    }],
  });
  // pilaster faces
  for (const px of [x0, inner1]) {
    B.box('trim', px, 0, 0, px + pil, sy1 + 0.35, 0.10, mul(trim, 0.92), TILE.trim, 1 | 4 | 8 | 16);
  }
  // fascia / sign band
  const fy0 = sy1 + 0.28, fy1 = gh - 0.18;
  B.box('trim', x0 - 0.04, fy0 - 0.16, 0, x1 + 0.04, fy1 + 0.18, 0.15, mul(o.accent || trim, 1.45), TILE.trim, 63);
  signPanel(B, { x0: x0 + 0.55, y0: fy0, x1: x1 - 0.55, y1: fy1, z: 0.15, cell: o.sign ?? r.int(0, 15), frame: mul(o.accent || trim, 1.1) });

  if (lod === 0) {
    awning(B, {
      x0: inner0 + 0.1, x1: inner1 - 0.1, y: sy1 + 0.12, proj: r.range(1.05, 1.45), drop: 0.40,
      col: o.awning || [0.36, 0.14, 0.13],
    });
  }
  if (lod === 0 && o.blade) {
    const by0 = gh + 0.55;
    bladeSign(B, {
      x: r.bool(0.5) ? x0 + 0.95 : x1 - 0.95,
      y0: by0, y1: Math.max(by0 + 3.2, Math.min(eave + 0.35, by0 + 5.6)),
      proj: 1.55, cell: o.bladeCell ?? r.int(0, 4),
    });
  }

  // ---- flats above -------------------------------------------------------
  const storeys = bands(gh, nUp, fh);
  const useBay = r.bool(0.55) && w > 6.5;
  let segs = [[x0 + 0.25, x1 - 0.25]];
  if (useBay) {
    const bayHalf = Math.min(1.95, w * 0.28);
    const bayCx = r.range(x0 + bayHalf + 0.5, x1 - bayHalf - 0.5);
    bayWindow(B, THREE, r, {
      cx: bayCx, hw: bayHalf, proj: r.range(0.62, 0.88), y0: gh, y1: eave,
      shape: r.bool(0.5) ? 'angled' : 'square', key: bodyKey, col: body, s: bodyS, trim, glass, floors: storeys,
    });
    segs = [[x0, bayCx - bayHalf], [bayCx + bayHalf, x1]];
  }
  for (const [sx0, sx1] of segs) {
    if (sx1 - sx0 < 0.8) continue;
    const n = Math.max(1, Math.round((sx1 - sx0) / 2.0));
    const rows = [];
    for (const st of storeys) {
      const cols = [];
      for (let i = 0; i < n; i++) {
        const cxw = sx0 + (sx1 - sx0) * ((i + 0.5) / n);
        const ww = Math.min(1.00, (sx1 - sx0) / n - 0.68);
        if (ww < 0.5) continue;
        cols.push({
          x0: cxw - ww / 2, x1: cxw + ww / 2, kind: 'sash', depth: 0.32,
          glass: glass(r), trim, muntin: r.bool(0.3), hood: lod === 0 && r.bool(0.35),
          blind: r.bool(0.25) ? r.range(0.4, 0.85) : 0,
        });
      }
      rows.push({ y0: st.y0 + 0.72, y1: st.y1 - 0.55, cols });
    }
    wall(B, { key: bodyKey, x0: sx0, x1: sx1, y0: gh, y1: eave, z: 0, col: body, s: bodyS, rows });
  }

  cornice(B, {
    x0, x1, y: eave, col: trim, proj: 0.42, h: CORN, parapet: 0.52, depth,
    wallKey: bodyKey, wallCol: body, wallS: bodyS, wallY0: gh,
    parapetKey: bodyKey, parapetCol: body, parapetS: bodyS, bracketStep: 0.95,
  });

  if (lod === 0) {
    if (r.bool(0.26)) fireEscape(B, { cx: r.range(x0 + 2.0, x1 - 2.0), w: 2.6, y0: gh + 0.35, fh, floors: nUp, proj: 1.2 });
    roofClutter(B, { x0, x1, y: eave + CORN, depth, rng: r });
  }
}

/* -------------------------------------------------------------- brickShop -- */

/** The ref-02 block: low brick commercial, roll-up doors, coping parapet. */
export function brickShop(B, THREE, r, o) {
  const w = o.w, depth = o.depth, lod = o.lod ?? 0;
  const bodyKey = 'brick';
  const bodyS = TILE.brick;
  const body = o.brick || [0.98, 0.94, 0.9];
  const trim = o.trim;
  const glass = o.glassFn;
  const h = r.range(5.2, 6.6);
  const x0 = -w / 2, x1 = w / 2;

  envelope(B, { w, depth, h, key: bodyKey, col: body, s: bodyS, skirt: o.skirt });

  // roll-up bays, evenly spaced, plus one personnel door
  const nBays = Math.max(1, Math.min(4, Math.round(w / 4.4)));
  const cols = [];
  const doorIdx = r.int(0, nBays - 1);
  const bw = w / nBays;
  for (let i = 0; i < nBays; i++) {
    const bx = x0 + bw * (i + 0.5);
    if (i === doorIdx && nBays > 1) {
      cols.push({ x0: bx - 0.60, x1: bx + 0.60, kind: 'door', depth: 0.34, door: mul(trim, 0.4), trim, sill: false, casingW: 0.12 });
    } else {
      const hw = Math.min(1.85, bw * 0.40);
      cols.push({
        x0: bx - hw, x1: bx + hw, kind: 'garage', depth: 0.30,
        door: o.rollup ? o.rollup(r) : [0.32, 0.46, 0.48], trim, casingW: 0.16, casingD: 0.06, sill: false,
      });
    }
  }
  wall(B, {
    key: bodyKey, x0, x1, y0: 0, y1: h, z: 0, col: body, s: bodyS,
    rows: [{ y0: 0.1, y1: 3.55, cols: sortCols(cols) }],
  });

  // clerestory strip above the doors
  const cRows = [];
  const nWin = Math.max(2, Math.round(w / 2.4));
  const wc = [];
  for (let i = 0; i < nWin; i++) {
    const cxw = x0 + w * ((i + 0.5) / nWin);
    const ww = Math.min(1.5, w / nWin - 0.75);
    if (ww < 0.5) continue;
    wc.push({
      x0: cxw - ww / 2, x1: cxw + ww / 2, kind: r.bool(0.2) ? 'grille' : 'store', depth: 0.28,
      glass: glass(r), trim, bulkhead: 0, casingW: 0.10, sill: false,
    });
  }
  cRows.push({ y0: 3.95, y1: Math.min(h - 0.9, 5.35), cols: wc });
  wall(B, { key: bodyKey, x0, x1, y0: 3.55, y1: h, z: 0, col: body, s: bodyS, rows: cRows });

  // brick soldier course + concrete band under the clerestory
  B.box('concrete', x0 - 0.03, 3.62, 0, x1 + 0.03, 3.82, 0.09, [0.66, 0.65, 0.62], TILE.concrete, 63);

  copingParapet(B, { x0, x1, y: h, depth, h: r.range(0.7, 1.05), key: bodyKey, col: body, s: bodyS });
  if (o.sign !== undefined) {
    signPanel(B, { x0: -Math.min(4.2, w * 0.34), y0: h + 0.15, x1: Math.min(4.2, w * 0.34), y1: h + 0.72, z: 0.05, cell: o.sign, frame: [0.22, 0.22, 0.23] });
  }
  if (lod === 0) {
    groundFurniture(B, { x0, x1, rng: r, baseCourse: false });
    roofClutter(B, { x0, x1, y: h, depth, rng: r });
  }
}

/* -------------------------------------------------------------- warehouse -- */

export function warehouse(B, THREE, r, o) {
  const w = o.w, depth = o.depth, lod = o.lod ?? 0;
  const bodyKey = 'corrugated';
  const bodyS = TILE.corrugated;
  const body = o.metalCol || [0.80, 0.82, 0.82];
  const trim = o.trim;
  const glass = o.glassFn;
  const h = r.range(6.2, 8.2);
  const x0 = -w / 2, x1 = w / 2;
  const baseH = 1.55;

  envelope(B, { w, depth, h, key: bodyKey, col: body, s: bodyS, skirt: o.skirt });

  const nBays = Math.max(1, Math.min(3, Math.round(w / 6.2)));
  const cols = [];
  const bw = w / nBays;
  for (let i = 0; i < nBays; i++) {
    const bx = x0 + bw * (i + 0.5);
    const hw = Math.min(2.15, bw * 0.36);
    cols.push({
      x0: bx - hw, x1: bx + hw, kind: 'garage', depth: 0.34,
      door: o.rollup ? o.rollup(r) : [0.40, 0.42, 0.40], trim, casingW: 0.18, casingD: 0.08, sill: false,
    });
  }
  wall(B, {
    key: bodyKey, x0, x1, y0: baseH, y1: h, z: 0, col: body, s: bodyS,
    rows: [
      { y0: baseH + 0.05, y1: 4.15, cols: sortCols(cols) },
      {
        y0: h - 2.05, y1: h - 0.75,
        cols: (() => {
          const out = [];
          const n = Math.max(2, Math.round(w / 3.0));
          for (let i = 0; i < n; i++) {
            const cxw = x0 + w * ((i + 0.5) / n);
            const ww = Math.min(2.0, w / n - 0.9);
            if (ww < 0.5) continue;
            out.push({ x0: cxw - ww / 2, x1: cxw + ww / 2, kind: 'grille', depth: 0.26, trim, casingW: 0.08, sill: false });
          }
          return out;
        })(),
      },
    ],
  });
  // concrete tilt-up base
  B.box('concrete', x0, 0, -0.03, x1, baseH, 0.03, [0.62, 0.615, 0.60], TILE.concrete, 1 | 16);
  // eave flashing
  B.box('metal', x0 - 0.09, h, -depth, x1 + 0.09, h + 0.22, 0.16, [0.30, 0.31, 0.31], TILE.metal, 1 | 4 | 8 | 16);

  if (o.sign !== undefined) {
    signPanel(B, { x0: -Math.min(3.8, w * 0.3), y0: h - 0.05, x1: Math.min(3.8, w * 0.3), y1: h + 0.62, z: 0.18, cell: o.sign, frame: [0.22, 0.22, 0.23] });
  }
  if (lod === 0) roofClutter(B, { x0, x1, y: h, depth, rng: r });
}

/* ------------------------------------------------------------------ tower -- */

/** Downtown. Cheap on purpose — at 400+ m it is silhouette and haze. */
export function tower(B, THREE, r, o) {
  const w = o.w, d = o.depth, h = o.h;
  const col = o.col || [0.80, 0.83, 0.85];
  const x0 = -w / 2, x1 = w / 2;
  const taper = o.taper ?? 0;

  if (taper > 0) {
    // Transamerica-style tapered shaft
    const steps = 10;
    for (let i = 0; i < steps; i++) {
      const t0 = i / steps, t1 = (i + 1) / steps;
      const mw = w * (1 - taper * (t0 + t1) / 2);
      const md = d * (1 - taper * (t0 + t1) / 2);
      B.box('curtain', -mw / 2, h * t0, -md / 2, mw / 2, h * t1, md / 2, col, TILE.curtain, 1 | 2 | 4 | 8);
    }
    B.box('concrete', -w * 0.03, h, -d * 0.03, w * 0.03, h + h * 0.14, d * 0.03, mul(col, 0.9), TILE.concrete, 63);
    return;
  }

  const setback = o.setback ?? 0;
  const hMain = h * (1 - setback * 0.35);
  B.box('curtain', x0, 0, -d, x1, hMain, 0, col, TILE.curtain, 1 | 2 | 4 | 8);
  B.box('concrete', x0 - 0.4, hMain, -d - 0.4, x1 + 0.4, hMain + 0.9, 0.4, mul(col, 0.86), TILE.concrete, 63);
  if (setback > 0) {
    const k = 0.74;
    B.box('curtain', x0 * k, hMain + 0.9, -d * k, x1 * k, h, 0, col, TILE.curtain, 1 | 2 | 4 | 8 | 16);
    B.box('concrete', x0 * k - 0.3, h, -d * k - 0.3, x1 * k + 0.3, h + 0.7, 0.3, mul(col, 0.86), TILE.concrete, 63);
  } else {
    B.box('concrete', x0, hMain + 0.9, -d, x1, hMain + 0.9, 0, mul(col, 0.8), TILE.concrete, 16);
  }
  // mechanical penthouse + mast
  const mh = h + (setback ? 0.7 : 0.9);
  B.box('concrete', -w * 0.18, mh, -d * 0.55, w * 0.18, mh + r.range(2.5, 5.5), -d * 0.12, mul(col, 0.82), TILE.concrete, 63);
  if (r.bool(0.5)) B.box('metal', -0.3, mh, -d * 0.4, 0.3, mh + r.range(6, 16), -d * 0.4 + 0.6, [0.25, 0.26, 0.27], TILE.metal, 63);
}

/* ----------------------------------------------------------------- fabric -- */

/** Distant residential hill block. One textured box, nothing more. */
export function fabric(B, THREE, r, o) {
  const w = o.w, d = o.depth, h = o.h;
  const col = o.col || [0.85, 0.83, 0.78];
  B.box('curtain', -w / 2, -3, -d, w / 2, h, 0, col, TILE.curtain, 1 | 2 | 4 | 8);
  B.box('roof', -w / 2 - 0.2, h, -d - 0.2, w / 2 + 0.2, h + 0.35, 0.2, mul(col, 0.55), TILE.roof, 63);
}

/* ------------------------------------------------------------------ utils -- */

function sortCols(cols) {
  return cols.slice().sort((a, b) => a.x0 - b.x0);
}
