/**
 * Painted signage for 40-street-props.
 *
 * Every storefront sign, awning, street-name blade and vending-box face in the
 * scene is drawn into one shared atlas here, so all of them merge into a single
 * draw call. Names are San Francisco, not Los Santos.
 */

const TAU = Math.PI * 2;

const SANS = 'Helvetica, Arial, "Liberation Sans", sans-serif';
const SLAB = 'Georgia, "Times New Roman", serif';
const COND = '"Arial Narrow", Helvetica, Arial, sans-serif';

/** Shrink-to-fit centred text. */
function fit(g, text, w, h, { font = SANS, weight = 'bold', color = '#fff', max = 200, y = null, letter = 0 } = {}) {
  let size = max;
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  for (; size > 6; size -= 2) {
    g.font = `${weight} ${size}px ${font}`;
    const m = g.measureText(text);
    if (m.width + letter * text.length <= w && size <= h) break;
  }
  g.fillStyle = color;
  if (letter > 0) {
    g.font = `${weight} ${size}px ${font}`;
    const total = g.measureText(text).width + letter * (text.length - 1);
    let x = w / 2 - total / 2;
    g.textAlign = 'left';
    for (const ch of text) {
      g.fillText(ch, x, y === null ? h / 2 : y);
      x += g.measureText(ch).width + letter;
    }
    g.textAlign = 'center';
  } else {
    g.fillText(text, w / 2, y === null ? h / 2 : y);
  }
  return size;
}

function weather(g, w, h, rng, amount = 0.18) {
  for (let i = 0; i < 60; i++) {
    g.fillStyle = `rgba(${30 + rng() * 40 | 0},${28 + rng() * 34 | 0},${24 + rng() * 30 | 0},${rng() * amount})`;
    g.beginPath();
    g.ellipse(rng() * w, rng() * h, 2 + rng() * 26, 2 + rng() * 14, rng() * TAU, 0, TAU);
    g.fill();
  }
  const grad = g.createLinearGradient(0, 0, 0, h);
  grad.addColorStop(0, 'rgba(255,255,255,0.10)');
  grad.addColorStop(0.55, 'rgba(0,0,0,0)');
  grad.addColorStop(1, `rgba(20,16,12,${amount * 1.1})`);
  g.fillStyle = grad;
  g.fillRect(0, 0, w, h);
}

/* ------------------------------------------------------------ face kinds -- */

function faceBlade(g, w, h, rng, { text, bg, fg, accent, sub }) {
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  g.strokeStyle = accent; g.lineWidth = Math.max(4, h * 0.045);
  g.strokeRect(g.lineWidth, g.lineWidth, w - g.lineWidth * 2, h - g.lineWidth * 2);
  if (sub) {
    fit(g, text, w * 0.86, h * 0.44, { color: fg, max: h * 0.44, y: h * 0.38, letter: h * 0.012 });
    fit(g, sub, w * 0.70, h * 0.20, { color: accent, max: h * 0.20, y: h * 0.72, font: COND, weight: '600', letter: h * 0.03 });
  } else {
    fit(g, text, w * 0.88, h * 0.52, { color: fg, max: h * 0.55, letter: h * 0.02 });
  }
  weather(g, w, h, rng, 0.16);
}

function faceWall(g, w, h, rng, { text, bg, fg, font = SANS }) {
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgba(0,0,0,0.16)'; g.fillRect(0, h * 0.86, w, h * 0.14);
  fit(g, text, w * 0.92, h * 0.62, { color: fg, max: h * 0.66, font, letter: h * 0.03 });
  weather(g, w, h, rng, 0.2);
}

