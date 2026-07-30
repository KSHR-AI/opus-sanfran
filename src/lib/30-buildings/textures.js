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

/** Value noise on a torus of integer periods Px,Py — tiles seamlessly. */
function vnoise(x, y, Px, Py, s) {
  const x0 = Math.floor(x), y0 = Math.floor(y);
  const fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const wx = (v) => ((v % Px) + Px) % Px;
  const wy = (v) => ((v % Py) + Py) % Py;
  const xa = wx(x0), xb = wx(x0 + 1), ya = wy(y0), yb = wy(y0 + 1);
  const a = ihash(xa, ya, s), b = ihash(xb, ya, s);
  const c = ihash(xa, yb, s), d = ihash(xb, yb, s);
  return (a + (b - a) * sx) + ((c + (d - c) * sx) - (a + (b - a) * sx)) * sy;
}

/** u,v in [0,1). Tiles over the unit square. */
export function fbm(u, v, P, oct, s) {
  let amp = 0.5, sum = 0, norm = 0, p = P;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(u * p, v * p, p, p, s + i * 37);
    norm += amp;
    amp *= 0.5;
    p *= 2;
  }
  return sum / norm;
}

/**
 * Anisotropic seamless fbm: independent periods in u and v. A large Pu against
 * a small Pv stretches every cell vertically, which is how a rain streak is
 * drawn without a canvas gradient that would break the tile seam.
 */
export function fbm2(u, v, Pu, Pv, oct, s) {
  let amp = 0.5, sum = 0, norm = 0, pu = Pu, pv = Pv;
  for (let i = 0; i < oct; i++) {
    sum += amp * vnoise(u * pu, v * pv, pu, pv, s + i * 37);
    norm += amp;
    amp *= 0.5;
    pu *= 2; pv *= 2;
  }
  return sum / norm;
}

/**
 * fbm() normalises by the amplitude sum, so a 3-4 octave field only ever
 * occupies about 0.27..0.73 — feeding it straight into a mix() silently halves
 * every amplitude you author and never reaches the ends of the range. Every
 * *grime* term below is stretched through this first.
 */
