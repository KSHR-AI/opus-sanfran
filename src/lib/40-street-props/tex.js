/**
 * Canvas-drawn textures for 40-street-props. No imported art — every pixel here
 * is painted with the 2D context at install time.
 */
import * as THREE from 'three';

export function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

export function texture(c, { srgb = true, repeat = null, aniso = 8, mips = true } = {}) {
  const t = new THREE.CanvasTexture(c);
  if (srgb) t.colorSpace = THREE.SRGBColorSpace;
  if (repeat) {
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(repeat[0], repeat[1]);
  }
  t.anisotropy = aniso;
  t.generateMipmaps = mips;
  t.minFilter = mips ? THREE.LinearMipmapLinearFilter : THREE.LinearFilter;
  t.needsUpdate = true;
  return t;
}

const TAU = Math.PI * 2;

/* ---------------------------------------------------------------- atlas --- */

/**
 * Shelf-packed atlas so every painted sign / awning / poster in the scene lives
 * in one texture and can therefore be merged into one draw call.
 */
export class Atlas {
  constructor(size = 2048, pad = 10) {
    this.size = size;
    this.pad = pad;
    this.c = canvas(size, size);
    this.g = this.c.getContext('2d');
    this.g.clearRect(0, 0, size, size);
    this.x = pad; this.y = pad; this.rowH = 0;
  }

  /** @returns {{u0:number,v0:number,u1:number,v1:number}} uv rect (v already flipped) */
  alloc(w, h, draw) {
    if (this.x + w + this.pad > this.size) {
      this.x = this.pad;
      this.y += this.rowH + this.pad;
      this.rowH = 0;
    }
    const x = this.x, y = this.y;
    this.x += w + this.pad;
    this.rowH = Math.max(this.rowH, h);
    const g = this.g;
    g.save();
    g.beginPath(); g.rect(x, y, w, h); g.clip();
    g.translate(x, y);
    try { draw(g, w, h); } catch (err) { console.warn('[40-street-props] atlas draw failed', err); }
    g.restore();
    const S = this.size;
    return { u0: x / S, v0: 1 - (y + h) / S, u1: (x + w) / S, v1: 1 - y / S };
  }

  toTexture() { return texture(this.c, { srgb: true, aniso: 8 }); }
}

/* ---------------------------------------------------------------- paint --- */

function noiseWash(g, w, h, rng, amount = 0.08, cell = 3) {
  for (let y = 0; y < h; y += cell) {
    for (let x = 0; x < w; x += cell) {
      const a = (rng() - 0.5) * amount;
      g.fillStyle = a > 0 ? `rgba(255,255,255,${a})` : `rgba(0,0,0,${-a})`;
      g.fillRect(x, y, cell, cell);
    }
  }
}

function grungeStreaks(g, w, h, rng, n = 40, alpha = 0.10) {
  for (let i = 0; i < n; i++) {
    const x = rng() * w;
    const wdt = 1 + rng() * 5;
    const top = rng() * h * 0.5;
    const grad = g.createLinearGradient(0, top, 0, h);
    grad.addColorStop(0, 'rgba(30,26,22,0)');
    grad.addColorStop(1, `rgba(30,26,22,${alpha * (0.4 + rng())})`);
    g.fillStyle = grad;
    g.fillRect(x, top, wdt, h - top);
  }
}

/* ----------------------------------------------------------------- bark --- */

