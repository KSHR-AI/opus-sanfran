/**
 * 60-actors / textures.js — every actor texture is drawn to a <canvas> here.
 * No downloaded art. Colour maps are authored near-neutral so a single sheet can
 * be re-tinted per pedestrian through `material.color`.
 *
 * UV convention shared with body.js:
 *   u = angle around the loft. u 0.00 = character RIGHT (+X),
 *       0.25 = BACK (+Z), 0.50 = LEFT (-X), 0.75 = FRONT (-Z).
 *   v = along the loft, mapped into a per-part sub-rect.
 */

function canvas(size, h) {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = h || size;
  return c;
}

function tex(THREE, c, { srgb = true, repeat = null } = {}) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.anisotropy = 8;
  if (repeat) t.repeat.set(repeat[0], repeat[1]);
  t.needsUpdate = true;
  return t;
}

/** value noise, deterministic from the module rng */
function noiseField(rng, w, h) {
  const a = new Float32Array(w * h);
  for (let i = 0; i < a.length; i++) a[i] = rng();
  return { a, w, h, at(x, y) { return this.a[(((y % h) + h) % h) * w + (((x % w) + w) % w)]; } };
}

function fbm(field, x, y, octaves = 4) {
  let v = 0, amp = 0.5, f = 1;
  for (let o = 0; o < octaves; o++) {
    const xi = Math.floor(x * f), yi = Math.floor(y * f);
    const fx = x * f - xi, fy = y * f - yi;
    const s = (t) => t * t * (3 - 2 * t);
    const a = field.at(xi, yi), b = field.at(xi + 1, yi);
    const c = field.at(xi, yi + 1), d = field.at(xi + 1, yi + 1);
    const u = s(fx), vv = s(fy);
    v += amp * (a * (1 - u) * (1 - vv) + b * u * (1 - vv) + c * (1 - u) * vv + d * u * vv);
    amp *= 0.5; f *= 2;
  }
  return v;
}

function grain(g, w, h, amount, rng) {
  const img = g.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const n = (rng() - 0.5) * amount;
    d[i] = Math.max(0, Math.min(255, d[i] + n));
    d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + n));
    d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + n));
  }
  g.putImageData(img, 0, 0);
}

