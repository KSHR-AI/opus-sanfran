/**
 * 20-sky-atmosphere / palette
 *
 * The sky is authored in TARGET SCREEN COLOURS — the hexes you would eyedrop out
 * of the reference screenshots — and converted back through an inverse of the
 * exact ACES curve three.js uses. Authoring in pre-tonemap linear radiance by
 * hand is guesswork; authoring in "what pixel do I want" is checkable against
 * the bar with a colour picker.
 */

/* ------------------------------------------------------------ colour maths -- */

export function srgbToLinear(c) {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

export function linearToSrgb(c) {
  return c < 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 0.41666) - 0.055;
}

export function hexToLinear(hex) {
  const h = typeof hex === 'string' ? parseInt(hex.replace('#', ''), 16) : hex;
  return [
    srgbToLinear(((h >> 16) & 255) / 255),
    srgbToLinear(((h >> 8) & 255) / 255),
    srgbToLinear((h & 255) / 255),
  ];
}

/** three.js ACESFilmicToneMapping, verbatim, in JS. */
export function acesFilmic(rgb, exposure = 1) {
  const s = exposure / 0.6;
  let r = rgb[0] * s, g = rgb[1] * s, b = rgb[2] * s;
  // ACESInputMat (column-major in GLSL -> rows here)
  let x = 0.59719 * r + 0.35458 * g + 0.04823 * b;
  let y = 0.07600 * r + 0.90834 * g + 0.01566 * b;
  let z = 0.02840 * r + 0.13383 * g + 0.83777 * b;
  const fit = (v) => {
    const a = v * (v + 0.0245786) - 0.000090537;
    const d = v * (0.983729 * v + 0.4329510) + 0.238081;
    return a / d;
  };
  x = fit(x); y = fit(y); z = fit(z);
  // ACESOutputMat
  r = 1.60475 * x - 0.53108 * y - 0.07367 * z;
  g = -0.10208 * x + 1.10813 * y - 0.00605 * z;
  b = -0.00327 * x - 0.07276 * y + 1.07602 * z;
  const cl = (v) => Math.min(1, Math.max(0, v));
  return [cl(r), cl(g), cl(b)];
}

/**
 * Solve for the linear radiance that ACES + this exposure maps to `target`
 * (a display-linear colour). Damped fixed-point; the ACES matrices couple the
 * channels slightly, so a closed form would be a lie anyway.
 */
export function inverseAces(target, exposure = 1) {
  const t = target.map((v) => Math.min(0.965, Math.max(0, v)));
  const x = t.slice();
  for (let i = 0; i < 48; i++) {
    const y = acesFilmic(x, exposure);
    for (let c = 0; c < 3; c++) {
      if (t[c] <= 1e-5) { x[c] = 0; continue; }
      x[c] = Math.max(1e-6, x[c] * Math.pow(t[c] / Math.max(y[c], 1e-6), 0.62));
    }
  }
  return x.map((v) => Math.min(24, v));
}

/** "I want this hex on screen" -> the linear radiance that produces it. */
export function radianceForScreen(hex, exposure = 1) {
  return inverseAces(hexToLinear(hex), exposure);
}

const lerp = (a, b, t) => a + (b - a) * t;
const mixArr = (a, b, t) => a.map((v, i) => lerp(v, b[i], t));
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

/* ------------------------------------------------------------------ looks -- */

/**
 * Anchors by sun elevation. Colours are TARGET SCREEN hexes; the numeric shape
 * parameters are pre-tonemap and interpolate linearly between anchors.
 */
