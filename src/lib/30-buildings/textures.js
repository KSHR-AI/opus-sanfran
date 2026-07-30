/**
 * 30-buildings / textures — every facade material is drawn to a <canvas> here.
 * No imported art assets anywhere.
 *
 * Convention: albedo canvases for *painted* surfaces (stucco, wood siding,
 * trim, awning canvas, roll-up slats) are drawn near-GREY with a mean luminance
 * around 0.80 so a per-vertex tint can carry them anywhere in the SF "painted
 * lady" palette without going muddy. Surfaces whose colour is intrinsic — brick,
 * weathered concrete, tar-and-gravel roofing — are drawn in colour and only
 * lightly modulated by the tint.
 */

/* ------------------------------------------------------------------ noise -- */

function ihash(x, y, s) {
  let h = (Math.imul(x | 0, 374761393) + Math.imul(y | 0, 668265263) + Math.imul(s | 0, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) | 0;
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

/** Value noise on a torus of integer period P — tiles seamlessly. */
function vnoise(x, y, P, s) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const wrap = (v) => ((v % P) + P) % P;
  const xa = wrap(x0), xb = wrap(x0 + 1), ya = wrap(y0), yb = wrap(y0 + 1);
  const a = ihash(xa, ya, s), b = ihash(xb, ya, s);
  const c = ihash(xa, yb, s), d = ihash(xb, yb, s);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}

/** u,v in [0,1). Tiles over the unit square. */
export function fbm(u, v, P, oct, s) {
  let amp = 0.5, sum = 0, norm = 0, p = P;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(u * p, v * p, p, s + i * 37);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

function cv(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);

/* ---------------------------------------------------------------- stucco -- */

/** Worn painted stucco. Trowel blotch + fine grain + rain streaks near the base. */
export function stuccoCanvas(size = 256, seed = 3) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const grain = fbm(u, v, 48, 3, seed);
      const blotch = fbm(u, v, 6, 3, seed + 17);
      const tooth = fbm(u, v, 120, 2, seed + 5);
      let l = 0.855 + (grain - 0.5) * 0.17 + (blotch - 0.5) * 0.13 + (tooth - 0.5) * 0.09;
      // vertical weathering streaks — a hint, not corduroy
      const streak = fbm(u, v * 0.35, 22, 2, seed + 91);
      l -= Math.max(0, streak - 0.66) * 0.34;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = q; d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  // a couple of hairline cracks
  g.strokeStyle = 'rgba(90,90,90,0.32)';
  g.lineWidth = 1;
  for (let i = 0; i < 5; i++) {
    let px = ihash(i, 7, seed) * size, py = ihash(i, 11, seed) * size;
    g.beginPath(); g.moveTo(px, py);
    for (let k = 0; k < 9; k++) {
      px += (ihash(i, k + 30, seed) - 0.45) * 14;
      py += ihash(i, k + 60, seed) * 11;
      g.lineTo(px, py);
    }
    g.stroke();
  }
  return c;
}

/* ------------------------------------------------------- wood lap siding -- */

/** Horizontal lap siding — the Victorian body material. Grey, meant to be tinted. */
export function sidingCanvas(size = 256, seed = 5, boards = 12) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  const bh = size / boards;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const inBoard = (y % bh) / bh;
    // lap shadow at the top of each board, highlight along the bottom lip
    let shade = 1;
    if (inBoard < 0.09) shade = 0.56 + inBoard / 0.09 * 0.36;
    else if (inBoard > 0.93) shade = 1.10;
    else shade = 0.92 + inBoard * 0.14;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const grain = fbm(u * 1.0, v * 0.16, 64, 2, seed);
      const blotch = fbm(u, v, 5, 2, seed + 23);
      const streak = fbm(u, v * 0.30, 20, 2, seed + 61);
      let l = 0.855 * shade + (grain - 0.5) * 0.075 + (blotch - 0.5) * 0.09
        - Math.max(0, streak - 0.70) * 0.22;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = q; d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ----------------------------------------------------------------- brick -- */

export function brickCanvas(size = 512, seed = 9, opts = {}) {
  const rows = opts.rows || 16;
  const cols = opts.cols || 8;
  const base = opts.base || [148, 86, 68];
  const c = cv(size, size), g = c.getContext('2d');
  const bh = size / rows, bw = size / cols;
  const mortar = opts.mortar || '#a9a49a';
  g.fillStyle = mortar;
  g.fillRect(0, 0, size, size);
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * bw * 0.5;
    for (let k = -1; k <= cols; k++) {
      const x = k * bw + off, y = r * bh;
      const h = ihash(k + 3, r + 7, seed);
      const h2 = ihash(k + 13, r + 5, seed + 3);
      const f = 0.72 + h * 0.5;
      const cool = (h2 - 0.5) * 26;
      g.fillStyle = `rgb(${clamp255(base[0] * f + cool * 0.3)},${clamp255(base[1] * f + cool * 0.5)},${clamp255(base[2] * f + cool)})`;
      g.fillRect(x + 1.1, y + 1.1, bw - 2.2, bh - 2.2);
    }
  }
  // grime / efflorescence pass
  const img = g.getImageData(0, 0, size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 24, 3, seed + 41);
      const s = fbm(u, v * 0.1, 30, 2, seed + 77);
      const f = 0.90 + (n - 0.5) * 0.20 - Math.max(0, s - 0.6) * 0.28;
      const p = (y * size + x) * 4;
      d[p] = clamp255(d[p] * f);
      d[p + 1] = clamp255(d[p + 1] * f);
      d[p + 2] = clamp255(d[p + 2] * f);
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ------------------------------------------------------------- concrete -- */

export function concreteCanvas(size = 256, seed = 13) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 40, 4, seed);
      const b = fbm(u, v, 7, 2, seed + 31);
      const s = fbm(u, v * 0.14, 26, 2, seed + 63);
      let l = 0.80 + (n - 0.5) * 0.10 + (b - 0.5) * 0.10 - Math.max(0, s - 0.62) * 0.30;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = clamp255(l * 253); d[p + 2] = clamp255(l * 248); d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ------------------------------------------------------------ corrugated -- */

