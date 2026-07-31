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

/**
 * Re-centre a noise field to zero mean and UNIT standard deviation.
 *
 * `noiseField` sums octaves and divides by the amplitude sum, so its output is
 * nominally [0,1] but its actual SD is about 0.12 — a three-octave field never
 * goes near either end. That means `(field[k] - 0.5) * 30` is not an amplitude
 * of 30, it is an amplitude of about 3.6, and stacking four such bands and
 * expecting them to read is how a road ends up with "essentially zero
 * low-frequency structure" despite four low-frequency layers being present in
 * the code. Multiply THIS by a number and the number is the SD in luma codes.
 */
function centered(field) {
  let m = 0;
  for (let k = 0; k < field.length; k++) m += field[k];
  m /= field.length;
  let v = 0;
  for (let k = 0; k < field.length; k++) v += (field[k] - m) ** 2;
  const sd = Math.sqrt(v / field.length) || 1;
  const out = new Float32Array(field.length);
  for (let k = 0; k < field.length; k++) out[k] = (field[k] - m) / sd;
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
 * Worn city asphalt.
 *
 * MEASURED, not guessed. Sampling matched 25x25 px cells of pure roadway (the
 * rects were cut against a `?ts=maskroad` emissive mask, so they are provably
 * asphalt and nothing else) in reference plates 01, 04 and 07 against ours:
 *
 *                         lum   R-B   sat   hp   hp/lum   lf   lf/lum
 *   plate 01 near-field  49.5  29.7  0.45  22.6   0.456   8.3   0.167
 *   plate 04 near-field  45.1  18.2  0.33  11.5   0.256  13.3   0.295
 *   ours, round 3        69.9  92.3  0.84  37.2   0.532  18.3   0.261  (shadowed)
 *   ours, round 3 chase  34.6  17.7  0.37  17.9   0.517   4.6   0.133
 *
 * `hp` is per-pixel grain (mean |Laplacian| of luminance); `lf` is the SD of
 * 25 px cell means, i.e. everything COARSER than a pixel. Read those two
 * columns together and the whole problem is one sentence: our relative grain
 * was double the plate's and our low-frequency structure was a third of it.
 * The plate is a surface with things ON it; ours was uniform noise.
 *
 * So this canvas carries only structure, in four named world-scale bands plus
 * paint-pass features, and NO per-texel sparkle — the aggregate now lives
 * entirely in `asphaltDetailCanvas`, which can be faded out with distance.
 * That separation is the point: it is the only way grain can attenuate at
 * range while the structure it sits in does not.
 *
 * The other half of the fix is chroma. Round 3 shipped a texture at R/B 1.88
 * under a material tint at 1.105 — a combined 2.08, which the sky module's
 * 1.19x saturation grade then drove to a rendered R-B of 92 against the
 * plate's 30, crushing blue to nearly zero. Bitumen is a near-neutral dark
 * grey; the plates only look warm because the light is. Tint the texture just
 * enough that a sky-dome-lit road does not render blue, and no more.
 *
 * @param {number} size     texture resolution
 * @param {number} seed
 * @param {number} wetness  0..1 — deepens albedo, as water does
 * @param {number} metres   world size of one tile; sets every feature's scale
 */
export function asphaltCanvases(size, seed, wetness, metres = 24) {
  const rnd = mulberry(seed);
  const px = size / metres;                       // texels per metre
  const M = (m) => m * px;                        // metres -> texels
  // Cell counts are derived from a world size, so every band below can be
  // checked against the plate in metres instead of against a number of cells
  // that means nothing without knowing the tile.
  const cells = (m) => Math.max(2, Math.round(metres / m));

  // The four structural bands. `mottle` is the smallest thing this canvas is
  // allowed to carry: at 24 m / 1024 px it is 9 texels across, which is ~55
  // screen px in the near field and ~3 px at 40 m — structure at every range,
  // never a pixel-scale flicker.
  const mottleF = noiseField(size, cells(0.30), 2, seed + 4);  // aggregate batches
  const patchyF = noiseField(size, cells(0.9), 3, seed + 1);   // barrow-scale mottling
  const mesoF = noiseField(size, cells(3.2), 3, seed + 3);     // lane-width tonal drift
  const broadF = noiseField(size, cells(9.0), 3, seed + 2);    // whole-carriageway blotches
  const mottle = centered(mottleF);
  const patchy = centered(patchyF);
  const meso = centered(mesoF);
  const broad = centered(broadF);

  const c = makeCanvas(size);
  const ctx = c.getContext('2d');
  const img = ctx.createImageData(size, size);
  const d = img.data;

  // Level. Plate 01's sunlit asphalt is luma 49-59 and plate 04's is 45-55,
  // against sidewalk concrete at 130+. Asphalt is the darkest large surface in
  // the frame and must have no chance of drifting into the kerb's band.
  //
  // Wetness must never LIGHTEN the base: a water film drops diffuse albedo,
  // and every bit of brightness a wet road gains is specular and belongs to
  // the puddle mask and the mirror.
  const base = 52 - wetness * 2;
  const rough = new Float32Array(size * size);
  const height = new Float32Array(size * size);

  for (let k = 0; k < size * size; k++) {
    // These are standard deviations in luma codes, not ranges — see `centered`.
    // Summed in quadrature they are an SD of ~13 on a base of 49, i.e. 27% of
    // the mean, which is where plates 01 and 04 sit when their near-field
    // asphalt is measured in 25 px cells (lf/lum 0.17 and 0.30). Round 3
    // measured 0.13 with no shadow help at all.
    const v = base
      + broad[k] * 11.0
      + meso[k] * 9.5
      + patchy[k] * 8.5
      + mottle[k] * 6.0;
    const o = k * 4;
    // Neutral, with a whisper of warmth and no more. The size of that whisper
    // was settled by experiment, not taste: `?ts=greyroad` paints the roadway
    // a perfectly neutral 0x3a3a3a and shoots it, and under onfoot-day's sun
    // that neutral surface still measures R-B 57 at luma 67, R-B 28 at luma
    // 47, R-B 13 at luma 25 — a clean R-B ~= 0.6 x luma. Plate 01's asphalt
    // sits at luma 49.5 / R-B 29.7, which is 0.60. The light in this engine is
    // already exactly as warm as the plate's. Every degree of warmth the
    // material added on top of it was double-counted, and the only reason our
    // road was brown is that it was also too BRIGHT: at luma 74 even a neutral
    // road renders at R-B 44. Get the level right and the hue follows.
    d[o] = d[o + 1] = d[o + 2] = v;
    d[o + 3] = 255;
    // DRY asphalt is matte, and stays matte when it rains. A blanket roughness
    // drop with wetness turns the whole roadway into one broad specular lobe
    // fed by the sky: with a black albedo and this map at 0.37 the roadway
    // still measured luma 77, versus 27 at roughness 1 — four fifths of the
    // "wet road" was structureless sheen with no reflected content in it.
    // Water gloss belongs to the puddle mask, which is hard-rimmed and covers
    // a fifth of the surface, not to every square metre at once.
    rough[k] = 0.95 + mottle[k] * 0.022 + broad[k] * 0.016;
    height[k] = 0.5 + mottle[k] * 0.14 + patchy[k] * 0.11;
  }
  ctx.putImageData(img, 0, 0);

  // --- repave patches: rectangles of a different batch of asphalt -----------
  // Straight-edged, because a saw cut is straight. Plate 07 is the clearest:
  // two neighbouring strips of roadway differing by 20-30 luma with a single
  // hard line between them. That line is most of what says "road" rather than
  // "ground plane with a texture on it", and it survives to any distance a
  // grain never does.
  //
  // MULTIPLY / LIGHTER, never a translucent flat fill. An absolute tone
  // collapses into a whisper the moment the base is darkened, and any alpha
  // under 1 mixes what is underneath toward a constant — a 0.55 fill measured
  // 1.9 lower mean |dL/dx| across the roadway, i.e. the seam was bought with
  // the structure. Multiply scales what is there instead of averaging it away.
  for (let i = 0; i < 7; i++) {
    const pxc = rnd() * size, pyc = rnd() * size;
    const pw = M(2.4 + rnd() * 9), ph = M(1.6 + rnd() * 7);
    const darker = rnd() < 0.62;
    const amt = 0.22 + rnd() * 0.30;
    const cut = rnd() < 0.6;                      // not every patch is saw-cut
    const skew = (rnd() - 0.5) * M(0.5);          // saw cuts are straight, not square
    for (const [ox, oy] of [[0, 0], [-size, 0], [0, -size], [-size, -size]]) {
      ctx.save();
      ctx.beginPath();
      const x0 = pxc + ox, y0 = pyc + oy;
      ctx.moveTo(x0, y0);
      ctx.lineTo(x0 + pw, y0 + skew);
      ctx.lineTo(x0 + pw + skew, y0 + ph);
      ctx.lineTo(x0 - skew, y0 + ph - skew);
      ctx.closePath();
      ctx.globalCompositeOperation = darker ? 'multiply' : 'lighter';
      ctx.fillStyle = darker
        ? rgb(255 * (1 - amt * 0.97), 255 * (1 - amt), 255 * (1 - amt * 1.03))
        : rgb(base * amt * 1.02, base * amt, base * amt * 0.98);
      ctx.fill();
      // The cut line round the trench, which is what actually reads at range —
      // but only where there was a saw. Outlining every patch is what turns a
      // repave map into a sheet of wireframe boxes.
      if (cut) {
        ctx.globalCompositeOperation = 'source-over';
        ctx.strokeStyle = rgb(base * 0.34, base * 0.32, base * 0.31, 0.55 + rnd() * 0.35);
        ctx.lineWidth = Math.max(1.0, M(0.035 + rnd() * 0.03));
        ctx.stroke();
      }
      ctx.restore();
    }
  }

  // --- paving-lane joints: the long straight seams between screed passes ----
  // A paver lays 3-4 m at a time, so a city street carries a joint every few
  // metres running dead straight down its length. Nothing else in the texture
  // is straight over tens of metres, which is exactly why it reads.
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  for (let i = 0; i < 3; i++) {
    const along = rnd() < 0.5;
    const at = rnd() * size;
    const drift = (rnd() - 0.5) * M(0.35);
    ctx.strokeStyle = rgb(base * 0.36, base * 0.34, base * 0.33, 0.55 + rnd() * 0.3);
    ctx.lineWidth = Math.max(1.2, M(0.035 + rnd() * 0.03));
    for (const off of [0, size, -size]) {
      ctx.beginPath();
      if (along) { ctx.moveTo(0, at + off); ctx.lineTo(size, at + off + drift); }
      else { ctx.moveTo(at + off, 0); ctx.lineTo(at + off + drift, size); }
      ctx.stroke();
    }
  }

  // --- crack sealant: the black tar snakes that make a road read as *used* ---
  // 18 over a 576 m² tile is one per 32 m², which is about what plate 01's
  // near field carries. Round 3 ran 34 over 121 m² — ten times the density,
  // which stops being structure and becomes another kind of noise.
  for (let i = 0; i < 18; i++) {
    const w = Math.max(1.2, M(0.035 + rnd() * 0.075));
    const x = rnd() * size, y = rnd() * size;
    const ang = rnd() * Math.PI * 2;
    const len = M(3 + rnd() * 16);
    for (const [ox, oy] of [[0, 0], [size, 0], [-size, 0], [0, size], [0, -size]]) {
      ctx.strokeStyle = rgb(base * 0.28, base * 0.26, base * 0.26, 0.9);
      ctx.lineWidth = w;
      squiggle(ctx, mulberry(seed + i * 131), x + ox, y + oy, len, ang, 0.5, M(0.45));
    }
  }

  // --- oil and stain ---------------------------------------------------------
  for (let i = 0; i < 20; i++) {
    const x = rnd() * size, y = rnd() * size;
    const r = M(0.4 + rnd() * 2.4);
    const g2 = ctx.createRadialGradient(x, y, 0, x, y, r);
    const dark = rnd() < 0.65;
    g2.addColorStop(0, dark
      ? rgb(base * 0.34, base * 0.32, base * 0.32, 0.45)
      : rgb(base * 1.45, base * 1.42, base * 1.38, 0.18));
    g2.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = g2;
    ctx.fillRect(x - r, y - r, r * 2, r * 2);
  }

  // Roughness / normal are derived AFTER the paint pass so the tar lines are
  // also the glossy lines, which is what actually happens on a road.
  const painted = ctx.getImageData(0, 0, size, size).data;
  for (let k = 0; k < size * size; k++) {
    const lum = painted[k * 4] / 255;
    // Dark stuff (tar, oil) is smoother. Measured RELATIVE to the base — an
    // absolute luminance term silently glosses the whole road the moment the
    // base is darkened, which is how a 0.94 map ends up shipping at 0.37.
    const rel = Math.max(0.4, Math.min(1.6, lum / (base / 255)));
    rough[k] = Math.max(0.30, Math.min(1, rough[k] * (0.74 + 0.26 * rel)));
    height[k] = height[k] * 0.82 + lum * 0.18;
  }

  return {
    albedo: c,
    roughness: grayFromField(rough, size, 0, 1),
    normal: normalFromHeight(height, size, (1 - wetness * 0.5) * 1.6),
    metres,
  };
}

/**
 * The near-field aggregate layer — and the ONLY layer allowed to carry
 * pixel-scale energy.
 *
 * The albedo above tiles over 24 m and is deliberately free of per-texel
 * sparkle, so everything the player reads as "grain" arrives from here. That
 * matters because this is the layer the shader can fade with distance, and
 * grain that does not fade with distance is what a critic calls sandpaper:
 * measured, plate 01 falls from |Laplacian| 22.6 near-field to 12.6 mid, a
 * ratio of 0.56, where round 3 held 37.2 -> 25.5, a ratio of 0.69.
 *
 * Two mechanisms were keeping it alive at range, and both are fixed outside
 * this function: the texture shipped with anisotropy 16, which exists
 * precisely to stop the mip chain averaging a texture away along the
 * compressed axis — on a grazing ground plane that is the mid-distance road —
 * and the shader's fade ran [30, 85] m, i.e. it did nothing anywhere the
 * complaint was about. See the module for both.
 *
 * It is a multiplier about 0.5, not a colour: 0.5 = leave the albedo alone.
 *
 * @param {number} metres  world size of one tile — sets the stone size
 */
export function asphaltDetailCanvas(size, seed, metres = 2.0, stone = 0.013, dither = 0.16) {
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
  // `dither` is that single-texel term. It was 0.38, which is a third of the
  // reason a metre of road looked like salt and pepper rather than like a
  // surface; it is the first thing the mip chain destroys, so it also has to
  // be small enough that losing it at 15 m does not visibly change the road.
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
    let v = (t - 0.5) * 1.40;
    if (t > 0.70) v += (t - 0.70) * 1.9;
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
  // The sidewalk's job in this piece is to be the bright foil the asphalt is
  // read against, and that job is a RATIO, not a level. Plates 01 and 07 put
  // lit concrete at a median 2.3-2.6x the asphalt beside it; at base 150 ours
  // measured 1.9x, which is the same complaint as "the road is too bright"
  // arriving from the other side of the kerb.
  const base = 164 - wetness * 30;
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