function stretch(x, k = 2.1) {
  const y = (x - 0.5) * k + 0.5;
  return y < 0 ? 0 : y > 1 ? 1 : y;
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
      const tooth = fbm(u, v, 120, 2, seed + 5);
      // 2.45 m tile: freq 3 = ~80 cm patches, freq 8 = ~30 cm. Both survive to
      // 20 m; the old freq-48 grain alone integrates to flat grey past 2 m.
      const patch = stretch(fbm(u, v, 3, 4, seed + 41), 2.3);
      const blotch = stretch(fbm(u, v, 8, 3, seed + 17), 1.9);
      let l = 0.855 + (grain - 0.5) * 0.11 + (tooth - 0.5) * 0.09
        + (patch - 0.5) * 0.21 + (blotch - 0.5) * 0.12;
      // vertical weathering streaks — a hint, not corduroy. The long runs come
      // from the world-scale layer; anything strong at tile pitch reads as
      // repeating water damage the moment the camera gets within three metres.
      const streak = stretch(fbm2(u, v, 22, 5, 3, seed + 91), 1.7);
      l -= Math.max(0, streak - 0.64) * 0.36;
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
      const grain = fbm2(u, v, 64, 10, 2, seed);
      // 1.85 m tile: freq 3 = 60 cm chalked/patched paint, freq 7 = 26 cm.
      const patch = stretch(fbm(u, v, 3, 4, seed + 41), 2.3);
      const blotch = stretch(fbm(u, v, 7, 3, seed + 23), 1.9);
      const streak = stretch(fbm2(u, v, 20, 4, 3, seed + 61), 1.7);
      let l = 0.855 * shade + (grain - 0.5) * 0.075
        + (patch - 0.5) * 0.22 + (blotch - 0.5) * 0.13
        - Math.max(0, streak - 0.62) * 0.34;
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
  // A repointed wall is not one colour. `patch` is a ~40 cm field (freq 3 on a
  // 1.22 m tile) that swings whole neighbourhoods of bricks toward a bleached
  // buff or a dark over-fired purple, which is the thing that reads as brick
  // from across a street — per-brick jitter alone averages back to one hue.
  const buff = [186, 158, 128];
  const dark = [96, 52, 46];
  for (let r = 0; r < rows; r++) {
    const off = (r % 2) * bw * 0.5;
    for (let k = -1; k <= cols; k++) {
      const x = k * bw + off, y = r * bh;
      const h = ihash(k + 3, r + 7, seed);
      const h2 = ihash(k + 13, r + 5, seed + 3);
      const f = 0.72 + h * 0.5;
      const cool = (h2 - 0.5) * 26;
      const pt = stretch(fbm((x + bw * 0.5) / size, (y + bh * 0.5) / size, 3, 3, seed + 201), 2.4);
      const tgt = pt > 0.5 ? buff : dark;
      const mixw = Math.min(0.72, Math.abs(pt - 0.5) * 1.5);
      const bl = (i) => base[i] * (1 - mixw) + tgt[i] * mixw;
      g.fillStyle = `rgb(${clamp255(bl(0) * f + cool * 0.3)},${clamp255(bl(1) * f + cool * 0.5)},${clamp255(bl(2) * f + cool)})`;
      g.fillRect(x + 1.1, y + 1.1, bw - 2.2, bh - 2.2);
    }
  }
  // grime / efflorescence pass
  const img = g.getImageData(0, 0, size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      // freq 24 on a 1.22 m tile is 5 cm speckle — it integrates to flat grey
      // past 2 m. Half its amplitude, and carry the rest at freq 3 (40 cm).
      const n = fbm(u, v, 24, 3, seed + 41);
      const lo = stretch(fbm(u, v, 3, 4, seed + 41), 2.3);
      const s = stretch(fbm2(u, v, 30, 6, 3, seed + 77), 1.8);
      const f = 0.90 + (n - 0.5) * 0.10 + (lo - 0.5) * 0.30
        - Math.max(0, s - 0.58) * 0.42;
      const p = (y * size + x) * 4;
      d[p] = clamp255(d[p] * f);
      d[p + 1] = clamp255(d[p + 1] * (f - (1 - f) * 0.10));
      d[p + 2] = clamp255(d[p + 2] * (f - (1 - f) * 0.16));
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
      // 3.1 m tile: freq 3 = 1 m form-pour blotch, freq 7 = 44 cm.
      const patch = stretch(fbm(u, v, 3, 4, seed + 41), 2.3);
      const b = stretch(fbm(u, v, 7, 3, seed + 31), 1.9);
      const s = stretch(fbm2(u, v, 26, 5, 3, seed + 63), 1.7);
      let l = 0.80 + (n - 0.5) * 0.06 + (patch - 0.5) * 0.18 + (b - 0.5) * 0.11
        - Math.max(0, s - 0.60) * 0.34;
      const p = (y * size + x) * 4;
      const q = clamp255(l * 255);
      d[p] = q; d[p + 1] = clamp255(l * 253); d[p + 2] = clamp255(l * 248); d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  return c;
}

/* --------------------------------------------------------- world grime ---- */

/**
 * The one texture that is NOT tiled at material scale. Every albedo above tiles
 * at 1.2-3.1 m, so whatever wear is baked into it repeats byte-identically at
 * that pitch and no wall can ever own a stain bigger than its own tile. This
 * one is sampled in WORLD space at a ~14 m pitch, which never phase-aligns with
 * any of them, so each building ends up with a unique unrepeated blotch field.
 *
 * Single channel (R). Roughly uniform over 0..1: 0 = filthy, 1 = clean.
 */
export function mottleCanvas(size = 512, seed = 47) {
  const c = cv(size, size), g = c.getContext('2d');
  const img = g.createImageData(size, size), d = img.data;
  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const big = stretch(fbm(u, v, 2, 4, seed), 2.6);            // ~7 m fields
      const mid = stretch(fbm(u, v, 5, 3, seed + 13), 2.1);       // ~2.8 m
      // 8-ish soft vertical runs: rain off a sill, never a canvas gradient,
      // which would tear the tile seam.
      const drip = stretch(fbm2(u, v, 9, 2, 3, seed + 29), 1.9);
      let m = big * 0.58 + mid * 0.42;
      m = stretch(m, 1.30);
      m -= Math.max(0, drip - 0.70) * 0.80;
      m = 0.26 + m * 0.84;
      m = m < 0 ? 0 : m > 1 ? 1 : m;
      const p = (y * size + x) * 4;
      const q = clamp255(m * 255);
      d[p] = q; d[p + 1] = q; d[p + 2] = q; d[p + 3] = 255;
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

/**
 * Horizontal slat roll-up door. In the reference this is the single most
 * convincing surface in the frame, and the reason is that the paint is *gone*
 * in places: horizontal rust smears follow the slat seams, the middle third is
 * sun-bleached, and the bottom metre is kicked and scraped. Drawn near-grey with
 * a strongly warm rust channel so the per-door teal / blue tint multiplies down
 * to a dark warm band rather than washing the corrosion away.
 */
export function slatCanvas(size = 512, seed = 23, slats = 16) {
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
      const dent = stretch(fbm2(u, v, 9, 4, 3, seed + 12), 2.0);
      const patch = stretch(fbm(u, v, 3, 4, seed + 44), 2.3);
      const wear = Math.max(0, stretch(fbm2(u, v, 14, 4, 3, seed + 88), 1.8) - 0.55) * 1.5;
      const l = 0.80 * shade + (n - 0.5) * 0.05 + (dent - 0.5) * 0.13 + (patch - 0.5) * 0.16;
      const p = (y * size + x) * 4;
      d[p] = clamp255((l * (1 - wear) + wear * 0.52) * 255);
      d[p + 1] = clamp255((l * (1 - wear) + wear * 0.31) * 255);
      d[p + 2] = clamp255((l * (1 - wear) + wear * 0.22) * 255);
      d[p + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);

  // Sun-bleached band across the middle third — the paint that faced the street
  // all day. Full width, so it never breaks the horizontal tile seam.
  const bg = g.createLinearGradient(0, size * 0.30, 0, size * 0.68);
  bg.addColorStop(0, 'rgba(236,232,220,0.0)');
  bg.addColorStop(0.5, 'rgba(236,232,220,0.26)');
  bg.addColorStop(1, 'rgba(236,232,220,0.0)');
  g.fillStyle = bg;
  g.fillRect(0, 0, size, size);

  // 16 horizontal rust smears, aligned to slat seams, randomised x-extent.
  // Each is drawn three times (x-size, x, x+size) so a smear that runs off one
  // edge continues onto the other and the vertical seam stays invisible.
  for (let i = 0; i < 16; i++) {
    const row = Math.floor(ihash(i, 3, seed) * slats);
    const y = row * sh + ihash(i, 9, seed) * sh * 0.5;
    const h = sh * (0.35 + ihash(i, 15, seed) * 1.5);
    const x = ihash(i, 21, seed) * size;
    const w = size * (0.10 + ihash(i, 27, seed) * 0.45);
    const a = 0.20 + ihash(i, 33, seed) * 0.30;
    const gr = g.createLinearGradient(x, 0, x + w, 0);
    gr.addColorStop(0, 'rgba(168,96,44,0)');
    gr.addColorStop(0.22, `rgba(168,96,44,${a.toFixed(3)})`);
    gr.addColorStop(0.62, `rgba(140,72,36,${(a * 0.85).toFixed(3)})`);
    gr.addColorStop(1, 'rgba(168,96,44,0)');
    for (const off of [-size, 0, size]) {
      g.save();
      g.translate(off, 0);
      g.fillStyle = gr;
      g.fillRect(x, y, w, h);
      g.restore();
    }
  }

  // Kicked, scraped, rusted-through band. `opening()` maps v = 0 to the door
  // sill, so this band — deliberately straddling the tile seam, half at the
  // canvas bottom and half at the top, which keeps it continuous under
  // RepeatWrapping — always lands at the base of whatever door it dresses.
  const bot = g.createLinearGradient(0, size, 0, size * 0.86);
  bot.addColorStop(0, 'rgba(120,62,30,0.50)');
  bot.addColorStop(0.45, 'rgba(140,74,36,0.24)');
  bot.addColorStop(1, 'rgba(140,74,36,0.0)');
  g.fillStyle = bot;
  g.fillRect(0, size * 0.86, size, size * 0.14);
  const top = g.createLinearGradient(0, 0, 0, size * 0.14);
  top.addColorStop(0, 'rgba(120,62,30,0.50)');
  top.addColorStop(0.45, 'rgba(140,74,36,0.24)');
  top.addColorStop(1, 'rgba(140,74,36,0.0)');
  g.fillStyle = top;
  g.fillRect(0, 0, size, size * 0.14);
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