/** Vertical-rib corrugated steel with rust bleed at the bottom. Tile = 1 x 1 m. */
export function corrugatedCanvas(size = 256, seed = 19, ribs = 10) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const ph = (u * ribs) % 1;
      // asymmetric rib profile: bright crest, dark valley
      const rib = 0.66 + 0.42 * Math.pow(Math.max(0, Math.sin(ph * Math.PI)), 0.65);
      const n = fbm(u, v, 44, 3, seed);
      const rust = Math.max(0, fbm(u, v * 0.2, 18, 3, seed + 55) - 0.55) * 1.9;
      let l = 0.82 * rib + (n - 0.5) * 0.07;
      const p = (y * size + x) * 4;
      d[p] = clamp255((l * (1 - rust) + rust * 0.42) * 255);
      d[p + 1] = clamp255((l * (1 - rust) + rust * 0.27) * 255);
      d[p + 2] = clamp255((l * (1 - rust) + rust * 0.20) * 255);
      d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ------------------------------------------------- roll-up / slat door ---- */

/** Horizontal slat roll-up door. Grey — tinted teal / blue / grey per door. */
export function slatCanvas(size = 256, seed = 23, slats = 18) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  const sh = size / slats;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    const t = (y % sh) / sh;
    let shade;
    if (t < 0.14) shade = 0.58 + t / 0.14 * 0.34;               // seam shadow
    else shade = 0.92 + 0.20 * Math.sin((t - 0.14) / 0.86 * Math.PI);
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 36, 2, seed);
      const dent = fbm(u, v * 0.4, 9, 2, seed + 12);
      const wear = Math.max(0, fbm(u, v * 0.3, 14, 2, seed + 88) - 0.58) * 1.3;
      let l = 0.80 * shade + (n - 0.5) * 0.06 + (dent - 0.5) * 0.09;
      const p = (y * size + x) * 4;
      d[p] = clamp255((l * (1 - wear) + wear * 0.46) * 255);
      d[p + 1] = clamp255((l * (1 - wear) + wear * 0.36) * 255);
      d[p + 2] = clamp255((l * (1 - wear) + wear * 0.31) * 255);
      d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ---------------------------------------------------------------- awning -- */