const LOOKS = [
  {
    el: -9,
    zenith: '#0d1730', horizon: '#262834', hot: '#4b2614', ground: '#100c0d',
    glow: '#ff6420', haze: '#3d2e2c',
    gradExp: 2.6, bandExp: 0.34, tightExp: 90, azExp: 1.0,
    tightStr: 0.10, mieStr: 0.020, mieG: 0.86, bandFloor: 0.68,
    disc: 0.0, hazeStr: 0.40, hazeH: 0.105, cloudCover: 0.10, cloudScale: 0.34,
    stars: 1.0,
  },
  {
    el: -1,
    zenith: '#1a2848', horizon: '#57484d', hot: '#8b5124', ground: '#1a1411',
    glow: '#ff7c28', haze: '#7a5a3e',
    gradExp: 2.6, bandExp: 0.38, tightExp: 110, azExp: 1.0,
    tightStr: 0.55, mieStr: 0.075, mieG: 0.86, bandFloor: 0.78,
    disc: 2.0, hazeStr: 0.34, hazeH: 0.095, cloudCover: 0.12, cloudScale: 0.34,
    stars: 0.35,
  },
  {
    el: 6,
    zenith: '#6f95bf', horizon: '#dfd6cb', hot: '#ffd7a2', ground: '#4a4034',
    glow: '#ffd6a4', haze: '#e2d5c4',
    gradExp: 2.2, bandExp: 0.62, tightExp: 620, azExp: 1.5,
    tightStr: 20.0, mieStr: 0.30, mieG: 0.90, bandFloor: 0.26,
    disc: 45.0, hazeStr: 0.30, hazeH: 0.078, cloudCover: 0.10, cloudScale: 0.30,
    stars: 0.0,
  },
  {
    el: 20,
    zenith: '#3f7cc0', horizon: '#a6c6e2', hot: '#d8dfe0', ground: '#6d655a',
    glow: '#ffe8c4', haze: '#d2dde4',
    gradExp: 3.2, bandExp: 0.20, tightExp: 800, azExp: 1.6,
    tightStr: 25.0, mieStr: 0.12, mieG: 0.90, bandFloor: 0.46,
    disc: 60.0, hazeStr: 0.26, hazeH: 0.070, cloudCover: 0.08, cloudScale: 0.30,
    stars: 0.0,
  },
  {
    el: 58,
    zenith: '#2d73c8', horizon: '#8ebae8', hot: '#bcd6ee', ground: '#807a70',
    glow: '#fff2dc', haze: '#d6e4f0',
    gradExp: 3.0, bandExp: 0.14, tightExp: 1100, azExp: 1.6,
    tightStr: 28.0, mieStr: 0.05, mieG: 0.90, bandFloor: 0.50,
    disc: 80.0, hazeStr: 0.20, hazeH: 0.065, cloudCover: 0.07, cloudScale: 0.30,
    stars: 0.0,
  },
];

/** Flat bright overcast — blended in by preset.overcast. */
const OVERCAST = {
  zenith: '#c1ccd6', horizon: '#dae0e6', hot: '#e6eaee', ground: '#767c84',
  glow: '#eef2f5', haze: '#e3e7eb',
  gradExp: 2.0, bandExp: 0.40, tightExp: 50, azExp: 1.4,
  tightStr: 0.30, mieStr: 0.15, mieG: 0.58, bandFloor: 0.8,
  disc: 0.5, hazeStr: 0.34, hazeH: 0.125, cloudCover: 0.5, cloudScale: 0.44,
  stars: 0.0,
};

const COLOUR_KEYS = ['zenith', 'horizon', 'hot', 'ground', 'glow', 'haze'];
const NUM_KEYS = [
  'gradExp', 'bandExp', 'tightExp', 'azExp', 'tightStr', 'mieStr', 'mieG',
  'bandFloor', 'disc', 'hazeStr', 'hazeH', 'cloudCover', 'cloudScale', 'stars',
];

function blendLooks(a, b, t) {
  const out = {};
  for (const k of COLOUR_KEYS) out[k] = mixArr(hexToLinear(a[k]), hexToLinear(b[k]), t);
  for (const k of NUM_KEYS) out[k] = lerp(a[k], b[k], t);
  return out;
}

