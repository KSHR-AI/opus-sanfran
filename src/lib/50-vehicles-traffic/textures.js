/**
 * 50-vehicles-traffic / textures.js
 *
 * Every texture here is drawn to a <canvas> at runtime. No imported assets.
 * All generators are memoised — a wheel rim texture is built once and shared by
 * every wheel in the city.
 */
import * as THREE from 'three';

const cache = new Map();
function memo(key, fn) {
  if (!cache.has(key)) cache.set(key, fn());
  return cache.get(key);
}

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function tex(c, { srgb = true, repeat = null, aniso = 8 } = {}) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = aniso;
  if (repeat) { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(repeat[0], repeat[1]); }
  t.needsUpdate = true;
  return t;
}

/* ------------------------------------------------------------------ wheels -- */

/**
 * Alloy wheel seen face-on: brake disc + caliper behind an N-spoke rim, tyre
 * sidewall ring around the outside. Drawn into the full square because
 * CircleGeometry's default UVs map the disc into the unit square.
 */
export function rimTexture(spokes = 5) {
  return memo(`rim${spokes}`, () => {
    const S = 256, c = canvas(S, S), g = c.getContext('2d');
    const R = S / 2;
    g.clearRect(0, 0, S, S);

    // Tyre sidewall (outer band). This band has to be WIDE — the alloy is about
    // 0.70 of the tyre radius on a road car, so roughly a third of the disc is
    // black rubber. A rim that runs almost to the tread turns every wheel into a
    // bright wagon wheel, which is the opposite of the reference read: black
    // doughnut first, bright rim second.
    g.fillStyle = '#101216';
    g.beginPath(); g.arc(R, R, R, 0, Math.PI * 2); g.fill();
    // shoulder catches a little light, the bead area stays in its own shadow
    const side = g.createRadialGradient(R, R, R * 0.66, R, R, R);
    side.addColorStop(0.0, 'rgba(0,0,0,0.55)');
    side.addColorStop(0.45, 'rgba(46,48,54,0.35)');
    side.addColorStop(1.0, 'rgba(74,76,82,0.30)');
    g.fillStyle = side;
    g.beginPath(); g.arc(R, R, R, 0, Math.PI * 2); g.fill();
    // faint sidewall lettering ring
    g.strokeStyle = 'rgba(120,120,125,0.16)';
    g.lineWidth = S * 0.010;
    g.beginPath(); g.arc(R, R, R * 0.86, 0, Math.PI * 2); g.stroke();

    // rim lip
    const lip = g.createRadialGradient(R * 0.80, R * 0.74, R * 0.08, R, R, R * 0.72);
    lip.addColorStop(0, '#d2d6dc');
    lip.addColorStop(0.55, '#959ca5');
    lip.addColorStop(1, '#565d66');
    g.fillStyle = lip;
    g.beginPath(); g.arc(R, R, R * 0.70, 0, Math.PI * 2); g.fill();

    // dark barrel behind the spokes
    g.fillStyle = '#15171c';
    g.beginPath(); g.arc(R, R, R * 0.63, 0, Math.PI * 2); g.fill();

    // brake disc + caliper
    g.fillStyle = '#383c42';
    g.beginPath(); g.arc(R, R, R * 0.46, 0, Math.PI * 2); g.fill();
    g.strokeStyle = '#2a2d33'; g.lineWidth = S * 0.006;
    for (let i = 1; i <= 4; i++) { g.beginPath(); g.arc(R, R, R * 0.46 * (i / 5), 0, Math.PI * 2); g.stroke(); }
    g.fillStyle = '#7a2a22';
    g.beginPath();
    g.arc(R, R, R * 0.44, Math.PI * 0.62, Math.PI * 0.98); g.arc(R, R, R * 0.26, Math.PI * 0.98, Math.PI * 0.62, true);
    g.closePath(); g.fill();

    // spokes
    g.save();
    g.translate(R, R);
    for (let i = 0; i < spokes; i++) {
      const a = (i / spokes) * Math.PI * 2 + 0.2;
      g.save(); g.rotate(a);
      const grd = g.createLinearGradient(0, -R * 0.62, 0, 0);
      grd.addColorStop(0, '#dde1e6');
      grd.addColorStop(0.6, '#a2a8b0');
      grd.addColorStop(1, '#71777f');
      g.fillStyle = grd;
      g.beginPath();
      g.moveTo(-R * 0.075, -R * 0.11);
      g.lineTo(-R * 0.120, -R * 0.62);
      g.lineTo(R * 0.120, -R * 0.62);
      g.lineTo(R * 0.075, -R * 0.11);
      g.closePath(); g.fill();
      g.restore();
    }
    // hub
    const hub = g.createRadialGradient(-R * 0.045, -R * 0.055, R * 0.02, 0, 0, R * 0.18);
    hub.addColorStop(0, '#cfd4da'); hub.addColorStop(1, '#6a7078');
    g.fillStyle = hub;
    g.beginPath(); g.arc(0, 0, R * 0.17, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#2b2e34';
    g.beginPath(); g.arc(0, 0, R * 0.068, 0, Math.PI * 2); g.fill();
    g.restore();

    return tex(c);
  });
}

/* ------------------------------------------------------------------ plates -- */

const PLATE_CHARS = '0123456789ABCDEFGHJKLMNPRSTUVWXYZ';
export function plateTexture(rand) {
  // A handful of distinct plates, cycled — cheaper than one per car.
  const n = Math.floor(rand() * 6);
  return memo(`plate${n}`, () => {
    const W = 256, H = 128, c = canvas(W, H), g = c.getContext('2d');
    g.fillStyle = '#f2f2ee'; g.fillRect(0, 0, W, H);
    const grd = g.createLinearGradient(0, 0, 0, H);
    grd.addColorStop(0, 'rgba(210,225,240,0.9)');
    grd.addColorStop(0.35, 'rgba(248,248,244,0.0)');
    g.fillStyle = grd; g.fillRect(0, 0, W, H);
    g.strokeStyle = '#c9c9c2'; g.lineWidth = 6; g.strokeRect(3, 3, W - 6, H - 6);
    g.fillStyle = '#2f4d8c';
    g.font = 'italic 700 26px Georgia, serif';
    g.textAlign = 'center';
    g.fillText('California', W / 2, 32);
    let s = '';
    const seq = [7, 1, 1, 1, 7, 7, 7];
    for (let i = 0; i < 7; i++) {
      s += seq[i] === 1
        ? String(Math.floor(((n * 37 + i * 13) % 10)))
        : PLATE_CHARS[(n * 11 + i * 7 + 10) % PLATE_CHARS.length];
    }
    g.fillStyle = '#1d2a4a';
    g.font = '700 62px "Helvetica Neue", Arial, sans-serif';
    g.fillText(s, W / 2, 96);
    return tex(c);
  });
}

/* --------------------------------------------------------------- particles -- */

/** Soft round smoke puff with internal turbulence, alpha in the red channel. */
export function smokeTexture() {
  return memo('smoke', () => {
    const S = 128, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    // base falloff
    const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grd.addColorStop(0.0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.45, 'rgba(255,255,255,0.72)');
    grd.addColorStop(0.78, 'rgba(255,255,255,0.20)');
    grd.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = grd; g.fillRect(0, 0, S, S);
    // lumpy interior — punch and add blobs so the puff is not a perfect disc
    let seed = 12345;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    g.globalCompositeOperation = 'destination-out';
    for (let i = 0; i < 22; i++) {
      const a = rnd() * Math.PI * 2, r = 0.18 + rnd() * 0.34;
      const x = S / 2 + Math.cos(a) * r * S, y = S / 2 + Math.sin(a) * r * S;
      const rr = S * (0.05 + rnd() * 0.13);
      const gg = g.createRadialGradient(x, y, 0, x, y, rr);
      gg.addColorStop(0, `rgba(0,0,0,${0.18 + rnd() * 0.28})`);
      gg.addColorStop(1, 'rgba(0,0,0,0)');
      g.fillStyle = gg; g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fill();
    }
    g.globalCompositeOperation = 'source-over';
    for (let i = 0; i < 14; i++) {
      const a = rnd() * Math.PI * 2, r = rnd() * 0.30;
      const x = S / 2 + Math.cos(a) * r * S, y = S / 2 + Math.sin(a) * r * S;
      const rr = S * (0.06 + rnd() * 0.12);
      const gg = g.createRadialGradient(x, y, 0, x, y, rr);
      gg.addColorStop(0, `rgba(255,255,255,${0.2 + rnd() * 0.3})`);
      gg.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gg; g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fill();
    }
    return tex(c, { srgb: false });
  });
}

/** Additive flame licks — bright core, ragged top. */
export function flameTexture() {
  return memo('flame', () => {
    const S = 128, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    const grd = g.createRadialGradient(S / 2, S * 0.62, 0, S / 2, S * 0.60, S * 0.48);
    grd.addColorStop(0.0, 'rgba(255,255,250,1)');
    grd.addColorStop(0.22, 'rgba(255,236,170,0.95)');
    grd.addColorStop(0.48, 'rgba(255,150,40,0.72)');
    grd.addColorStop(0.75, 'rgba(190,55,10,0.26)');
    grd.addColorStop(1.0, 'rgba(80,15,0,0)');
    g.fillStyle = grd;
    g.beginPath();
    g.ellipse(S / 2, S * 0.58, S * 0.40, S * 0.48, 0, 0, Math.PI * 2);
    g.fill();
    // tongues licking upward
    let seed = 987;
    const rnd = () => { seed = (seed * 1103515245 + 12345) >>> 0; return seed / 4294967296; };
    for (let i = 0; i < 9; i++) {
      const x = S * (0.28 + rnd() * 0.44);
      const h = S * (0.18 + rnd() * 0.28);
      const w = S * (0.035 + rnd() * 0.05);
      const gg = g.createLinearGradient(0, S * 0.34, 0, S * 0.34 - h);
      gg.addColorStop(0, 'rgba(255,190,70,0.55)');
      gg.addColorStop(1, 'rgba(255,90,20,0)');
      g.fillStyle = gg;
      g.beginPath();
      g.moveTo(x - w, S * 0.40);
      g.quadraticCurveTo(x - w * 0.3, S * 0.34 - h * 0.6, x, S * 0.34 - h);
      g.quadraticCurveTo(x + w * 0.3, S * 0.34 - h * 0.6, x + w, S * 0.40);
      g.closePath(); g.fill();
    }
    return tex(c, { srgb: false });
  });
}

/** Axis-aligned elliptical alpha falloff, composited over whatever is there. */
function ellipseFalloff(g, S, cx, cy, rx, ry, stops) {
  if (!(rx > 0) || !(ry > 0)) return;
  g.save();
  g.translate(cx * S, cy * S);
  g.scale(rx * S, ry * S);
  const grd = g.createRadialGradient(0, 0, 0, 0, 0, 1);
  for (const [p, a] of stops) grd.addColorStop(p, `rgba(0,0,0,${a})`);
  g.fillStyle = grd;
  g.beginPath(); g.arc(0, 0, 1, 0, Math.PI * 2); g.fill();
  g.restore();
}

/**
 * Contact shadow for one vehicle archetype.
 *
 * One flat elliptical blob under a car is worse than none: it darkens the road
 * uniformly under a body that already occludes it, contributes nothing where the
 * eye actually looks for grounding, and fades out well before the tyres. What
 * grounds a car is a HARD, SMALL pool at each contact patch — that is the only
 * place the ambient sky is fully occluded — sitting inside a much softer pool
 * under the body. Memoised per archetype, so the whole city costs ~7 textures and
 * still one mesh per vehicle.
 *
 * `layout` is already in canvas UV space (x right, y down, 0..1); the caller owns
 * the mapping from vehicle space, because it owns the plane's orientation.
 */
export function contactShadowTexture(key, layout) {
  return memo(`contact:${key}`, () => {
    const S = 256, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    // Flat-topped, then a fast shoulder. A gentle radial falloff spends all its
    // density under the middle of the car — which nothing can see — and has
    // already faded to nearly nothing by the time it reaches the sills and
    // bumpers, which is the only part of it that ever reaches the frame.
    const b = layout.body;
    ellipseFalloff(g, S, b.cx, b.cy, b.rx, b.ry, [
      [0.00, 0.86], [0.56, 0.76], [0.84, 0.30], [1.00, 0.0],
    ]);
    // Track smear between the two axles on each side — a rolling car drags a
    // little occlusion along the line its wheels run on.
    for (const s of layout.tracks || []) {
      ellipseFalloff(g, S, s.cx, s.cy, s.rx, s.ry, [
        [0.00, 0.55], [0.55, 0.40], [0.85, 0.12], [1.00, 0.0],
      ]);
    }
    for (const s of layout.spots) {
      ellipseFalloff(g, S, s.cx, s.cy, s.rx, s.ry, [
        [0.00, 1.00], [0.40, 0.96], [0.68, 0.52], [0.88, 0.14], [1.00, 0.0],
      ]);
    }
    return tex(c, { srgb: false });
  });
}

/** Radial white glow, additive — headlight/taillight bloom stand-in. */
export function glowTexture() {
  return memo('glow', () => {
    const S = 128, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    const grd = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grd.addColorStop(0.0, 'rgba(255,255,255,1)');
    grd.addColorStop(0.10, 'rgba(255,255,255,0.80)');
    grd.addColorStop(0.30, 'rgba(255,255,255,0.26)');
    grd.addColorStop(0.62, 'rgba(255,255,255,0.06)');
    grd.addColorStop(1.0, 'rgba(255,255,255,0)');
    g.fillStyle = grd; g.fillRect(0, 0, S, S);
    return tex(c, { srgb: false });
  });
}

/** Scorched asphalt ring left under a burning wreck. */
export function scorchTexture() {
  return memo('scorch', () => {
    const S = 256, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    let seed = 4242;
    const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
    const grd = g.createRadialGradient(S / 2, S / 2, S * 0.05, S / 2, S / 2, S * 0.5);
    grd.addColorStop(0.0, 'rgba(0,0,0,0.92)');
    grd.addColorStop(0.40, 'rgba(6,5,4,0.74)');
    grd.addColorStop(0.72, 'rgba(20,17,14,0.30)');
    grd.addColorStop(1.0, 'rgba(30,26,22,0)');
    g.fillStyle = grd; g.fillRect(0, 0, S, S);
    for (let i = 0; i < 90; i++) {
      const a = rnd() * Math.PI * 2, r = Math.pow(rnd(), 0.6) * S * 0.48;
      const x = S / 2 + Math.cos(a) * r, y = S / 2 + Math.sin(a) * r;
      const rr = S * (0.01 + rnd() * 0.05);
      g.fillStyle = `rgba(0,0,0,${0.10 + rnd() * 0.30})`;
      g.beginPath(); g.arc(x, y, rr, 0, Math.PI * 2); g.fill();
    }
    return tex(c, { srgb: false });
  });
}

/** Muni-ish livery stripe / taxi roof sign face. */
export function signTexture(text, bg = '#f2c400', fg = '#141414') {
  return memo(`sign:${text}:${bg}:${fg}`, () => {
    const W = 256, H = 96, c = canvas(W, H), g = c.getContext('2d');
    g.fillStyle = bg; g.fillRect(0, 0, W, H);
    g.fillStyle = fg;
    g.font = '700 56px "Helvetica Neue", Arial, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText(text, W / 2, H / 2 + 3);
    return tex(c);
  });
}