/** Vertical canvas stripes, grey — tinted per awning. Tile = 1 x 1 m. */
export function awningCanvas(size = 128, seed = 27, stripes = 6) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const band = Math.floor(u * stripes) % 2;
      const n = fbm(u, v, 30, 2, seed);
      let l = (band ? 0.92 : 0.74) + (n - 0.5) * 0.06;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = q; d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ------------------------------------------------------------ tar & gravel -- */

export function roofCanvas(size = 128, seed = 31) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 60, 3, seed);
      const b = fbm(u, v, 8, 2, seed + 9);
      const l = 0.40 + (n - 0.5) * 0.34 + (b - 0.5) * 0.14;
      const p = (y * size + x) * 4;
      d[p] = clamp255(l * 245); d[p + 1] = clamp255(l * 240); d[p + 2] = clamp255(l * 232); d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* -------------------------------------------------- distant tower curtain -- */

/**
 * Window-grid used for everything past ~250 m: downtown curtain wall and the
 * residential hill fabric. One tile = 4 m wide x 3.4 m tall (a floor).
 */
export function curtainCanvas(size = 256, seed = 37, cols = 4, rows = 3, opts = {}) {
  const glass = opts.glass || '#3d5a72';
  const spandrel = opts.spandrel || '#9aa2a6';
  const c = cv(size, size), g = c.getContext('2d');
  g.fillStyle = spandrel;
  g.fillRect(0, 0, size, size);
  const cw = size / cols, rh = size / rows;
  for (let r = 0; r < rows; r++) {
    for (let k = 0; k < cols; k++) {
      const h = ihash(k, r, seed);
      g.fillStyle = glass;
      g.globalAlpha = 1;
      g.fillRect(k * cw + cw * 0.13, r * rh + rh * 0.16, cw * 0.74, rh * 0.56);
      // a few lit / blinded panes so the grid is not uniform
      if (h > 0.86) {
        g.fillStyle = 'rgba(226,222,206,0.65)';
        g.fillRect(k * cw + cw * 0.13, r * rh + rh * 0.16, cw * 0.74, rh * 0.56);
      } else if (h < 0.13) {
        g.fillStyle = 'rgba(255,255,255,0.22)';
        g.fillRect(k * cw + cw * 0.13, r * rh + rh * 0.16, cw * 0.74, rh * 0.24);
      }
    }
  }
  g.globalAlpha = 1;
  // mullion + floor-line grime
  const img = g.getImageData(0, 0, size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 20, 2, seed + 5);
      const f = 0.92 + (n - 0.5) * 0.16;
      const p = (y * size + x) * 4;
      d[p] = clamp255(d[p] * f); d[p + 1] = clamp255(d[p + 1] * f); d[p + 2] = clamp255(d[p + 2] * f);
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ------------------------------------------------------------ sign atlas -- */

export const SIGN_COLS = 4;
export const SIGN_ROWS = 4;

const SIGNS = [
  { t: 'MISSION MARKET', bg: '#f0ece0', fg: '#8f2f24', font: 'bold 74px serif', rule: '#8f2f24' },
  { t: 'GOLDEN GATE LIQUORS', bg: '#1d3f6b', fg: '#f2dfa0', font: 'bold 58px sans-serif', rule: '#f2dfa0' },
  { t: 'TAQUERIA', bg: '#d8531f', fg: '#fff4d8', font: 'bold 92px sans-serif', rule: '#fff4d8' },
  { t: 'LAUNDROMAT', bg: '#e8e4d6', fg: '#1f5c86', font: 'bold 76px sans-serif', rule: '#1f5c86' },
  { t: '海鮮酒家', bg: '#8e1b18', fg: '#f6d64e', font: 'bold 104px serif', rule: '#f6d64e' },
  { t: 'HARDWARE', bg: '#28503a', fg: '#efe6cf', font: 'bold 84px serif', rule: '#efe6cf' },
  { t: 'CAFE TRIESTE', bg: '#f4efe2', fg: '#2c4a30', font: 'bold 70px serif', rule: '#2c4a30' },
  { t: 'PHARMACY', bg: '#e6e9ec', fg: '#1c4a7a', font: 'bold 82px sans-serif', rule: '#c02a24' },
  { t: 'AUTO BODY', bg: '#cfd2d4', fg: '#23262b', font: 'bold 84px monospace', rule: '#23262b' },
  { t: 'NOODLE HOUSE', bg: '#b4302a', fg: '#f7e9c2', font: 'bold 66px sans-serif', rule: '#f7e9c2' },
  { t: 'BARBER', bg: '#f2f0ea', fg: '#123a63', font: 'bold 90px serif', rule: '#b02a26' },
  { t: 'CORNER GROCERY', bg: '#2f6650', fg: '#f4ecd8', font: 'bold 60px sans-serif', rule: '#f4ecd8' },
  { t: 'BOOKS  &  MAPS', bg: '#e9dfc6', fg: '#4a3216', font: 'bold 64px serif', rule: '#4a3216' },
  { t: 'DIM SUM', bg: '#f5c53a', fg: '#7d1d17', font: 'bold 92px sans-serif', rule: '#7d1d17' },
  { t: 'FLORIST', bg: '#efe7ee', fg: '#6a2f5c', font: 'bold 84px serif', rule: '#6a2f5c' },
  { t: 'PARTS  •  TIRES', bg: '#1f2328', fg: '#e8b53a', font: 'bold 62px monospace', rule: '#e8b53a' },
];

export function signAtlasCanvas(cellW = 512, cellH = 256) {
  const c = cv(cellW * SIGN_COLS, cellH * SIGN_ROWS);
  const g = c.getContext('2d');
  g.fillStyle = '#1a1a1a';
  g.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < SIGNS.length; i++) {
    const s = SIGNS[i];
    const cx = (i % SIGN_COLS) * cellW, cy = Math.floor(i / SIGN_COLS) * cellH;
    g.save();
    g.translate(cx, cy);
    g.fillStyle = s.bg;
    g.fillRect(0, 0, cellW, cellH);
    // panel bevel
    const gr = g.createLinearGradient(0, 0, 0, cellH);
    gr.addColorStop(0, 'rgba(255,255,255,0.16)');
    gr.addColorStop(0.45, 'rgba(255,255,255,0.0)');
    gr.addColorStop(1, 'rgba(0,0,0,0.20)');
    g.fillStyle = gr;
    g.fillRect(0, 0, cellW, cellH);
    g.strokeStyle = s.rule;
    g.lineWidth = 7;
    g.strokeRect(13, 13, cellW - 26, cellH - 26);
    g.fillStyle = s.fg;
    g.font = s.font;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    let txt = s.t;
    let m = g.measureText(txt);
    if (m.width > cellW - 62) {
      const px = parseInt(s.font.match(/(\d+)px/)[1], 10);
      const scaled = Math.max(28, Math.floor(px * (cellW - 62) / m.width));
      g.font = s.font.replace(/\d+px/, `${scaled}px`);
    }
    g.fillText(txt, cellW / 2, cellH / 2 + 3);
    // grime
    g.fillStyle = 'rgba(40,38,34,0.10)';
    g.fillRect(0, cellH * 0.80, cellW, cellH * 0.20);
    g.restore();
  }
  return c;
}

