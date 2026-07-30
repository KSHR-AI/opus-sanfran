/**
 * 10-terrain-streets / textures.js
 *
 * Every surface in this piece is drawn to a <canvas> at install time — there are
 * no image files anywhere in the project. The recurring pattern is:
 *
 *   1. build a tileable float height/mask field with wrapped value noise,
 *   2. paint the albedo with canvas2d primitives on top of it,
 *   3. derive the normal map from the height field with a Sobel filter,
 *   4. derive the roughness map from the same field, because on a real road the
 *      things that are darker (tar, oil, polished wheel paths) are also the
 *      things that are smoother.
 *
 * Wetness is threaded through everything: it deepens albedo, drops roughness and
 * flattens the normal, exactly as a water film does.
 */

/* ------------------------------------------------------------- utilities -- */

export function makeCanvas(w, h = w) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  return c;
}

function mulberry(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Tileable value noise, returned as a Float32Array in [0,1]. */
export function noiseField(size, cells, octaves, seed, gain = 0.5) {
  const out = new Float32Array(size * size);
  let amp = 1, norm = 0, c = cells;
  for (let o = 0; o < octaves; o++) {
    const rnd = mulberry(seed + o * 7919);
    const g = new Float32Array(c * c);
    for (let k = 0; k < g.length; k++) g[k] = rnd();
    const scale = c / size;
    for (let y = 0; y < size; y++) {
      const fy = y * scale, j0 = Math.floor(fy), ty = fy - j0;
      const sy = ty * ty * (3 - 2 * ty);
      const j0m = ((j0 % c) + c) % c, j1m = (j0m + 1) % c;
      for (let x = 0; x < size; x++) {
        const fx = x * scale, i0 = Math.floor(fx), tx = fx - i0;
        const sx = tx * tx * (3 - 2 * tx);
        const i0m = ((i0 % c) + c) % c, i1m = (i0m + 1) % c;
        const a = g[j0m * c + i0m], b = g[j0m * c + i1m];
        const d = g[j1m * c + i0m], e = g[j1m * c + i1m];
        const top = a + (b - a) * sx, bot = d + (e - d) * sx;
        out[y * size + x] += amp * (top + (bot - top) * sy);
      }
    }
    norm += amp;
    amp *= gain;
    c *= 2;
  }
  for (let k = 0; k < out.length; k++) out[k] /= norm;
  return out;
}

/** Sobel a float height field into an RGB tangent-space normal map canvas. */
export function normalFromHeight(height, size, strength) {
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const at = (x, y) => height[(((y % size) + size) % size) * size + (((x % size) + size) % size)];
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (at(x + 1, y - 1) + 2 * at(x + 1, y) + at(x + 1, y + 1))
               - (at(x - 1, y - 1) + 2 * at(x - 1, y) + at(x - 1, y + 1));
      const dy = (at(x - 1, y + 1) + 2 * at(x, y + 1) + at(x + 1, y + 1))
               - (at(x - 1, y - 1) + 2 * at(x, y - 1) + at(x + 1, y - 1));
      let nx = -dx * strength, ny = -dy * strength, nz = 1;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      const o = (y * size + x) * 4;
      d[o] = (nx * 0.5 + 0.5) * 255;
      d[o + 1] = (ny * 0.5 + 0.5) * 255;
      d[o + 2] = (nz * 0.5 + 0.5) * 255;
      d[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/** Pack a float field into a greyscale canvas, remapped to [lo, hi]. */
export function grayFromField(field, size, lo, hi, warp) {
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let k = 0; k < field.length; k++) {
    let t = field[k];
    if (warp) t = warp(t, k);
    const v = Math.max(0, Math.min(255, (lo + (hi - lo) * t) * 255));
    const o = k * 4;
    d[o] = d[o + 1] = d[o + 2] = v;
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

const clamp255 = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
const rgb = (r, g, b, a = 1) => `rgba(${clamp255(r | 0)},${clamp255(g | 0)},${clamp255(b | 0)},${a})`;

/** A wobbly polyline, drawn with wrapping so cracks read as continuous. */
function squiggle(ctx, rnd, x, y, len, angle, wobble, step = 14) {
  ctx.beginPath();
  ctx.moveTo(x, y);
  let a = angle;
  for (let t = 0; t < len; t += step) {
    a += (rnd() - 0.5) * wobble;
    x += Math.cos(a) * step;
    y += Math.sin(a) * step;
    ctx.lineTo(x, y);
  }
  ctx.stroke();
  return { x, y, a };
}

/* ---------------------------------------------------------------- asphalt -- */

/**
 * Worn city asphalt: aggregate grain, big tonal patches from repaving, crack
 * sealant snaking across, oil staining. Returns raw canvases; the module wraps
 * them in textures so it owns the repeat/anisotropy settings.
 *
 * @param {number} size    texture resolution
 * @param {number} seed
 * @param {number} wetness 0..1 — darkens and smooths, as water does
 */
export function asphaltCanvases(size, seed, wetness) {
  const rnd = mulberry(seed);
  const fine = noiseField(size, 210, 2, seed + 4);   // ~5 cm — the aggregate
  const grain = noiseField(size, 40, 3, seed + 1);   // ~25 cm mottle
  const meso = noiseField(size, 11, 3, seed + 3);
  const blotch = noiseField(size, 4, 3, seed + 2);

  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;

  // Three rules, all measured off the reference plates rather than guessed:
  //
  //  - Asphalt is the DARKEST large surface in the frame. Reference 01's road
  //    in full midday sun measures luma 47 (rgb 61,43,36); reference 07's wet
  //    road away from a pool measures 70 against a 137 sidewalk — a 1.95x
  //    value split. A road that renders anywhere near its own kerb reads as
  //    painted concrete, so the base has to sit low enough that the lighting
  //    cannot lift it into the sidewalk's band.
  //  - Wetness must never LIGHTEN the base. A water film drops diffuse albedo;
  //    every bit of brightness a wet road gains is specular and belongs to the
  //    puddle mask and the mirror. The coefficient here is deliberately small —
  //    the overcast preset's own illumination already lands the wet road on the
  //    reference value, so most of the wet/dry difference is carried by the
  //    pools, not by this term.
  //  - Contrast must live at HIGH frequency (aggregate, tar). Reference grain
  //    is ~7-9 mean |dL/dx| on a mean of 47-70, i.e. 12-15% of local mean; a
  //    flat dark sheet is no more convincing than a flat bright one.
  const base = 70 - wetness * 2;
  const rough = new Float32Array(size * size);
  const height = new Float32Array(size * size);

  for (let k = 0; k < size * size; k++) {
    const f = fine[k], g = grain[k], b = blotch[k], m = meso[k];
    let v = base + (b - 0.5) * 9 + (m - 0.5) * 8 + (g - 0.5) * 24 + (f - 0.5) * 64;
    const chip = f > 0.75 ? (f - 0.75) * 330 : 0;    // exposed stone chips
    v += chip;
    if (v < 5) v = 5;
    const o = k * 4;
    // Warm, and hard. A sky-lit road wants to render blue; reference 07's dry
    // asphalt samples (79,71,61) and reference 01's (61,43,36), so the bitumen
    // has to leave the mill warmer than the result is meant to look. The
    // exposed stones do NOT: they are grey granite, and tinting them with the
    // same multiplier is what makes a sunlit road read as sand rather than as
    // asphalt, because saturation rides up with luminance.
    const vm = Math.max(0, v - chip);
    d[o] = vm * 1.28 + chip * 1.02 + 1;
    d[o + 1] = vm + chip;
    d[o + 2] = vm * 0.68 + chip * 0.97 - 1;
    d[o + 3] = 255;
    // DRY asphalt is matte, and stays matte when it rains. A blanket roughness
    // drop with wetness is what turns the whole roadway into one broad specular
    // lobe fed by the sky: with a black albedo and this map at 0.37 the roadway
    // still measured luma 77, versus 27 at roughness 1 — i.e. four fifths of the
    // "wet road" was structureless sheen with no reflected content in it. Water
    // gloss belongs to the puddle mask, which is hard-rimmed and covers a fifth
    // of the surface, not to every square metre at once.
    rough[k] = 0.95 + (f - 0.5) * 0.10 + (b - 0.5) * 0.06;
    height[k] = f * 0.82 + g * 0.18;
  }
  ctx.putImageData(img, 0, 0);

  // --- repave patches: rectangles of subtly different, smoother asphalt ------
  const patchCtx = ctx;
  for (let i = 0; i < 5; i++) {
    const px = rnd() * size, py = rnd() * size;
    const pw = size * (0.15 + rnd() * 0.4), ph = size * (0.1 + rnd() * 0.35);
    // A repave patch is a different batch of asphalt — usually darker, because
    // it is newer, occasionally lighter where the old surface is sun-bleached.
    //
    // MULTIPLY / LIGHTER, never a translucent flat fill. Two things went wrong
    // with the flat fill: an absolute tone (the old 112) collapses into a 4-code
    // whisper the moment the base is darkened, and any alpha under 1 mixes the
    // aggregate underneath toward a constant — a 0.55 fill measured 1.9 lower
    // mean |dL/dx| across the roadway, i.e. the seam was bought with the grain.
    // Multiply scales the grain instead of averaging it away.
    const darker = rnd() < 0.62;
    const amt = 0.16 + rnd() * 0.26;
    for (const [ox, oy] of [[0, 0], [-size, 0], [0, -size], [-size, -size]]) {
      patchCtx.save();
      patchCtx.beginPath();
      const x0 = px + ox, y0 = py + oy;
      // irregular quad, not a clean rectangle
      patchCtx.moveTo(x0 + rnd() * 12, y0 + rnd() * 12);
      patchCtx.lineTo(x0 + pw - rnd() * 14, y0 + rnd() * 10);
      patchCtx.lineTo(x0 + pw - rnd() * 8, y0 + ph - rnd() * 12);
      patchCtx.lineTo(x0 + rnd() * 14, y0 + ph - rnd() * 8);
      patchCtx.closePath();
      patchCtx.globalCompositeOperation = darker ? 'multiply' : 'lighter';
      patchCtx.fillStyle = darker
        ? rgb(255 * (1 - amt * 0.86), 255 * (1 - amt), 255 * (1 - amt * 1.12))
        : rgb(base * amt * 1.22, base * amt, base * amt * 0.80);
      patchCtx.fill();
      // the cut line round the trench, which is what actually reads at distance
      patchCtx.globalCompositeOperation = 'source-over';
      patchCtx.strokeStyle = rgb(base * 0.32, base * 0.30, base * 0.29, 0.85);
      patchCtx.lineWidth = 2.5 + rnd() * 3;
      patchCtx.stroke();
      patchCtx.restore();
    }
  }

  // --- crack sealant: the black tar snakes that make a road read as *used* ---
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 0; i < 34; i++) {
    const w = 3 + rnd() * 7;
    const x = rnd() * size, y = rnd() * size;
    const ang = rnd() * Math.PI * 2;
    const len = size * (0.15 + rnd() * 0.7);
    for (const [ox, oy] of [[0, 0], [size, 0], [-size, 0], [0, size], [0, -size]]) {
      ctx.strokeStyle = rgb(base * 0.30, base * 0.28, base * 0.28, 0.92);
      ctx.lineWidth = w;
      squiggle(ctx, mulberry(seed + i * 131), x + ox, y + oy, len, ang, 0.55);
    }
  }

  // --- oil and stain ---------------------------------------------------------
  for (let i = 0; i < 16; i++) {
    const x = rnd() * size, y = rnd() * size;
    const r = size * (0.01 + rnd() * 0.05);
    const g2 = ctx.createRadialGradient(x, y, 0, x, y, r);
    const dark = rnd() < 0.62;
    g2.addColorStop(0, dark
      ? rgb(base * 0.30, base * 0.28, base * 0.28, 0.5)
      : rgb(base * 1.55, base * 1.50, base * 1.42, 0.20));
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // Roughness / normal are derived AFTER the paint pass so the tar lines are
  // also the glossy lines, which is what actually happens on a road.
  const painted = ctx.getImageData(0, 0, size, size).data;
  for (let k = 0; k < size * size; k++) {
    const lum = painted[k * 4] / 255;
    // Dark stuff (tar, oil) is smoother; bright aggregate is rougher. Measured
    // RELATIVE to the base — an absolute luminance term silently glosses the
    // whole road the moment the base is darkened, which is how a 0.94 map ends
    // up shipping at 0.37.
    const rel = Math.max(0.4, Math.min(1.6, lum / (base / 255)));
    rough[k] = Math.max(0.28, Math.min(1, rough[k] * (0.74 + 0.26 * rel)));
    height[k] = height[k] * 0.82 + lum * 0.18;
  }

  return {
    albedo: c,
    roughness: grayFromField(rough, size, 0, 1),
    normal: normalFromHeight(height, size, (1 - wetness * 0.5) * 1.9),
  };
}

/**
 * The near-field aggregate layer.
 *
 * The albedo above tiles over ~11 m so its repave patches and tar snakes stay
 * the right size. At 1024 px that is 93 texels/m, and a metre of near-field
 * roadway spans 250-300 screen pixels — so its own 5 cm grain arrives on screen
 * magnified 3x, as mush. This canvas carries ONLY the aggregate, so it can tile
 * every couple of metres (where 5 cm stones land at roughly one texel per pixel)
 * without any repeating landmark to give the tiling away. It is a multiplier
 * about 0.5, not a colour: 0.5 = leave the albedo alone.
 *
 * @param {number} metres  world size of one tile — sets the stone size
 */
export function asphaltDetailCanvas(size, seed, metres = 2.0, stone = 0.013, dither = 0.38) {
  // `stone` is the world size of one grain. Reference 01 at 4x magnification is
  // a dense field of grains about 1.5 cm across — not 5 cm cobbles: at 275
  // screen px per near-field metre a 5 cm stone spans 14 px and the surface
  // measures a flat 3 mean |dL/dx|, where the reference measures 8-9.
  //
  // Amplitude alone cannot close that gap: smoothed value noise puts its energy
  // at the CELL scale, and once a cell is three pixels wide, doubling its
  // contrast buys very little gradient. So the field is deliberately two-part —
  // clumps at the grain scale, plus a per-texel term that carries the sand-sized
  // sparkle at exactly one texel, which is where |dL/dx| actually lives.
  //
  // NOTE for whoever tunes motion: `dither` is single-texel energy, so it will
  // crawl slightly under camera movement the way real film grain does. It is
  // also most of the near-field |dL/dx| — drop it and the road goes back to
  // measuring 3 against the reference's 8.
  const cells = Math.max(8, Math.round(metres / stone));
  const f = noiseField(size, cells, 2, seed + 61, 0.5);
  const rnd = mulberry(seed + 77);
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let k = 0; k < size * size; k++) {
    // S-curve first: value noise is far too Gaussian to read as crushed stone.
    const t0 = f[k];
    const t = t0 < 0.5 ? 0.5 * Math.pow(t0 * 2, 1.7) : 1 - 0.5 * Math.pow((1 - t0) * 2, 1.7);
    // Asphalt is a dark bitumen matrix with a minority of pale stones catching
    // the light — not a symmetric wobble. Skew the top end.
    let v = (t - 0.5) * 1.55;
    if (t > 0.70) v += (t - 0.70) * 2.6;
    v += (rnd() - 0.5) * dither;
    const g = Math.max(0, Math.min(1, 0.5 + v));
    const o = k * 4;
    d[o] = d[o + 1] = d[o + 2] = g * 255;
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/* --------------------------------------------------------------- concrete -- */

/**
 * Sidewalk concrete: scored into panels by expansion joints, aggregate float
 * finish, staining along the building line and dark grime in the joints.
 * The texture covers `metres` square so joints line up across separate meshes.
 */
export function concreteCanvases(size, seed, wetness, metres = 4.2, jointsPerSide = 3) {
  const rnd = mulberry(seed);
  const grain = noiseField(size, 96, 3, seed + 11);
  const blotch = noiseField(size, 5, 4, seed + 12);
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const base = 150 - wetness * 30;
  const height = new Float32Array(size * size);
  const rough = new Float32Array(size * size);
  for (let k = 0; k < size * size; k++) {
    const g = grain[k], b = blotch[k];
    const v = base + (b - 0.5) * 17 + (g - 0.5) * 11;
    const o = k * 4;
    d[o] = v * 1.03 + 2; d[o + 1] = v; d[o + 2] = v * 0.94 - 1;
    d[o + 3] = 255;
    height[k] = g * 0.6 + b * 0.4;
    // Same rule as the asphalt: a blanket roughness drop with wetness turns the
    // whole slab into one broad sky-fed specular lobe. Wet concrete is still
    // concrete everywhere the water is not actually standing.
    rough[k] = 0.92 + (g - 0.5) * 0.09;
  }
  ctx.putImageData(img, 0, 0);

  // stains, gum, damp patches
  for (let i = 0; i < 26; i++) {
    const x = rnd() * size, y = rnd() * size;
    const r = size * (0.006 + rnd() * 0.045);
    const g2 = ctx.createRadialGradient(x, y, 0, x, y, r);
    g2.addColorStop(0, `rgba(${70 + rnd() * 40 | 0},${68 + rnd() * 38 | 0},${64 + rnd() * 36 | 0},${0.12 + rnd() * 0.24})`);
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // expansion joints — the thing that makes concrete read as sidewalk
  const step = size / jointsPerSide;
  ctx.lineCap = 'butt';
  for (let n = 0; n < jointsPerSide; n++) {
    const p = Math.round(n * step) + 0.5;
    for (const horiz of [true, false]) {
      ctx.strokeStyle = 'rgba(58,56,53,0.72)';
      ctx.lineWidth = Math.max(2, size / 340);
      ctx.beginPath();
      if (horiz) { ctx.moveTo(0, p); ctx.lineTo(size, p); }
      else { ctx.moveTo(p, 0); ctx.lineTo(p, size); }
      ctx.stroke();
      // the slight lip either side of a trowelled joint
      ctx.strokeStyle = 'rgba(214,210,202,0.30)';
      ctx.lineWidth = Math.max(1, size / 620);
      ctx.beginPath();
      if (horiz) { ctx.moveTo(0, p - 2.5); ctx.lineTo(size, p - 2.5); }
      else { ctx.moveTo(p - 2.5, 0); ctx.lineTo(p - 2.5, size); }
      ctx.stroke();
    }
  }

  const painted = ctx.getImageData(0, 0, size, size).data;
  for (let k = 0; k < size * size; k++) {
    const lum = painted[k * 4] / 255;
    height[k] = height[k] * 0.5 + lum * 0.5;
    const rel = Math.max(0.4, Math.min(1.5, lum / (base / 255)));
    rough[k] = Math.max(0.45, Math.min(1, rough[k] * (0.80 + 0.20 * rel)));
  }
  return {
    albedo: c,
    roughness: grayFromField(rough, size, 0, 1),
    normal: normalFromHeight(height, size, (1 - wetness * 0.4) * 1.7),
    metres,
  };
}

/* ------------------------------------------------------------------ paint -- */

/**
 * Road paint as an alpha mask. Fresh thermoplastic is opaque; a line that cars
 * have driven over for six years is scuffed to maybe half coverage, and that
 * erosion is most of what sells a road as real rather than decal-stamped.
 *
 * @param {number} wear 0 = crisp new paint, 1 = nearly gone
 */
export function paintCanvas(size, seed, wear) {
  const rnd = mulberry(seed);
  const n = noiseField(size, 22, 4, seed + 5);
  const fine = noiseField(size, 90, 2, seed + 6);
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let k = 0; k < size * size; k++) {
    const t = n[k] * 0.68 + fine[k] * 0.32;
    // wear eats the mask from the low side; a little dirt tints what is left
    let a = (t - wear * 0.85) / Math.max(0.08, 1 - wear * 0.85);
    a = Math.max(0, Math.min(1, a * 2.1));
    const grime = 1 - fine[k] * 0.30;
    const o = k * 4;
    d[o] = 255 * grime; d[o + 1] = 253 * grime; d[o + 2] = 246 * grime;
    d[o + 3] = a * 255;
  }
  ctx.putImageData(img, 0, 0);
  // gouges from tyres crossing the line
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 40 * wear + 6; i++) {
    const x = rnd() * size, y = rnd() * size;
    const w = size * (0.02 + rnd() * 0.16), h = size * (0.01 + rnd() * 0.09);
    ctx.fillStyle = `rgba(0,0,0,${0.25 + rnd() * 0.6})`;
    ctx.beginPath();
    ctx.ellipse(x, y, w, h, rnd() * 3.14, 0, 6.29);
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  return c;
}

/* --------------------------------------------------------- big-scale mask -- */

/**
 * The low-frequency layer: where the road is a slightly different tone because
 * it was repaved in 2011, and where the water is actually standing. Repeats
 * over tens of metres, so it breaks up the detail texture's tiling.
 *   R = puddle (1 = standing water)   G = tonal variation   B = wheel polish
 */
export function macroMaskCanvas(size, seed, metres = 76, puddleMetres = 26) {
  const rnd = mulberry(seed + 99);
  // R is sampled at its OWN, much smaller repeat (see PUDDLE_M in the module):
  // reference 07's pools are 2-8 m across with a rim under 20 cm, and a 76 m
  // tile with five cells gives 15 m blobs whose rims are metres wide — which is
  // exactly how wetness degenerates into ground fog. Size the cells off the
  // repeat the shader will actually use, and leave the field SMOOTH so the
  // shader can cut the rim as tight as the texel grid allows.
  const puddle = noiseField(size, Math.max(4, Math.round(puddleMetres / 3)), 4, seed + 21);
  const tone = noiseField(size, 3, 3, seed + 22);
  const polish = noiseField(size, 9, 3, seed + 23);
  // Remap the puddle field so its 78th percentile lands exactly on 0.5. The
  // shader then thresholds at 0.5 and gets ~22% standing water regardless of
  // how the octave sum happened to distribute.
  {
    const sorted = Float32Array.from(puddle).sort();
    const pick = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))))];
    const lo = pick(0.02), mid = pick(0.78), hi = pick(0.995);
    for (let k = 0; k < puddle.length; k++) {
      const v = puddle[k];
      puddle[k] = v <= mid
        ? 0.5 * (v - lo) / Math.max(1e-4, mid - lo)
        : 0.5 + 0.5 * (v - mid) / Math.max(1e-4, hi - mid);
    }
  }
  // Reference 07's realism is 10-30 m tonal REGIONS with visible edges, left by
  // trenching and repaving — not smooth noise. Stamp those first, on their own
  // canvas, then fold the result into the tone channel.
  const tc = makeCanvas(size);
  const tg = tc.getContext('2d');
  tg.fillStyle = '#808080';
  tg.fillRect(0, 0, size, size);
  const px = size / metres;
  for (let i = 0; i < 11; i++) {
    const x = rnd() * size, y = rnd() * size;
    const w = px * (6 + rnd() * 26), h = px * (4 + rnd() * 20);
    const v = 128 + (rnd() < 0.5 ? -1 : 1) * (16 + rnd() * 44);
    const j = () => (rnd() - 0.5) * px * 2.4;
    const corners = [[j(), j()], [w + j(), j()], [w + j(), h + j()], [j(), h + j()]];
    for (const [ox, oy] of [[0, 0], [-size, 0], [size, 0], [0, -size], [0, size], [-size, -size]]) {
      tg.beginPath();
      tg.moveTo(x + ox + corners[0][0], y + oy + corners[0][1]);
      for (let q = 1; q < 4; q++) tg.lineTo(x + ox + corners[q][0], y + oy + corners[q][1]);
      tg.closePath();
      tg.fillStyle = `rgb(${v | 0},${v | 0},${v | 0})`;
      tg.fill();
      tg.strokeStyle = 'rgba(70,70,70,0.85)';
      tg.lineWidth = Math.max(1, px * 0.09);
      tg.stroke();
    }
  }
  const stamped = tg.getImageData(0, 0, size, size).data;

  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let k = 0; k < size * size; k++) {
    // R stays the raw (percentile-normalised) depth field. The pool edge is cut
    // in the shader, where it can be one texel wide instead of one cell wide.
    const o = k * 4;
    d[o] = Math.max(0, Math.min(255, puddle[k] * 255));
    d[o + 1] = Math.max(0, Math.min(255, stamped[o] + (tone[k] - 0.5) * 44));
    d[o + 2] = polish[k] * 255;
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}