export function barkPlane(rng) {
  // London plane: cream base flaking to olive and grey. Unmistakably SF.
  const S = 512, c = canvas(S, S), g = c.getContext('2d');
  g.fillStyle = '#cfc7ae'; g.fillRect(0, 0, S, S);
  const patch = ['#8d9174', '#a49a80', '#6f7560', '#bdb69c', '#7d8268'];
  for (let i = 0; i < 220; i++) {
    const x = rng() * S, y = rng() * S;
    const rx = 12 + rng() * 46, ry = 14 + rng() * 60;
    g.fillStyle = patch[(rng() * patch.length) | 0];
    g.globalAlpha = 0.35 + rng() * 0.45;
    g.beginPath();
    g.ellipse(x, y, rx, ry, rng() * 0.6 - 0.3, 0, TAU);
    g.fill();
    if (x + rx > S) { g.beginPath(); g.ellipse(x - S, y, rx, ry, 0, 0, TAU); g.fill(); }
    if (x - rx < 0) { g.beginPath(); g.ellipse(x + S, y, rx, ry, 0, 0, TAU); g.fill(); }
  }
  g.globalAlpha = 1;
  // vertical grain
  for (let i = 0; i < 150; i++) {
    g.strokeStyle = `rgba(70,66,54,${0.05 + rng() * 0.12})`;
    g.lineWidth = 0.7 + rng() * 1.6;
    g.beginPath();
    const x = rng() * S;
    g.moveTo(x, 0);
    g.bezierCurveTo(x + (rng() - 0.5) * 20, S * 0.33, x + (rng() - 0.5) * 20, S * 0.66, x, S);
    g.stroke();
  }
  noiseWash(g, S, S, rng, 0.10, 2);
  return texture(c, { repeat: [1, 1] });
}

export function barkFicus(rng) {
  const S = 512, c = canvas(S, S), g = c.getContext('2d');
  g.fillStyle = '#8f8b81'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 130; i++) {
    g.fillStyle = `rgba(${90 + rng() * 60 | 0},${88 + rng() * 55 | 0},${80 + rng() * 50 | 0},${0.25 + rng() * 0.3})`;
    g.beginPath();
    g.ellipse(rng() * S, rng() * S, 20 + rng() * 60, 30 + rng() * 90, rng(), 0, TAU);
    g.fill();
  }
  for (let i = 0; i < 90; i++) {
    g.strokeStyle = `rgba(58,54,48,${0.08 + rng() * 0.18})`;
    g.lineWidth = 1 + rng() * 3;
    const x = rng() * S;
    g.beginPath();
    g.moveTo(x, 0);
    g.bezierCurveTo(x + (rng() - 0.5) * 40, S * 0.4, x + (rng() - 0.5) * 40, S * 0.7, x + (rng() - 0.5) * 24, S);
    g.stroke();
  }
  noiseWash(g, S, S, rng, 0.09, 2);
  return texture(c, { repeat: [1, 1] });
}

export function barkCypress(rng) {
  const S = 512, c = canvas(S, S), g = c.getContext('2d');
  g.fillStyle = '#5d4234'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 70; i++) {
    const x = (i / 70) * S + (rng() - 0.5) * 8;
    const w = 3 + rng() * 12;
    g.fillStyle = `rgba(${40 + rng() * 30 | 0},${26 + rng() * 20 | 0},${20 + rng() * 16 | 0},${0.5 + rng() * 0.4})`;
    g.beginPath();
    g.moveTo(x, 0);
    g.bezierCurveTo(x + (rng() - 0.5) * 26, S * 0.35, x + (rng() - 0.5) * 26, S * 0.7, x + (rng() - 0.5) * 16, S);
    g.lineTo(x + w, S);
    g.bezierCurveTo(x + w + (rng() - 0.5) * 26, S * 0.7, x + w + (rng() - 0.5) * 26, S * 0.35, x + w, 0);
    g.closePath();
    g.fill();
  }
  for (let i = 0; i < 60; i++) {
    g.strokeStyle = `rgba(${140 + rng() * 50 | 0},${100 + rng() * 40 | 0},${80 + rng() * 30 | 0},${0.08 + rng() * 0.16})`;
    g.lineWidth = 1 + rng() * 2.5;
    const x = rng() * S;
    g.beginPath(); g.moveTo(x, 0); g.lineTo(x + (rng() - 0.5) * 30, S); g.stroke();
  }
  noiseWash(g, S, S, rng, 0.12, 2);
  return texture(c, { repeat: [1, 1] });
}

/* -------------------------------------------------------------- foliage --- */