/** UV rect (u0,v0,u1,v1) of sign cell i in the atlas. v is flipped for GL. */
export function signCellUV(i) {
  const n = i % SIGNS.length;
  const cx = n % SIGN_COLS, cy = Math.floor(n / SIGN_COLS);
  const u0 = cx / SIGN_COLS, u1 = (cx + 1) / SIGN_COLS;
  // canvas row 0 is the TOP; CanvasTexture flipY=true already handles that.
  const v1 = 1 - cy / SIGN_ROWS, v0 = 1 - (cy + 1) / SIGN_ROWS;
  return [u0 + 0.001, v0 + 0.002, u1 - 0.001, v1 - 0.002];
}

export const SIGN_COUNT = SIGNS.length;

/* ---------------------------------------------------- vertical blade sign -- */

const VSIGNS = [
  { t: 'HOTEL', bg: '#8f2420', fg: '#f6e6b4', rule: '#f6e6b4' },
  { t: 'CINEMA', bg: '#153a5c', fg: '#f2c34a', rule: '#f2c34a' },
  { t: 'CAFE', bg: '#1f5240', fg: '#f4ead0', rule: '#f4ead0' },
  { t: 'BAR', bg: '#2a2c33', fg: '#e8543a', rule: '#e8543a' },
  { t: 'ROOMS', bg: '#d8ac30', fg: '#3a2410', rule: '#3a2410' },
];