/* ----------------------------------------------------------------- ground -- */

/** Hillside ground between and beyond the blocks: dry grass, dirt, scrub. */
export function groundCanvases(size, seed) {
  const n = noiseField(size, 8, 4, seed + 31);
  const f = noiseField(size, 48, 3, seed + 32);
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  const dry = [126, 118, 92];
  const green = [78, 88, 62];
  const dirt = [104, 92, 76];
  for (let k = 0; k < size * size; k++) {
    const t = n[k], g = f[k];
    const a = t < 0.45 ? dirt : t < 0.68 ? dry : green;
    const b = t < 0.45 ? dry : t < 0.68 ? green : dry;
    const m = (t % 0.23) / 0.23;
    const o = k * 4;
    const j = (g - 0.5) * 26;
    d[o] = a[0] + (b[0] - a[0]) * m + j;
    d[o + 1] = a[1] + (b[1] - a[1]) * m + j;
    d[o + 2] = a[2] + (b[2] - a[2]) * m + j;
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { albedo: c, normal: normalFromHeight(f, size, 1.1) };
}

/* ------------------------------------------------------------------ water -- */

/** Bay chop, as a tiling normal map. Two crossed wave trains plus fine ripple. */
export function waterNormalCanvas(size, seed) {
  const h = new Float32Array(size * size);
  const fine = noiseField(size, 26, 3, seed + 41);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * Math.PI * 2, v = (y / size) * Math.PI * 2;
      h[y * size + x] =
        0.42 * Math.sin(u * 3 + v * 1) +
        0.30 * Math.sin(u * 1 - v * 4 + 1.7) +
        0.18 * Math.sin(u * 7 + v * 5 + 0.4) +
        0.5 * fine[y * size + x];
    }
  }
  return normalFromHeight(h, size, 2.4);
}