function leafMaple(g, s, col) {
  g.fillStyle = col;
  g.beginPath();
  const lobes = 5;
  for (let i = 0; i <= 40; i++) {
    const a = -Math.PI / 2 + (i / 40) * TAU;
    const lob = 0.62 + 0.38 * Math.abs(Math.cos(lobes * (a + Math.PI / 2) / 2));
    const r = s * lob * (0.72 + 0.28 * Math.cos(a * 0.5));
    const x = Math.cos(a) * r, y = Math.sin(a) * r * 0.98;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.closePath();
  g.fill();
}

function leafOval(g, s, col) {
  g.fillStyle = col;
  g.beginPath();
  g.ellipse(0, 0, s * 0.42, s, 0, 0, TAU);
  g.fill();
}

function needleSpray(g, s, col) {
  g.strokeStyle = col;
  g.lineCap = 'round';
  for (let i = 0; i < 13; i++) {
    const t = i / 12;
    const y = (t - 0.5) * s * 2;
    const len = s * (0.85 - Math.abs(t - 0.45) * 1.1);
    if (len <= 0) continue;
    g.lineWidth = s * 0.15;
    g.beginPath(); g.moveTo(0, y); g.lineTo(-len, y - len * 0.45); g.stroke();
    g.beginPath(); g.moveTo(0, y); g.lineTo(len, y - len * 0.45); g.stroke();
  }
  g.lineWidth = s * 0.18;
  g.beginPath(); g.moveTo(0, -s); g.lineTo(0, s); g.stroke();
}

/**
 * Foliage card: a soft-edged cluster of leaves on transparent black. Used with
 * alphaTest so shadows stay crisp and there is no sorting to get wrong.
 */
function foliageCard(rng, { count, size, draw, hue, sat, light, spread = 0.42 }) {
  const S = 512, c = canvas(S, S), g = c.getContext('2d');
  g.clearRect(0, 0, S, S);
  const cx = S / 2, cy = S / 2;
  for (let i = 0; i < count; i++) {
    // Cluster density falls off toward the card edge -> irregular silhouette.
    let dx, dy, d;
    do {
      dx = (rng() * 2 - 1); dy = (rng() * 2 - 1);
      d = Math.sqrt(dx * dx + dy * dy);
    } while (d > 1);
    const bias = Math.pow(rng(), 0.55);
    const x = cx + dx * S * spread * bias * 1.9;
    const y = cy + dy * S * spread * bias * 1.9;
    const depth = 0.72 + 0.28 * (1 - bias);       // interior leaves a little darker
    const h = hue[0] + rng() * (hue[1] - hue[0]);
    const sv = sat[0] + rng() * (sat[1] - sat[0]);
    const lv = (light[0] + rng() * (light[1] - light[0])) * depth;
    g.save();
    g.translate(x, y);
    g.rotate(rng() * TAU);
    draw(g, size * (0.65 + rng() * 0.7), `hsl(${h | 0} ${sv | 0}% ${Math.max(6, lv) | 0}%)`);
    g.restore();
  }
  // knock a hole in the very corners so cards never read as squares
  const gr = g.createRadialGradient(cx, cy, S * 0.30, cx, cy, S * 0.52);
  gr.addColorStop(0, 'rgba(0,0,0,0)');
  gr.addColorStop(1, 'rgba(0,0,0,1)');
  g.globalCompositeOperation = 'destination-out';
  g.fillStyle = gr;
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'source-over';
  return texture(c, { aniso: 4 });
}

export const foliage = {
  plane: (rng) => foliageCard(rng, {
    count: 66, size: 46, draw: leafMaple,
    hue: [68, 94], sat: [28, 46], light: [33, 52],
  }),
  ficus: (rng) => foliageCard(rng, {
    count: 175, size: 23, draw: leafOval,
    hue: [96, 134], sat: [28, 48], light: [24, 42], spread: 0.41,
  }),
  cypress: (rng) => foliageCard(rng, {
    count: 105, size: 27, draw: needleSpray,
    hue: [122, 158], sat: [22, 42], light: [22, 40], spread: 0.45,
  }),
};

/* ---------------------------------------------------------------- misc ---- */

/** Radial falloff, used for lamp glow sprites and the pools they throw. */
export function radialGlow(inner = 0.0, softness = 1.0) {
  const S = 256, c = canvas(S, S), g = c.getContext('2d');
  const gr = g.createRadialGradient(S / 2, S / 2, S / 2 * inner, S / 2, S / 2, S / 2);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(Math.min(0.9, 0.22 * softness), 'rgba(255,255,255,0.55)');
  gr.addColorStop(Math.min(0.96, 0.55 * softness), 'rgba(255,255,255,0.14)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, S, S);
  return texture(c, { srgb: false, aniso: 2 });
}

/** Soft dark ellipse used as a baked contact shadow under ground props. */
export function contactShadow(strength = 0.55) {
  const S = 128, c = canvas(S, S), g = c.getContext('2d');
  const gr = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
  gr.addColorStop(0, `rgba(0,0,0,${strength})`);
  gr.addColorStop(0.42, `rgba(0,0,0,${strength * 0.55})`);
  gr.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, S, S);
  return texture(c, { srgb: false, aniso: 2 });
}

/** Painted-metal micro grunge, tiled hard so poles are never flat plastic. */
export function metalGrunge(rng) {
  const S = 256, c = canvas(S, S), g = c.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, S, S);
  for (let i = 0; i < 500; i++) {
    const a = 0.03 + rng() * 0.09;
    g.fillStyle = rng() < 0.55 ? `rgba(120,105,90,${a})` : `rgba(255,255,255,${a})`;
    g.beginPath();
    g.ellipse(rng() * S, rng() * S, 1 + rng() * 9, 1 + rng() * 5, rng() * TAU, 0, TAU);
    g.fill();
  }
  grungeStreaks(g, S, S, rng, 26, 0.09);
  noiseWash(g, S, S, rng, 0.10, 1);
  return texture(c, { repeat: [1, 1], aniso: 4 });
}