/**
 * The projecting blade sign — a Market/Mission Street signature and the single
 * loudest piece of street furniture a San Francisco commercial block owns.
 * Two cells side by side, each 256 x 1024, letters stacked top to bottom.
 */
export function verticalSignCanvas(cw = 256, ch = 1024) {
  const c = cv(cw * VSIGNS.length, ch);
  const g = c.getContext('2d');
  for (let i = 0; i < VSIGNS.length; i++) {
    const s = VSIGNS[i];
    g.save();
    g.translate(i * cw, 0);
    g.fillStyle = s.bg;
    g.fillRect(0, 0, cw, ch);
    const gr = g.createLinearGradient(0, 0, cw, 0);
    gr.addColorStop(0, 'rgba(255,255,255,0.20)');
    gr.addColorStop(0.4, 'rgba(255,255,255,0.0)');
    gr.addColorStop(1, 'rgba(0,0,0,0.26)');
    g.fillStyle = gr;
    g.fillRect(0, 0, cw, ch);
    g.strokeStyle = s.rule;
    g.lineWidth = 9;
    g.strokeRect(15, 15, cw - 30, ch - 30);
    // bulb border, like a real marquee blade
    g.fillStyle = '#f7edcb';
    const bulbs = 15;
    for (let k = 0; k < bulbs; k++) {
      const by = 46 + (ch - 92) * (k / (bulbs - 1));
      g.beginPath(); g.arc(30, by, 7, 0, Math.PI * 2); g.fill();
      g.beginPath(); g.arc(cw - 30, by, 7, 0, Math.PI * 2); g.fill();
    }
    const n = s.t.length;
    const cell = (ch - 130) / n;
    const fs = Math.min(cell * 0.86, cw * 0.60);
    g.font = `bold ${fs | 0}px sans-serif`;
    g.fillStyle = s.fg;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    for (let k = 0; k < n; k++) {
      g.fillText(s.t[k], cw / 2, 65 + cell * (k + 0.5));
    }
    g.restore();
  }
  return c;
}

export const VSIGN_COUNT = VSIGNS.length;

/** UV rect of vertical-sign cell i. */
export function vsignCellUV(i) {
  const n = i % VSIGNS.length;
  return [n / VSIGNS.length + 0.002, 0.002, (n + 1) / VSIGNS.length - 0.002, 0.998];
}

/* ------------------------------------------------------------ painted trim -- */

/** Smooth gloss paint for trim, sashes and doors — almost flat, just enough
 *  tooth to keep large mouldings from reading as vector art. */
export function paintCanvas(size = 128, seed = 71) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const n = fbm(u, v, 26, 3, seed);
      const b = fbm(u, v, 5, 2, seed + 13);
      const l = 0.885 + (n - 0.5) * 0.055 + (b - 0.5) * 0.055;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = clamp255(l * 251); d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* ----------------------------------------------------------- window grime -- */

/**
 * Roughness map for glass. Mostly near-mirror with dirty patches that scatter,
 * so a row of panes stops reading as one flat sheet of painted navy — this is
 * the only channel that actually modulates a dielectric's reflection.
 */
export function glassRoughCanvas(size = 128, seed = 83) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const blotch = fbm(u, v, 4, 3, seed);
      const streak = fbm(u, v * 0.3, 16, 2, seed + 29);
      const fine = fbm(u, v, 40, 2, seed + 61);
      let rgh = 0.07 + Math.max(0, blotch - 0.46) * 0.62
        + Math.max(0, streak - 0.60) * 0.45 + (fine - 0.5) * 0.05;
      if (rgh > 0.42) rgh = 0.42;
      const p = (y * size + x) * 4;
      const q = clamp255(rgh * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = q; d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}