/* -------------------------------------------------------------- markings --- */

/** A lane arrow (straight, or straight+right) drawn white-on-transparent. */
export function arrowCanvas(size, kind = 'straight') {
  const c = makeCanvas(size, size * 2);
  const ctx = c.getContext('2d');
  const W = size, H = size * 2;
  ctx.fillStyle = 'rgba(248,246,238,1)';
  const shaftW = W * 0.16;
  ctx.beginPath();
  ctx.rect(W / 2 - shaftW / 2, H * 0.32, shaftW, H * 0.56);
  ctx.fill();
  ctx.beginPath();
  ctx.moveTo(W / 2, H * 0.08);
  ctx.lineTo(W / 2 + W * 0.22, H * 0.38);
  ctx.lineTo(W / 2 - W * 0.22, H * 0.38);
  ctx.closePath();
  ctx.fill();
  if (kind === 'right' || kind === 'left') {
    const s = kind === 'right' ? 1 : -1;
    ctx.beginPath();
    ctx.rect(W / 2 - shaftW / 2, H * 0.52, s * W * 0.28, shaftW);
    ctx.fill();
    ctx.beginPath();
    ctx.moveTo(W / 2 + s * W * 0.40, H * 0.52 + shaftW / 2);
    ctx.lineTo(W / 2 + s * W * 0.24, H * 0.52 - shaftW * 0.7);
    ctx.lineTo(W / 2 + s * W * 0.24, H * 0.52 + shaftW * 1.7);
    ctx.closePath();
    ctx.fill();
  }
  // wear: knock holes out of it
  const rnd = mulberry(kind.length * 977 + size);
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < 90; i++) {
    ctx.fillStyle = `rgba(0,0,0,${0.15 + rnd() * 0.5})`;
    ctx.beginPath();
    ctx.ellipse(rnd() * W, rnd() * H, W * 0.02 + rnd() * W * 0.06, W * 0.015 + rnd() * W * 0.05, rnd() * 3, 0, 6.29);
    ctx.fill();
  }
  ctx.globalCompositeOperation = 'source-over';
  return c;
}

/** Steel: rail heads polished by wheels, web and slot dark with grease. */
export function railCanvas(size, seed) {
  const n = noiseField(size, 30, 3, seed + 51);
  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;
  for (let k = 0; k < size * size; k++) {
    const v = 128 + (n[k] - 0.5) * 70;
    const o = k * 4;
    d[o] = v; d[o + 1] = v * 0.98; d[o + 2] = v * 0.94;
    d[o + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return c;
}