function lookAtElevation(el) {
  if (el <= LOOKS[0].el) return blendLooks(LOOKS[0], LOOKS[0], 0);
  const last = LOOKS[LOOKS.length - 1];
  if (el >= last.el) return blendLooks(last, last, 0);
  for (let i = 0; i < LOOKS.length - 1; i++) {
    const a = LOOKS[i], b = LOOKS[i + 1];
    if (el >= a.el && el <= b.el) {
      // Smoothstep the blend so the horizon does not visibly hinge at anchors.
      const raw = (el - a.el) / (b.el - a.el);
      return blendLooks(a, b, raw * raw * (3 - 2 * raw));
    }
  }
  return blendLooks(last, last, 0);
}

/**
 * Everything the sky shader needs, derived from the host preset.
 * Colours come back as pre-tonemap LINEAR radiance triples.
 */
export function deriveSkyParams(preset) {
  const el = preset.sunElevation;
  const exposure = preset.exposure ?? 1;
  const overcast = clamp(preset.overcast ?? 0, 0, 1);

  const look = lookAtElevation(el);
  if (overcast > 0) {
    // Linear-space blending is brutally bright: a literal 15% blend toward a
    // white overcast dome turns a deep dusk zenith into pale grey. Curve it so
    // "a bit hazy" stays a bit hazy and only overcast:1 goes fully flat.
    const t = Math.pow(overcast, 1.7);
    const oc = {};
    for (const k of COLOUR_KEYS) oc[k] = hexToLinear(OVERCAST[k]);
    for (const k of NUM_KEYS) oc[k] = OVERCAST[k];
    for (const k of COLOUR_KEYS) look[k] = mixArr(look[k], oc[k], t);
    for (const k of NUM_KEYS) look[k] = lerp(look[k], oc[k], t);
  }

  // Screen-space authored colours -> radiance.
  const rad = {};
  for (const k of COLOUR_KEYS) rad[k] = inverseAces(look[k], exposure);

  // The glow colour is additive, not a target pixel value: normalise it to a
  // hue and let `tightStr` / `mieStr` carry the magnitude.
  const gmax = Math.max(rad.glow[0], rad.glow[1], rad.glow[2], 1e-4);
  const glowHue = rad.glow.map((v) => v / gmax);

  // Sun disc: warm as it drops, and extinguished as it reaches the horizon.
  const discWarm = clamp(1 - (el - 2) / 26, 0, 1);
  const discHue = mixArr([1.0, 0.97, 0.92], [1.0, 0.52, 0.22], discWarm * 0.95);
  const discVisible = clamp((el + 1.2) / 3.0, 0, 1);

  // How deep below the horizontal the dome fades to ground colour, in sin(el).
  // Twilight needs a wide fade so the aerial-perspective pass can still find the
  // sunset band along slightly-downhill sightlines (a street's vanishing point);
  // with the sun up it stays tight so a bright horizon cannot leak under the
  // horizontal and wash out the far end of the road. See sky-glsl `below`.
  const belowFade = 0.05 + 0.15 * clamp((6 - el) / 9, 0, 1);

  return {
    exposure,
    elevation: el,
    zenith: rad.zenith,
    horizon: rad.horizon,
    hot: rad.hot,
    ground: rad.ground,
    haze: rad.haze,
    glowHue,
    discCol: discHue.map((v) => v * look.disc),
    discVisible,
    belowFade,
    gradExp: look.gradExp,
    bandExp: look.bandExp,
    tightExp: look.tightExp,
    azExp: look.azExp,
    tightStr: look.tightStr,
    mieStr: look.mieStr,
    mieG: look.mieG,
    bandFloor: look.bandFloor,
    hazeStr: look.hazeStr,
    hazeH: look.hazeH,
    cloudCover: look.cloudCover,
    cloudScale: look.cloudScale,
    stars: look.stars,
    /** screen-space colours kept around for lights / fog tinting */
    screen: look,
  };
}