/** soft dark/light blotches — grime, wear, fold shading */
function blotches(g, w, h, rng, count, alpha, colour) {
  for (let i = 0; i < count; i++) {
    const x = rng() * w, y = rng() * h;
    const r = (0.03 + rng() * 0.13) * w;
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(${colour},${alpha * (0.5 + rng() * 0.5)})`);
    grad.addColorStop(1, `rgba(${colour},0)`);
    g.fillStyle = grad;
    g.beginPath();
    g.arc(x, y, r, 0, Math.PI * 2);
    g.fill();
  }
}

/* ------------------------------------------------------------------ cloth -- */

/**
 * Outerwear sheet. Torso occupies v 0.00-0.56, sleeves v 0.60-1.00.
 * Drawn light-neutral so `material.color` can tint it to any garment colour.
 */
export function clothTexture(THREE, rng, opts = {}) {
  const S = 512;
  const c = canvas(S);
  const g = c.getContext('2d');
  const base = opts.base || '#b9bcc0';
  g.fillStyle = base;
  g.fillRect(0, 0, S, S);

  const field = noiseField(rng, 64, 64);
  // Weave + long vertical fold shading.
  const img = g.getImageData(0, 0, S, S);
  const d = img.data;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      // Weave is sub-millimetre at this UV density: keep it faint or it reads as
      // plaid. The visible variation should be long soft folds, not a pattern.
      const folds = Math.sin(x * 0.055 + fbm(field, x / 70, y / 150, 3) * 5) * 5.5;
      const soft = (fbm(field, x / 48, y / 55, 4) - 0.5) * 22;
      const macro = (fbm(field, x / 150, y / 170, 2) - 0.5) * 20;
      const k = folds + soft + macro;
      d[i] += k; d[i + 1] += k; d[i + 2] += k;
    }
  }
  g.putImageData(img, 0, 0);

  g.globalCompositeOperation = 'source-over';
  blotches(g, S, S, rng, 14, 0.06, '30,28,26');
  blotches(g, S, S, rng, 8, 0.045, '255,252,244');

  const line = (x0, y0, x1, y1, wpx, a, light) => {
    g.strokeStyle = light ? `rgba(255,255,255,${a})` : `rgba(20,18,17,${a})`;
    g.lineWidth = wpx;
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  };

  const TORSO_TOP = 0.56 * S;
  // Side seams at u = 0 / 0.5, centre-back seam at u = 0.25, zip at u = 0.75.
  for (const u of [0.0, 0.5, 1.0]) line(u * S, 0, u * S, TORSO_TOP, 2.5, 0.30);
  line(0.25 * S, 0, 0.25 * S, TORSO_TOP, 1.6, 0.16);
  // Yoke across the back.
  line(0.02 * S, 0.40 * S, 0.49 * S, 0.40 * S, 2.2, 0.22);
  line(0.02 * S, 0.402 * S, 0.49 * S, 0.402 * S, 1.0, 0.12, true);
  // Hem band.
  line(0, 0.018 * S, S, 0.018 * S, 3.0, 0.26);
  line(0, 0.030 * S, S, 0.030 * S, 1.2, 0.10, true);
  // Front placket / zip.
  line(0.75 * S, 0, 0.75 * S, TORSO_TOP, 4.0, 0.34);
  line(0.742 * S, 0, 0.742 * S, TORSO_TOP, 1.4, 0.14, true);
  // Chest pocket flap (front-left of frame, seldom seen but cheap).
  g.fillStyle = 'rgba(20,18,17,0.16)';
  g.fillRect(0.80 * S, 0.36 * S, 0.07 * S, 0.05 * S);

  // Sleeve block: shoulder seam at v top, elbow crease, cuff band.
  const S0 = 0.60 * S, S1 = S;
  line(0, S0 + 2, S, S0 + 2, 3.0, 0.30);
  line(0, S1 - 0.055 * S, S, S1 - 0.055 * S, 3.0, 0.26);          // cuff
  for (let i = 0; i < 5; i++) {
    const y = S0 + (0.30 + i * 0.035) * (S1 - S0);
    line(0.03 * S, y, 0.47 * S, y + (rng() - 0.5) * 6, 1.6, 0.09);
  }
  grain(g, S, S, 8, rng);
  return tex(THREE, c);
}

/* ------------------------------------------------------------------ denim -- */

export function denimTexture(THREE, rng) {
  const S = 512;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = '#5c6577';
  g.fillRect(0, 0, S, S);

  const field = noiseField(rng, 64, 64);
  const img = g.getImageData(0, 0, S, S);
  const d = img.data;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const i = (y * S + x) * 4;
      const twill = (((x + y) % 2) === 0) ? 3 : -3;      // diagonal denim weave, faint
      const soft = (fbm(field, x / 40, y / 46, 4) - 0.5) * 26;
      const macro = (fbm(field, x / 140, y / 160, 2) - 0.5) * 22;
      const k = twill + soft + macro;
      d[i] += k * 0.9; d[i + 1] += k; d[i + 2] += k * 1.15;
    }
  }
  g.putImageData(img, 0, 0);

  // Seat block occupies v 0.00-0.22, legs v 0.24-1.00 (v=0.24 waist, 1 = hem).
  const LEG0 = 0.24 * S;
  const wear = (x, y, r, a) => {
    const grad = g.createRadialGradient(x, y, 0, x, y, r);
    grad.addColorStop(0, `rgba(196,203,216,${a})`);
    grad.addColorStop(1, 'rgba(196,203,216,0)');
    g.fillStyle = grad;
    g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
  };
  // Whiskering on the front of the thigh (u ~ 0.75) and knee abrasion.
  for (let i = 0; i < 14; i++) wear(0.75 * S + (rng() - 0.5) * 0.20 * S, LEG0 + (0.10 + rng() * 0.14) * S, 26, 0.12);
  wear(0.75 * S, LEG0 + 0.36 * (S - LEG0), 58, 0.16);
  wear(0.25 * S, LEG0 + 0.10 * (S - LEG0), 60, 0.08);
  blotches(g, S, S, rng, 16, 0.10, '18,20,26');

  const line = (x0, y0, x1, y1, wpx, style) => {
    g.strokeStyle = style; g.lineWidth = wpx;
    g.beginPath(); g.moveTo(x0, y0); g.lineTo(x1, y1); g.stroke();
  };
  // Outseam / inseam + orange topstitch.
  for (const u of [0.0, 0.5, 1.0]) {
    line(u * S, LEG0, u * S, S, 3.0, 'rgba(14,17,24,0.42)');
    line(u * S + 3, LEG0, u * S + 3, S, 1.4, 'rgba(206,150,80,0.30)');
  }
  // Hem stitch.
  line(0, S - 6, S, S - 6, 3.2, 'rgba(14,17,24,0.45)');
  line(0, S - 12, S, S - 12, 1.5, 'rgba(206,150,80,0.32)');
  // Back pockets, seat block waistband.
  g.strokeStyle = 'rgba(206,150,80,0.30)'; g.lineWidth = 1.6;
  g.strokeRect(0.16 * S, 0.055 * S, 0.075 * S, 0.075 * S);
  g.strokeRect(0.275 * S, 0.055 * S, 0.075 * S, 0.075 * S);
  line(0, 0.014 * S, S, 0.014 * S, 3.0, 'rgba(14,17,24,0.40)');

  grain(g, S, S, 14, rng);
  return tex(THREE, c);
}

/* ------------------------------------------------------------------- skin -- */

export function skinTexture(THREE, rng, tone = '#b98368') {
  const S = 256;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = tone;
  g.fillRect(0, 0, S, S);
  blotches(g, S, S, rng, 26, 0.07, '92,52,38');
  blotches(g, S, S, rng, 14, 0.05, '255,220,190');
  // knuckle creases in the hand block (v 0.35-1.0)
  g.strokeStyle = 'rgba(80,44,32,0.20)'; g.lineWidth = 1.4;
  for (let i = 0; i < 4; i++) {
    const y = (0.62 + i * 0.055) * S;
    g.beginPath(); g.moveTo(0.02 * S, y); g.lineTo(0.98 * S, y + (rng() - 0.5) * 4); g.stroke();
  }
  grain(g, S, S, 9, rng);
  return tex(THREE, c);
}

/** Head sheet: same skin base, plus a face painted where u ~ 0.75 (front). */
export function headTexture(THREE, rng, tone = '#b98368', hair = '#241c17') {
  const S = 512;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = tone;
  g.fillRect(0, 0, S, S);
  blotches(g, S, S, rng, 30, 0.06, '96,54,40');
  blotches(g, S, S, rng, 12, 0.05, '255,224,196');

  const FX = 0.75 * S;      // front centre
  // v: 0 at the neck ring (bottom), 1 at the crown.
  const yv = (v) => (1 - v) * S;

  // brow / eye sockets
  g.fillStyle = 'rgba(86,50,38,0.30)';
  g.beginPath(); g.ellipse(FX, yv(0.70), 0.10 * S, 0.030 * S, 0, 0, Math.PI * 2); g.fill();
  // eyes
  for (const s of [-1, 1]) {
    const ex = FX + s * 0.042 * S;
    g.fillStyle = '#f0ece6';
    g.beginPath(); g.ellipse(ex, yv(0.685), 0.019 * S, 0.011 * S, 0, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#3a2b20';
    g.beginPath(); g.arc(ex, yv(0.685), 0.0085 * S, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#171310';
    g.beginPath(); g.arc(ex, yv(0.685), 0.004 * S, 0, Math.PI * 2); g.fill();
    // brow
    g.strokeStyle = 'rgba(40,30,22,0.75)'; g.lineWidth = 5;
    g.beginPath(); g.moveTo(ex - 0.026 * S, yv(0.715)); g.lineTo(ex + 0.024 * S, yv(0.722)); g.stroke();
  }
  // nose shadow + mouth
  g.fillStyle = 'rgba(94,58,44,0.26)';
  g.beginPath(); g.ellipse(FX, yv(0.60), 0.022 * S, 0.016 * S, 0, 0, Math.PI * 2); g.fill();
  g.strokeStyle = 'rgba(112,62,54,0.55)'; g.lineWidth = 4;
  g.beginPath(); g.moveTo(FX - 0.032 * S, yv(0.535)); g.quadraticCurveTo(FX, yv(0.525), FX + 0.032 * S, yv(0.535)); g.stroke();
  // stubble across jaw & upper lip
  g.fillStyle = 'rgba(48,38,30,0.16)';
  g.beginPath(); g.ellipse(FX, yv(0.50), 0.11 * S, 0.055 * S, 0, 0, Math.PI * 2); g.fill();
  // ear shading at the sides (u 0 and 0.5)
  for (const u of [0.0, 0.5, 1.0]) {
    g.fillStyle = 'rgba(90,50,38,0.22)';
    g.beginPath(); g.ellipse(u * S, yv(0.63), 0.03 * S, 0.05 * S, 0, 0, Math.PI * 2); g.fill();
  }
  // hairline: everything above v ~0.80 is scalp, darkened so the hair shell
  // never shows a bright rim where it meets skin.
  const grad = g.createLinearGradient(0, yv(0.86), 0, yv(0.74));
  grad.addColorStop(0, hair);
  grad.addColorStop(1, 'rgba(36,28,23,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, S, yv(0.74));
  grain(g, S, S, 8, rng);
  return tex(THREE, c);
}

export function hairTexture(THREE, rng, base = '#2a211b') {
  const S = 256;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = base;
  g.fillRect(0, 0, S, S);
  // A clipped head is not one smooth dome: it needs directional strand streaks
  // and a slightly lighter crown, otherwise it reads as a plastic helmet.
  for (let i = 0; i < 2600; i++) {
    const x = rng() * S, y = rng() * S;
    g.strokeStyle = rng() < 0.5 ? 'rgba(255,246,232,0.055)' : 'rgba(0,0,0,0.10)';
    g.lineWidth = 1;
    g.beginPath();
    g.moveTo(x, y);
    g.lineTo(x + (rng() - 0.5) * 7, y - 5 - rng() * 14);
    g.stroke();
  }
  blotches(g, S, S, rng, 16, 0.22, '0,0,0');
  blotches(g, S, S, rng, 8, 0.09, '220,200,175');
  grain(g, S, S, 16, rng);
  return tex(THREE, c);
}

/* ------------------------------------------------------------------ shoes -- */

/**
 * Sneaker sheet. The loft runs along Z, so u wraps the shoe cross-section:
 * u 0.00 = outer side, 0.25 = top, 0.50 = inner side, 0.75 = sole.
 */
export function shoeTexture(THREE, rng, upper = '#9a968f', sole = '#e8e4dc') {
  const S = 256;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = upper;
  g.fillRect(0, 0, S, S);
  // midsole band around the bottom of the cross-section
  g.fillStyle = sole;
  g.fillRect(0.56 * S, 0, 0.38 * S, S);
  // Dark outsole at the ground contact — stopped short of the toe (v > 0.90),
  // where the loft curves up and a full-length band paints a dark V on the cap.
  g.fillStyle = '#2b2a29';
  g.fillRect(0.705 * S, 0.03 * S, 0.09 * S, 0.87 * S);
  // midsole pinstripe
  g.fillStyle = 'rgba(60,58,56,0.35)';
  g.fillRect(0.575 * S, 0, 0.012 * S, S);
  g.fillRect(0.918 * S, 0, 0.012 * S, S);
  // toe cap: brighter rubber bumper, heel counter slightly darker
  g.fillStyle = 'rgba(250,248,242,0.5)';
  g.fillRect(0.40 * S, 0.88 * S, 0.30 * S, 0.12 * S);
  g.fillStyle = 'rgba(40,38,36,0.18)';
  g.fillRect(0, 0.90 * S, 0.40 * S, 0.10 * S);
  g.fillStyle = 'rgba(40,38,36,0.14)';
  g.fillRect(0, 0, 0.55 * S, 0.10 * S);
  // Lace panel on the top of the shoe (u ~0.25). Kept very low contrast: on a
  // pale sneaker a dark outline here reads as a hole punched in the toe, not
  // as lacing — it is only ~6 px wide on screen.
  g.fillStyle = 'rgba(255,253,248,0.30)';
  g.fillRect(0.205 * S, 0.30 * S, 0.09 * S, 0.34 * S);
  g.strokeStyle = 'rgba(90,86,80,0.20)'; g.lineWidth = 1.6;
  for (let i = 0; i < 5; i++) {
    const y = (0.33 + i * 0.055) * S;
    g.beginPath(); g.moveTo(0.205 * S, y); g.lineTo(0.295 * S, y + 4); g.stroke();
  }
  g.strokeStyle = 'rgba(70,66,62,0.16)'; g.lineWidth = 1.6;
  g.beginPath(); g.moveTo(0.20 * S, 0.30 * S); g.lineTo(0.20 * S, 0.64 * S); g.stroke();
  g.beginPath(); g.moveTo(0.30 * S, 0.30 * S); g.lineTo(0.30 * S, 0.64 * S); g.stroke();
  blotches(g, S, S, rng, 12, 0.12, '70,64,58');
  grain(g, S, S, 12, rng);
  return tex(THREE, c);
}

/* ---------------------------------------------------------- cloth normals -- */

/** Shared fabric normal map — fine weave plus soft wrinkles. */
export function clothNormalMap(THREE, rng, strength = 1.5) {
  const S = 256;
  const c = canvas(S);
  const g = c.getContext('2d');
  const field = noiseField(rng, 64, 64);
  const h = new Float32Array(S * S);
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      // NO checkerboard weave: at this UV density a 4-texel check lands at ~4 px
      // on screen and the jacket reads as plaid. Only soft folds and grain here.
      const wrinkle = Math.sin(x * 0.045 + fbm(field, x / 55, y / 120, 3) * 6) * 0.42
        + Math.sin(y * 0.031 + fbm(field, x / 90, y / 70, 2) * 4) * 0.20;
      h[y * S + x] = wrinkle + (fbm(field, x / 7, y / 7, 3) - 0.5) * 0.30;
    }
  }
  const img = g.createImageData(S, S);
  const at = (x, y) => h[(((y % S) + S) % S) * S + (((x % S) + S) % S)];
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      const dx = (at(x + 1, y) - at(x - 1, y)) * strength;
      const dy = (at(x, y + 1) - at(x, y - 1)) * strength;
      let nx = -dx, ny = -dy, nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      const i = (y * S + x) * 4;
      img.data[i] = (nx * 0.5 + 0.5) * 255;
      img.data[i + 1] = (ny * 0.5 + 0.5) * 255;
      img.data[i + 2] = (nz * 0.5 + 0.5) * 255;
      img.data[i + 3] = 255;
    }
  }
  g.putImageData(img, 0, 0);
  const t = tex(THREE, c, { srgb: false });
  t.wrapT = THREE.RepeatWrapping;
  return t;
}

/* --------------------------------------------------------- contact shadow -- */

/**
 * Contact / ambient-occlusion decal for the ground under an actor.
 *
 * Composited with MultiplyBlending, so the sheet MUST be pure white everywhere
 * it should leave the road alone — a transparent background would multiply the
 * asphalt to black and paint a dark square under everyone.
 *
 * This is deliberately *only* the contact term (occlusion the sun's shadow map
 * is far too coarse to resolve), never a long cast smear: a cast shadow already
 * comes from whatever directional light the lighting module owns, and doubling
 * it would read as two suns.
 */
export function contactShadowTexture(THREE) {
  const S = 256;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'multiply';

  const soft = (x, y, rx, ry, dark, falloff = 0.5) => {
    g.save();
    g.translate(x, y);
    g.scale(rx, ry);
    const mid = Math.round(dark + (255 - dark) * 0.62);
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, `rgb(${dark},${dark},${dark})`);
    grad.addColorStop(falloff, `rgb(${mid},${mid},${mid})`);
    grad.addColorStop(1, 'rgb(255,255,255)');
    g.fillStyle = grad;
    g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
    g.restore();
  };

  // body-wide ambient darkening, very soft
  soft(S * 0.5, S * 0.5, S * 0.44, S * 0.44, 190, 0.35);
  // Tight, dark occlusion hugging each shoe (u across = left/right of the body).
  // Small and hard-cored on purpose: spread it out and it stops reading as
  // contact and starts reading as a second, wrong-shaped shadow.
  soft(S * 0.5 - S * 0.13, S * 0.5 + S * 0.02, S * 0.078, S * 0.175, 48, 0.55);
  soft(S * 0.5 + S * 0.13, S * 0.5 + S * 0.02, S * 0.078, S * 0.175, 48, 0.55);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

/**
 * Per-FOOT contact occlusion. One of these goes under each shoe, oriented along
 * the heel->toe axis, so the darkening tracks the walk cycle instead of sliding
 * as one puck under the hips.
 *
 * Read LINEARLY (colorSpace = NoColorSpace) and multiplied onto the scene's
 * linear radiance, so the numbers here are light-transmission factors, not sRGB
 * greys. 0.06 linear lands near 0.28x the pavement once the tone curve has run,
 * which is about what the boot/road junction measures in reference 01.
 *
 * SIZING, WHICH IS THE WHOLE TRICK. The quad is FOOT_W x FOOT_L metres and a
 * shoe's plan outline is ~0.11 x 0.27 m. Everything inside that outline is
 * hidden by the shoe itself from any third-person camera, so a gradient whose
 * dark part lives under the sole contributes exactly nothing — that was the
 * first version of this and it measured a 0.8x darkening, i.e. invisible. The
 * readable signal is a band that starts AT the shoe edge and takes ~7 cm to
 * return to full brightness, so the flat part of each gradient is sized to run
 * past the outline before it starts falling off.
 *
 * Layout: v = 1 (canvas TOP) is the toe end.
 */
const FOOT_W = 0.40;   // quad width  (m) — must match the geometry in the module
const FOOT_L = 0.58;   // quad length (m)

export function footContactTexture(THREE) {
  const S = 128;
  const c = canvas(S);
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff';
  g.fillRect(0, 0, S, S);
  g.globalCompositeOperation = 'multiply';

  const q = (v) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  const grey = (v) => `rgb(${q(v)},${q(v)},${q(v)})`;

  /**
   * Ellipse with a FLAT dark plateau out to `inner`, then a ramp to white.
   * @param du,dv  outer half-extent in metres (u = across the foot, v = along)
   * @param inner  0..1 fraction of that extent the plateau reaches
   * @param dark   linear transmission inside the plateau
   */
  const patch = (du, dv, inner, dark, cvOffset = 0) => {
    g.save();
    g.translate(S * 0.5, S * (0.5 + cvOffset));
    g.scale((du / FOOT_W) * S, (dv / FOOT_L) * S);
    const grad = g.createRadialGradient(0, 0, 0, 0, 0, 1);
    grad.addColorStop(0, grey(dark));
    grad.addColorStop(inner, grey(dark));
    grad.addColorStop(inner + (1 - inner) * 0.45, grey(dark + (1 - dark) * 0.42));
    grad.addColorStop(1, 'rgb(255,255,255)');
    g.fillStyle = grad;
    g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
    g.restore();
  };

  // 1. skirt — the sky a standing body blocks from the pavement it stands on.
  //    Wide and weak; this is what stops the shoe reading as a cut-out.
  patch(0.20, 0.29, 0.10, 0.72);
  // 2. seam — plateau reaches 1 cm past the shoe edge, then 7 cm of ramp. This
  //    band is the only part of the sheet the camera can actually see, and it is
  //    the pixel that says "standing on" instead of "floating above".
  patch(0.130, 0.210, 0.50, 0.055, 0.015);

  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.NoColorSpace;   // raw multiplier, no sRGB decode
  t.wrapS = THREE.ClampToEdgeWrapping;
  t.wrapT = THREE.ClampToEdgeWrapping;
  t.needsUpdate = true;
  return t;
}

/** Quad size the module must give footContactTexture's sheet, in metres. */
export const FOOT_CONTACT_SIZE = [FOOT_W, FOOT_L];