/** Litter sheet: four alpha-cut scraps (paper, flyer, leaf, cup) in one 2x2. */
export function litterSheet(rng) {
  const S = 256, c = canvas(S, S), g = c.getContext('2d');
  g.clearRect(0, 0, S, S);
  const cell = S / 2;
  // 0,0 crumpled newsprint
  g.save(); g.translate(4, 4);
  g.fillStyle = '#cfcabd';
  g.beginPath();
  g.moveTo(10, 40); g.lineTo(52, 12); g.lineTo(104, 30); g.lineTo(112, 88);
  g.lineTo(64, 116); g.lineTo(16, 96); g.closePath(); g.fill();
  g.fillStyle = 'rgba(60,58,54,0.45)';
  for (let i = 0; i < 9; i++) g.fillRect(24 + rng() * 8, 34 + i * 8, 50 + rng() * 24, 2);
  g.strokeStyle = 'rgba(0,0,0,0.18)'; g.lineWidth = 2;
  g.beginPath(); g.moveTo(52, 12); g.lineTo(60, 70); g.lineTo(16, 96); g.stroke();
  g.restore();
  // 1,0 coloured flyer
  g.save(); g.translate(cell + 10, 8);
  g.fillStyle = '#c8b45a';
  g.beginPath(); g.moveTo(0, 20); g.lineTo(70, 0); g.lineTo(96, 74); g.lineTo(24, 100); g.closePath(); g.fill();
  g.fillStyle = 'rgba(40,30,20,0.5)';
  for (let i = 0; i < 6; i++) g.fillRect(12, 26 + i * 11, 60 - rng() * 22, 4);
  g.restore();
  // 0,1 dry leaf
  g.save(); g.translate(56, cell + 62); g.rotate(0.6);
  g.fillStyle = '#7a6234';
  g.beginPath();
  g.moveTo(-42, 0);
  g.bezierCurveTo(-20, -30, 24, -26, 44, 0);
  g.bezierCurveTo(24, 26, -20, 30, -42, 0);
  g.closePath(); g.fill();
  g.strokeStyle = 'rgba(50,38,20,0.6)'; g.lineWidth = 2;
  g.beginPath(); g.moveTo(-42, 0); g.lineTo(44, 0); g.stroke();
  g.restore();
  // 1,1 cup / can
  g.save(); g.translate(cell + 48, cell + 56);
  g.fillStyle = '#d8d4cc';
  g.beginPath(); g.moveTo(-22, -34); g.lineTo(22, -34); g.lineTo(16, 34); g.lineTo(-16, 34); g.closePath(); g.fill();
  g.fillStyle = '#a5352c'; g.fillRect(-21, -22, 42, 14);
  g.fillStyle = 'rgba(0,0,0,0.25)'; g.fillRect(-22, -36, 44, 5);
  g.restore();
  return texture(c, { aniso: 2 });
}
