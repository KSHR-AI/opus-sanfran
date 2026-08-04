/**
 * 90-police / livery.js
 *
 * Every mark on a cruiser, drawn to a <canvas> at runtime. No imported assets,
 * same rule as everything else in this project.
 *
 * The read this is chasing is the American black-and-white: a white car with a
 * black door panel, the department name across it in a heavy condensed face, a
 * seven-point star, and a unit number on the rear quarter. At street distance
 * the only things that survive are the black/white split and the star, so those
 * two carry the design and the small print is texture rather than information.
 */

const cache = new Map();
const memo = (key, fn) => {
  if (!cache.has(key)) cache.set(key, fn());
  return cache.get(key);
};

function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function tex(THREE, c, { srgb = true, aniso = 8 } = {}) {
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  t.anisotropy = aniso;
  t.needsUpdate = true;
  return t;
}

/** A seven-point star, the way a US police shield is drawn. */
function star(g, cx, cy, rOuter, rInner, points = 7) {
  g.beginPath();
  for (let i = 0; i < points * 2; i++) {
    const r = i % 2 === 0 ? rOuter : rInner;
    const a = (i / (points * 2)) * Math.PI * 2 - Math.PI / 2;
    const x = cx + Math.cos(a) * r, y = cy + Math.sin(a) * r;
    if (i === 0) g.moveTo(x, y); else g.lineTo(x, y);
  }
  g.closePath();
}

/**
 * The door panel: black field, POLICE in white, a star, and the unit number.
 *
 * `u` runs nose-to-tail (0 at the nose), `v` bottom-to-top, which is how
 * hull.flankDecal lays the patch out. So the star sits forward, the word across
 * the middle of the door, and the number aft.
 */
export function doorTexture(THREE, unit = 1, { dept = 'SAN FRANCISCO', force = 'POLICE' } = {}) {
  return memo(`door:${unit}:${dept}:${force}`, () => {
    const W = 1024, H = 256, c = canvas(W, H), g = c.getContext('2d');

    // The black field, with a slightly softer edge top and bottom so the panel
    // reads as paint under a clearcoat rather than as a hard-cut sticker.
    g.fillStyle = '#0c0e12';
    g.fillRect(0, 0, W, H);
    const sheen = g.createLinearGradient(0, 0, 0, H);
    sheen.addColorStop(0.00, 'rgba(255,255,255,0.10)');
    sheen.addColorStop(0.35, 'rgba(255,255,255,0.02)');
    sheen.addColorStop(0.62, 'rgba(0,0,0,0.18)');
    sheen.addColorStop(1.00, 'rgba(0,0,0,0.30)');
    g.fillStyle = sheen;
    g.fillRect(0, 0, W, H);

    // Gold star, forward on the door.
    const sx = W * 0.155, sy = H * 0.50, sr = H * 0.33;
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.55)'; g.shadowBlur = 10;
    g.fillStyle = '#d9b13c';
    star(g, sx, sy, sr, sr * 0.46);
    g.fill();
    g.restore();
    g.strokeStyle = '#f2dc9a'; g.lineWidth = 3;
    star(g, sx, sy, sr, sr * 0.46);
    g.stroke();
    g.fillStyle = '#0c0e12';
    g.beginPath(); g.arc(sx, sy, sr * 0.30, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#e7d59c';
    g.font = `700 ${Math.round(H * 0.115)}px "Helvetica Neue", Arial, sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('SFPD', sx, sy + 1);

    // POLICE across the middle of the door.
    g.fillStyle = '#f2f5f8';
    g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    g.font = `700 ${Math.round(H * 0.42)}px "Helvetica Neue", Arial Narrow, Arial, sans-serif`;
    g.save();
    g.translate(W * 0.275, H * 0.60);
    g.scale(1.06, 1);                 // a touch condensed, like real door lettering
    g.fillText(force, 0, 0);
    g.restore();
    g.fillStyle = 'rgba(226,233,240,0.72)';
    g.font = `600 ${Math.round(H * 0.125)}px "Helvetica Neue", Arial, sans-serif`;
    g.fillText(dept, W * 0.278, H * 0.80);

    // Unit number, aft, and the emergency line under it.
    const nx = W * 0.90;
    g.textAlign = 'center';
    g.fillStyle = '#f2f5f8';
    g.font = `700 ${Math.round(H * 0.34)}px "Helvetica Neue", Arial, sans-serif`;
    g.fillText(String(1400 + unit), nx, H * 0.56);
    g.fillStyle = 'rgba(226,233,240,0.6)';
    g.font = `600 ${Math.round(H * 0.10)}px "Helvetica Neue", Arial, sans-serif`;
    g.fillText('EMERGENCY 911', nx, H * 0.74);

    return tex(THREE, c);
  });
}

/**
 * The dome of a lightbar lens: a bright core inside a coloured falloff.
 *
 * Used as the emissive map on the lens boxes and as the additive glow around
 * them, so the lit side has a hot centre instead of a flat coloured slab.
 */
export function lensTexture(THREE, hex = '#ff2b2b') {
  return memo(`lens:${hex}`, () => {
    const S = 128, c = canvas(S, S), g = c.getContext('2d');
    const grad = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grad.addColorStop(0.00, '#ffffff');
    grad.addColorStop(0.28, hex);
    grad.addColorStop(0.75, hex);
    grad.addColorStop(1.00, 'rgba(0,0,0,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, S, S);
    // Fresnel bands across the lens — a real light head is a stack of prisms.
    g.globalAlpha = 0.16;
    g.fillStyle = '#000000';
    for (let i = 0; i < S; i += 10) g.fillRect(0, i, S, 3);
    g.globalAlpha = 1;
    return tex(THREE, c);
  });
}

/** Soft round falloff for the additive flash glow. */
export function glowTexture(THREE) {
  return memo('glow', () => {
    const S = 128, c = canvas(S, S), g = c.getContext('2d');
    const grad = g.createRadialGradient(S / 2, S / 2, 0, S / 2, S / 2, S / 2);
    grad.addColorStop(0.00, 'rgba(255,255,255,1)');
    grad.addColorStop(0.18, 'rgba(255,255,255,0.72)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.16)');
    grad.addColorStop(1.00, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, S, S);
    return tex(THREE, c, { srgb: false });
  });
}

/** The bonnet star and BONNET number that read from a chase camera in front. */
export function hoodTexture(THREE, unit = 1) {
  return memo(`hood:${unit}`, () => {
    const S = 512, c = canvas(S, S), g = c.getContext('2d');
    g.clearRect(0, 0, S, S);
    g.save();
    g.shadowColor = 'rgba(0,0,0,0.4)'; g.shadowBlur = 12;
    g.fillStyle = '#111318';
    star(g, S / 2, S * 0.44, S * 0.30, S * 0.14);
    g.fill();
    g.restore();
    g.strokeStyle = '#d9b13c'; g.lineWidth = S * 0.012;
    star(g, S / 2, S * 0.44, S * 0.30, S * 0.14);
    g.stroke();
    g.fillStyle = '#e9edf2';
    g.font = `700 ${Math.round(S * 0.11)}px "Helvetica Neue", Arial, sans-serif`;
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.fillText('SFPD', S / 2, S * 0.44);
    g.fillStyle = '#111318';
    g.font = `700 ${Math.round(S * 0.14)}px "Helvetica Neue", Arial, sans-serif`;
    g.fillText(String(1400 + unit), S / 2, S * 0.82);
    return tex(THREE, c);
  });
}

export default { doorTexture, lensTexture, glowTexture, hoodTexture };