function faceVertical(g, w, h, rng, { text, bg, fg, bulb }) {
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  g.strokeStyle = 'rgba(0,0,0,0.4)'; g.lineWidth = 6; g.strokeRect(3, 3, w - 6, h - 6);
  const n = text.length;
  const cell = h / n;
  const size = Math.min(cell * 0.78, w * 0.72);
  g.font = `bold ${size | 0}px ${SANS}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillStyle = fg;
  for (let i = 0; i < n; i++) g.fillText(text[i], w / 2, cell * (i + 0.5));
  if (bulb) {
    const r = Math.max(3, w * 0.035);
    g.fillStyle = '#ffe9b0';
    for (let y = r * 2.6; y < h; y += r * 4.2) {
      g.beginPath(); g.arc(r * 2.0, y, r, 0, TAU); g.fill();
      g.beginPath(); g.arc(w - r * 2.0, y, r, 0, TAU); g.fill();
    }
  }
  weather(g, w, h, rng, 0.14);
}

/**
 * Awning fabric. Stripes run as horizontal bands in the cell because the canopy
 * is a box whose top-face V axis points along the street — so bands here become
 * stripes running down the slope, which is how a real striped awning is sewn.
 */
function faceAwning(g, w, h, rng, { a, b, stripes = 9 }) {
  g.fillStyle = a; g.fillRect(0, 0, w, h);
  const sh = h / stripes;
  g.fillStyle = b;
  for (let i = 0; i < stripes; i += 2) g.fillRect(0, i * sh, w, sh);
  for (let i = 0; i < 320; i++) {
    g.fillStyle = `rgba(255,255,255,${rng() * 0.05})`;
    g.fillRect(rng() * w, rng() * h, 1, 2 + rng() * 8);
  }
  // sag shading runs across the slope (the cell's U axis)
  const grad = g.createLinearGradient(0, 0, w, 0);
  grad.addColorStop(0, 'rgba(255,255,255,0.12)');
  grad.addColorStop(1, 'rgba(0,0,0,0.26)');
  g.fillStyle = grad; g.fillRect(0, 0, w, h);
  weather(g, w, h, rng, 0.10);
}

function faceStreetBlade(g, w, h, rng, { text }) {
  g.fillStyle = '#1c5c3a'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#f0f0ea'; g.lineWidth = 4;
  g.strokeRect(6, 6, w - 12, h - 12);
  fit(g, text, w * 0.86, h * 0.5, { color: '#f4f4ee', max: h * 0.5, letter: h * 0.02 });
  weather(g, w, h, rng, 0.12);
}

function faceNewsbox(g, w, h, rng, { bg, fg, text }) {
  g.fillStyle = bg; g.fillRect(0, 0, w, h);
  // glass window with a folded paper behind it
  g.fillStyle = 'rgba(20,22,26,0.55)';
  g.fillRect(w * 0.10, h * 0.14, w * 0.80, h * 0.44);
  g.fillStyle = '#cdc9bd';
  g.fillRect(w * 0.14, h * 0.18, w * 0.72, h * 0.36);
  g.fillStyle = 'rgba(40,40,44,0.75)';
  g.font = `bold ${h * 0.09 | 0}px ${SLAB}`;
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, w / 2, h * 0.24);
  for (let i = 0; i < 6; i++) g.fillRect(w * 0.17, h * (0.30 + i * 0.035), w * 0.66 * (0.6 + rng() * 0.4), h * 0.014);
  fit(g, text, w * 0.8, h * 0.14, { color: fg, max: h * 0.15, y: h * 0.70 });
  g.fillStyle = 'rgba(0,0,0,0.5)'; g.fillRect(w * 0.34, h * 0.80, w * 0.32, h * 0.10);
  weather(g, w, h, rng, 0.22);
}

function faceAdPanel(g, w, h, rng) {
  const grad = g.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, '#1d2f52');
  grad.addColorStop(0.6, '#3d5f8f');
  grad.addColorStop(1, '#c9743a');
  g.fillStyle = grad; g.fillRect(0, 0, w, h);
  g.fillStyle = 'rgba(0,0,0,0.35)';
  g.beginPath(); g.moveTo(0, h * 0.72); g.lineTo(w * 0.32, h * 0.46); g.lineTo(w * 0.55, h * 0.66);
  g.lineTo(w * 0.78, h * 0.38); g.lineTo(w, h * 0.60); g.lineTo(w, h); g.lineTo(0, h); g.closePath(); g.fill();
  g.fillStyle = 'rgba(255,255,255,0.92)';
  fit(g, 'RIDE MUNI', w * 0.8, h * 0.12, { color: '#ffffff', max: h * 0.13, y: h * 0.16 });
  fit(g, 'ALL CITY · ALL DAY', w * 0.7, h * 0.06, { color: 'rgba(255,255,255,0.8)', max: h * 0.07, y: h * 0.26, font: COND, weight: '600' });
  weather(g, w, h, rng, 0.10);
}

function faceParkingSign(g, w, h, rng, { head, body, accent = '#b8322c' }) {
  g.fillStyle = '#f2f2ee'; g.fillRect(0, 0, w, h);
  g.strokeStyle = '#2a2a2e'; g.lineWidth = 5; g.strokeRect(4, 4, w - 8, h - 8);
  g.fillStyle = accent; g.fillRect(4, 4, w - 8, h * 0.26);
  fit(g, head, w * 0.86, h * 0.18, { color: '#fff', max: h * 0.2, y: h * 0.16 });
  fit(g, body[0], w * 0.86, h * 0.16, { color: '#232326', max: h * 0.18, y: h * 0.46 });
  if (body[1]) fit(g, body[1], w * 0.86, h * 0.14, { color: '#232326', max: h * 0.15, y: h * 0.68, font: COND, weight: '600' });
  if (body[2]) fit(g, body[2], w * 0.86, h * 0.12, { color: '#4a4a50', max: h * 0.13, y: h * 0.85, font: COND, weight: '600' });
  weather(g, w, h, rng, 0.14);
}

/* ---------------------------------------------------------------- build --- */

export function buildSignAtlas(atlas, rng) {
  const out = { blades: [], walls: [], verticals: [], awnings: [], streetNames: [], newsboxes: [], parking: [], ad: null };

  const bladeSpecs = [
    { text: 'LIQUORS', sub: 'BEER  WINE  ICE', bg: '#8d2f28', fg: '#f7ecd6', accent: '#e8c069' },
    { text: 'TAQUERIA', sub: 'EL FARO', bg: '#1d6b46', fg: '#fbf3dd', accent: '#e0a93a' },
    { text: 'LAUNDROMAT', sub: 'OPEN 6AM - 10PM', bg: '#25508c', fg: '#f2f6fb', accent: '#d8e2ee' },
    { text: 'CAFE ROMA', sub: 'ESPRESSO', bg: '#3a2a22', fg: '#efd9a8', accent: '#b07b3c' },
    { text: 'PHARMACY', sub: 'RX', bg: '#0f5f6b', fg: '#f0fbfc', accent: '#eae08a' },
    { text: 'DIM SUM', sub: 'HOUSE', bg: '#a5202a', fg: '#ffe9a8', accent: '#f3c64c' },
    { text: 'BARBER', sub: 'SINCE 1948', bg: '#1a1c22', fg: '#e8e4d8', accent: '#c1443c' },
    { text: 'HARDWARE', sub: 'KEYS CUT', bg: '#5a4a2c', fg: '#f4ead0', accent: '#c9a84e' },
    { text: 'BOOKS', sub: 'USED  RARE', bg: '#2c3f2b', fg: '#f0ecd8', accent: '#c8b477' },
    { text: 'NOODLE BAR', sub: 'PHO  RAMEN', bg: '#b0562a', fg: '#fff2d8', accent: '#f6d98c' },
  ];
  for (const s of bladeSpecs) out.blades.push(atlas.alloc(512, 256, (g, w, h) => faceBlade(g, w, h, rng, s)));

  const wallSpecs = [
    { text: 'GOLDEN GATE MARKET', bg: '#f0e6cf', fg: '#8a2b24', font: SLAB },
    { text: 'MISSION FURNITURE CO', bg: '#20303f', fg: '#e8dfc8', font: SANS },
    { text: 'SUTTER DELI  GROCERY', bg: '#d8cdb2', fg: '#2a4a2c', font: SANS },
    { text: 'FILLMORE AUTO PARTS', bg: '#8c1f1c', fg: '#f2e6cb', font: SANS },
    { text: 'PACIFIC DRY CLEANERS', bg: '#e4e2d6', fg: '#20406e', font: SLAB },
    { text: 'NOB HILL HOTEL', bg: '#2b2216', fg: '#e6c374', font: SLAB },
  ];
  for (const s of wallSpecs) out.walls.push(atlas.alloc(768, 192, (g, w, h) => faceWall(g, w, h, rng, s)));

  const vertSpecs = [
    { text: 'HOTEL', bg: '#8e2420', fg: '#ffeec2', bulb: true },
    { text: 'CAFE', bg: '#1d3f6e', fg: '#ffe9b8', bulb: true },
    { text: 'LAUNDRY', bg: '#26333a', fg: '#e9f2f4', bulb: false },
    { text: 'MARKET', bg: '#1e5236', fg: '#f6e8c0', bulb: true },
  ];
  for (const s of vertSpecs) out.verticals.push(atlas.alloc(160, 640, (g, w, h) => faceVertical(g, w, h, rng, s)));

  const awningSpecs = [
    { a: '#1f3f2c', b: '#e7dcc2', hex: 0x1f3f2c },
    { a: '#6d1f24', b: '#efe3c8', hex: 0x6d1f24 },
    { a: '#1d3556', b: '#dfe7ef', hex: 0x1d3556 },
    { a: '#4a3a22', b: '#d9c8a0', hex: 0x4a3a22 },
    { a: '#2e5f5c', b: '#ece2cc', hex: 0x2e5f5c },
    { a: '#5c2f56', b: '#e8dcd2', hex: 0x5c2f56 },
  ];
  for (const s of awningSpecs) {
    out.awnings.push({ rect: atlas.alloc(160, 512, (g, w, h) => faceAwning(g, w, h, rng, s)), a: s.hex });
  }

  for (const name of ['GEARY BLVD', 'MASON ST', 'VALENCIA ST', 'FILLMORE ST', 'POWELL ST', 'HAYES ST']) {
    out.streetNames.push(atlas.alloc(512, 112, (g, w, h) => faceStreetBlade(g, w, h, rng, { text: name })));
  }

  const boxSpecs = [
    { bg: '#1d4f8c', fg: '#ffffff', text: 'CHRONICLE' },
    { bg: '#a8241f', fg: '#ffffff', text: 'EXAMINER' },
    { bg: '#c9a221', fg: '#2a2a22', text: 'BAY GUARDIAN' },
    { bg: '#2f6b3c', fg: '#ffffff', text: 'FREE PRESS' },
  ];
  for (const s of boxSpecs) out.newsboxes.push(atlas.alloc(256, 384, (g, w, h) => faceNewsbox(g, w, h, rng, s)));

  const parkSpecs = [
    { head: 'NO PARKING', body: ['STREET', 'CLEANING', 'TUE 8-10 AM'] },
    { head: 'TOW AWAY', body: ['NO STOPPING', '4 PM - 6 PM', 'MON - FRI'] },
    { head: '2 HOUR', body: ['PARKING', '9 AM - 6 PM', 'EXCEPT SUNDAY'], accent: '#2f5f9c' },
  ];
  for (const s of parkSpecs) out.parking.push(atlas.alloc(256, 384, (g, w, h) => faceParkingSign(g, w, h, rng, s)));

  out.ad = atlas.alloc(384, 768, (g, w, h) => faceAdPanel(g, w, h, rng));

  // plain-ish surfaces borrowed from the same atlas so odd bits can still merge
  out.blank = atlas.alloc(128, 128, (g, w, h) => {
    g.fillStyle = '#ffffff'; g.fillRect(0, 0, w, h);
    weather(g, w, h, rng, 0.12);
  });

  return out;
}
