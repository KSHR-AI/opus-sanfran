/**
 * 10-terrain-streets — the ground.
 *
 * Owns the San Francisco heightfield, the street grid draped over it, the bay,
 * and every road-surface material: worn asphalt with patch seams and tar lines,
 * lane paint and crosswalk wear, curbs (including SF's red no-parking curbs),
 * scored concrete sidewalks, and the inset cable-car track slots down the hero
 * street.
 *
 * It is also the wet-road piece. Reference 07 is a mirror-wet street that
 * reflects the buildings and the burning wrecks — so the reflection is
 * mesh-side (a planar mirror pass fed into the asphalt's own PBR shader, plus
 * puddle masks driving roughness and albedo), never a screen-space post pass:
 * the composer belongs to 20-sky-atmosphere.
 *
 * PUBLISHES  registry.set('terrain', { heightAt, laneAt, sidewalkPolys, roadNetwork, ... })
 * — four other pieces place geometry off this, so it is set before any geometry
 * is built and cannot be lost to a later failure.
 */

import * as F from '../lib/10-terrain-streets/field.js';
import * as T from '../lib/10-terrain-streets/textures.js';
import { Builder, strip, wall, rect, samples } from '../lib/10-terrain-streets/geo.js';
import { PlanarReflection, makeWetSurface } from '../lib/10-terrain-streets/reflection.js';

const PAINT_LIFT = 0.009;       // paint sits proud of the asphalt, as it does
// Metres covered by one asphalt texture tile. The roadway UV is world metres
// and `tex()` scales by 1/repeatM, so this number is the tile — it used to be
// applied TWICE (uv = x/11, repeat = 1/11), which put the tile at 121 m and
// 8.5 texels/m. Everything the albedo canvas called "5 cm aggregate" was
// landing on screen as 12 cm blobs, which is a large part of why the road read
// as gravel. 24 m at 1024 px is 42.7 texels/m: a 4 cm tar line is 1.7 texels.
const ASPHALT_M = 24;
const DETAIL_M = 2.0;           // metres covered by one aggregate tile (~1.3 cm grain)
const CONCRETE_M = F.SIDEWALK_W;
const MACRO_M = 76;             // the low-frequency repave-tone / polish layer
const PUDDLE_M = 26;            // pools are 2-8 m, so their mask cannot tile at 76

let S = null;                   // module state, shared with update()

/* ------------------------------------------------------------- geometry --- */

const roadY = (x, z, o, hr) => F.heightAt(x, z) - F.CROWN * (o / hr) * (o / hr);

/** Half-width of a polished wheel band, and the offset of its centre in a lane. */
const WHEEL_OFF = 0.82, WHEEL_HALF = 0.62;
/** Width of the dark grime band that collects against the kerb. */
const GUTTER_W = 1.5;

/**
 * Lane-space facts the world-space textures cannot know, packed into uv1:
 *   x = nearness to a wheel path (tyres polish two bands per lane, LIGHTER)
 *   y = nearness to the gutter   (grime and water collect against the kerb)
 *
 * Both are things the reference plates show and no amount of noise can invent,
 * because both are defined by where the KERB is, and a world-space texture has
 * never heard of a kerb.
 *
 * The gutter is a BAND, not a ramp. It was `(|o| - halfRoad*0.52) / (halfRoad*
 * 0.48)` — a gradient across nearly half the carriageway, which reads as the
 * road being darker at the edges than in the middle, not as a gutter. Plate 07
 * puts the dark strip inside about 1.5 m of the kerb face with the rest of the
 * lane unaffected.
 */
function roadUv(street, o) {
  let best = 9;
  for (const l of street.lanes) {
    best = Math.min(best, Math.abs(Math.abs(o - l.offset) - WHEEL_OFF));
  }
  const t = Math.max(0, Math.min(1, 1 - best / WHEEL_HALF));
  const g = Math.max(0, Math.min(1, 1 - (street.halfRoad - Math.abs(o)) / GUTTER_W));
  return [t * t * (3 - 2 * t), g * g * (3 - 2 * g)];
}

/**
 * Across-street sample offsets for a roadway ribbon.
 *
 * uv1 is interpolated between vertices, so a band narrower than the sample
 * step is smeared or missed entirely depending on where the samples land. The
 * wheel bands are 1.24 m wide and the gutter is 1.5 m; a uniform 1.15 m step
 * hit them by luck. Plant samples ON each band's centre and edges, and tight
 * to the kerb, then fill the gaps.
 */
function roadOffsets(street) {
  const hr = street.halfRoad;
  const out = new Set([-hr - 0.2, hr + 0.2]);
  for (let o = -hr; o <= hr + 1e-6; o += 1.15) out.add(Math.min(hr, o));
  for (const side of [-1, 1]) {
    for (const d of [0, GUTTER_W * 0.5, GUTTER_W]) out.add(side * (hr - d));
    for (const l of street.lanes) {
      for (const s of [-1, 1]) {
        const c = l.offset + s * WHEEL_OFF;
        if (Math.abs(c) > hr) continue;
        for (const d of [-WHEEL_HALF, 0, WHEEL_HALF]) {
          const v = c + d;
          if (Math.abs(v) <= hr) out.add(v);
        }
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

/** Where paint lives on a given street, in metres from the centreline. */
function markingPlan(s) {
  const p = { yellow: [], dashes: [], edge: s.parkEdge, tracks: s.tracks };
  if (s.tracks) {
    // California-Street layout: the cable-car track envelope is the divider,
    // with a solid yellow line down each side of it.
    p.yellow.push({ o: -(F.TRACK_GAUGE * 0.5 + 1.42), solid: true });
    p.yellow.push({ o: (F.TRACK_GAUGE * 0.5 + 1.42), solid: true });
  } else {
    p.yellow.push({ o: -0.17, solid: true });
    p.yellow.push({ o: 0.17, solid: true });
  }
  for (let k = 1; k < s.perSide; k++) {
    p.dashes.push(s.inner + s.laneWidth * k);
    p.dashes.push(-(s.inner + s.laneWidth * k));
  }
  return p;
}

/** Spans of a street between consecutive intersections, plus the detail level. */
function spansOf(street) {
  const out = [];
  const cross = street.axis === 'z' ? F.streetsEW : F.streetsNS;
  for (let k = 0; k < cross.length - 1; k++) {
    const a = cross[k], b = cross[k + 1];
    const s0 = a.line + a.halfCorridor;
    const s1 = b.line - b.halfCorridor;
    if (s1 <= s0) continue;
    const mid = (s0 + s1) / 2;
    const px = street.axis === 'z' ? street.line : mid;
    const pz = street.axis === 'z' ? mid : street.line;
    const d = Math.hypot(px, pz + 20);
    out.push({
      s0, s1, mid, a, b, dist: d,
      sStep: d < 130 ? 4.5 : d < 330 ? 8 : 14,
      oStep: d < 130 ? 1.15 : d < 330 ? 2.4 : 5,
    });
  }
  return out;
}

/* ----------------------------------------------------------------- build -- */

function buildMaterials(ctx, wet) {
  const { THREE, renderer } = ctx;
  const aniso = Math.min(8, renderer.capabilities.getMaxAnisotropy());
  const seed = 20260730;

  const tex = (canvas, repeatM, srgb, extraAniso) => {
    const t = new THREE.CanvasTexture(canvas);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.repeat.set(1 / repeatM, 1 / repeatM);
    t.anisotropy = extraAniso ?? aniso;
    if (srgb) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };

  const asph = T.asphaltCanvases(1024, seed, wet, ASPHALT_M);
  const conc = T.concreteCanvases(512, seed + 100, wet, CONCRETE_M, 3);
  const grnd = T.groundCanvases(512, seed + 200);
  const macroTex = tex(T.macroMaskCanvas(1024, seed + 300, MACRO_M, PUDDLE_M), MACRO_M, false);
  // Anisotropy 2, and that is a fix, not a saving. Anisotropic filtering exists
  // to stop the mip chain averaging a texture away along the compressed axis,
  // which on a grazing ground plane is exactly the mid-distance road — so on
  // the one texture that is nothing but pixel-scale grain it is a machine for
  // keeping sandpaper alive at 40 m. Measured on onfoot-day: dropping this from
  // 16 to 1 took mid-field |Laplacian| from 25.5 to 11.1 and changed nothing
  // visible in the near field. Two taps keeps the very shallowest angles from
  // going to mush without buying the grain back.
  const grainTex = tex(T.asphaltDetailCanvas(512, seed + 700, DETAIL_M), DETAIL_M, false, 2);
  const paintTex = new THREE.CanvasTexture(T.paintCanvas(256, seed + 400, 0.34));
  paintTex.wrapS = paintTex.wrapT = THREE.RepeatWrapping;
  paintTex.colorSpace = THREE.SRGBColorSpace;
  paintTex.anisotropy = aniso;

  const asphaltMat = new THREE.MeshStandardMaterial({
    map: tex(asph.albedo, ASPHALT_M, true),
    roughnessMap: tex(asph.roughness, ASPHALT_M, false),
    normalMap: tex(asph.normal, ASPHALT_M, false),
    normalScale: new THREE.Vector2(0.30 - wet * 0.21, 0.30 - wet * 0.21),
    // A neutral road under a sky dome renders blue, so the material carries a
    // warm bias — but a WHISPER of one. This was 0xf3e8dc (R/B 1.105) on top of
    // a texture already at R/B 1.88, and the sky module's 1.19x saturation
    // grade turned that combined 2.08 into a rendered R-B of 92 against plate
    // 01's 30, with blue crushed almost to zero. Bitumen is near-neutral dark
    // grey; the plates look warm because the LIGHT is warm, and warmth put in
    // twice is how a road becomes a dirt track.
    color: new THREE.Color(0xf2f0ed),
    roughness: 1, metalness: 0,
    envMapIntensity: 1,
  });
  asphaltMat.defines = { MIRAGE_ROAD_UV: '' };
  asphaltMat.name = 'asphalt';

  const concreteMat = new THREE.MeshStandardMaterial({
    map: tex(conc.albedo, CONCRETE_M, true),
    roughnessMap: tex(conc.roughness, CONCRETE_M, false),
    normalMap: tex(conc.normal, CONCRETE_M, false),
    normalScale: new THREE.Vector2(0.34 - wet * 0.16, 0.34 - wet * 0.16),
    roughness: 1, metalness: 0,
    envMapIntensity: 1,
  });
  concreteMat.name = 'sidewalk-concrete';

  const lotMat = concreteMat.clone();
  lotMat.color = new THREE.Color(0x8e8b83);
  lotMat.name = 'block-lot';

  const curbRedMat = new THREE.MeshStandardMaterial({
    map: tex(conc.albedo, CONCRETE_M, true),
    normalMap: tex(conc.normal, CONCRETE_M, false),
    color: new THREE.Color(0xbf4a33),
    roughness: 0.72 - wet * 0.25, metalness: 0,
  });
  curbRedMat.name = 'curb-red';

  const mkPaint = (hex, name) => {
    const m = new THREE.MeshStandardMaterial({
      map: paintTex, alphaMap: paintTex, transparent: true, depthWrite: false,
      color: new THREE.Color(hex),
      roughness: 0.72 - wet * 0.34, metalness: 0,
      polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -6,
      envMapIntensity: 1,
    });
    m.name = name;
    return m;
  };
  const paintWhite = mkPaint(0xdedbcd, 'paint-white');
  const paintYellow = mkPaint(0xc9942a, 'paint-yellow');

  const railMat = new THREE.MeshStandardMaterial({
    map: tex(T.railCanvas(128, seed + 500), 2, true),
    color: 0x9a9690, roughness: 0.30, metalness: 0.92,
  });
  railMat.name = 'cablecar-rail';

  const slotMat = new THREE.MeshStandardMaterial({
    color: 0x14161a, roughness: 0.55, metalness: 0.25,
  });
  slotMat.name = 'cablecar-slot';

  const trackBedMat = new THREE.MeshStandardMaterial({
    map: tex(conc.albedo, CONCRETE_M * 0.5, true),
    roughnessMap: tex(conc.roughness, CONCRETE_M * 0.5, false),
    normalMap: tex(conc.normal, CONCRETE_M * 0.5, false),
    normalScale: new THREE.Vector2(0.28, 0.28),
    // The cable-car bed is the second-biggest single surface on the hero street
    // and it was a warm tan (R-B 19), which put a bright sand-coloured runway
    // down the middle of every on-foot frame. SF's track slots are set in grey
    // concrete; it also has no business being lighter than the sidewalk it is
    // measured against.
    color: new THREE.Color(0x7d7c79),
    roughness: 1, metalness: 0,
  });
  trackBedMat.name = 'cablecar-bed';

  const groundMat = new THREE.MeshStandardMaterial({
    map: tex(grnd.albedo, 26, true),
    normalMap: tex(grnd.normal, 26, false),
    roughness: 0.95 - wet * 0.2, metalness: 0,
  });
  groundMat.name = 'hillside';

  const waterNrm = tex(T.waterNormalCanvas(256, seed + 600), 34, false);
  const waterMat = new THREE.MeshStandardMaterial({
    color: new THREE.Color(0x39434d),
    roughness: 0.075, metalness: 0.62,
    normalMap: waterNrm,
    normalScale: new THREE.Vector2(0.30, 0.30),
    envMapIntensity: 1.5,
  });
  waterMat.name = 'bay-water';

  return {
    asphaltMat, concreteMat, lotMat, curbRedMat, paintWhite, paintYellow,
    railMat, slotMat, trackBedMat, groundMat, waterMat, macroTex, grainTex, waterNrm,
  };
}

/* ------------------------------------------------------------------ roads - */

function buildRoads(B, M) {
  const nrm = (x, z) => {
    const n = F.normalAt(x, z);
    return [n.x, n.y, n.z];
  };
  // World metres. The texture's own `repeat` turns this into tile coordinates —
  // dividing here as well is what silently put the asphalt tile at 121 m.
  const uvA = (x, z) => [x, z];

  // --- roadway ribbons -------------------------------------------------------
  // North-south streets run through unbroken (so they own the intersection
  // squares); east-west streets stop short at every crossing. The union is the
  // whole road network with no coplanar overlap anywhere.
  // Kerb-anchored lane features only exist where there IS a kerb. NS streets
  // own the intersection squares, so their gutter band would otherwise paint a
  // dark stripe straight across every crossing mouth, where the kerb line stops
  // and the crossing street opens out. Fade it over the last 3 m of approach.
  const uv1NS = (s) => (x, z, sv, o) => {
    const uv = roadUv(s, o);
    const ew = F.roadNetwork.nearestEW(z);
    const d = Math.abs(z - ew.line) - ew.halfRoad;
    uv[1] *= Math.max(0, Math.min(1, d / 3));
    return uv;
  };
  const uv1EW = (s) => (x, z, sv, o) => {
    const uv = roadUv(s, o);
    const ns = F.roadNetwork.nearestNS(x);
    const d = Math.abs(x - ns.line) - ns.halfRoad;
    uv[1] *= Math.max(0, Math.min(1, d / 3));
    return uv;
  };

  for (const s of F.streetsNS) {
    const hr = s.halfRoad;
    const oList = roadOffsets(s);
    // s.from / s.to are the district's outer kerb lines. This used to overrun
    // them by 30 m, which laid an asphalt stub past the last intersection with
    // nothing on either side of it — a road to nowhere is a hole in the world
    // just as surely as a building outside the grid is.
    const sList = samples(s.from, s.to, 4.8);
    strip(B.asphalt, s, sList, oList,
      (x, z, o) => roadY(x, z, o, hr), uvA, nrm, uv1NS(s));
  }
  for (const s of F.streetsEW) {
    const hr = s.halfRoad;
    const oList = roadOffsets(s);
    for (let i = F.I_MIN; i <= F.I_MAX; i++) {
      const here = F.roadNetwork.nearestNS(F.streetX(i));
      const prev = i > F.I_MIN ? F.roadNetwork.nearestNS(F.streetX(i - 1)) : null;
      const next = i < F.I_MAX ? F.roadNetwork.nearestNS(F.streetX(i + 1)) : null;
      // span to the west of this crossing
      // Same clamp as the NS ribbons: an east-west street runs from the
      // district's west kerb line to its east one and stops dead there.
      const w0 = prev ? F.streetX(i - 1) + prev.halfRoad : s.from;
      const w1 = F.streetX(i) - here.halfRoad;
      if (w1 > w0) {
        strip(B.asphalt, s, samples(w0, w1, 5.2), oList,
          (x, z, o) => roadY(x, z, o, hr), uvA, nrm, uv1EW(s));
      }
      if (!next) {
        const e0 = F.streetX(i) + here.halfRoad;
        if (s.to > e0) {
          strip(B.asphalt, s, samples(e0, s.to, 5.2), oList,
            (x, z, o) => roadY(x, z, o, hr), uvA, nrm, uv1EW(s));
        }
      }
    }
  }
}

/* -------------------------------------------------------- curbs/sidewalks - */

function buildCurbsAndWalks(B, rng) {
  const flat = () => [0, 1, 0];
  const nrm = (x, z) => { const n = F.normalAt(x, z); return [n.x, n.y, n.z]; };
  const uvC = (x, z) => [x / CONCRETE_M, z / CONCRETE_M];
  const walkY = (x, z) => F.heightAt(x, z) + F.CURB_H;

  for (const street of [...F.streetsNS, ...F.streetsEW]) {
    const hr = street.halfRoad;
    const hc = street.halfCorridor;
    for (const span of spansOf(street)) {
      const sList = samples(span.s0, span.s1, Math.min(span.sStep, 6));
      for (const side of [-1, 1]) {
        const oCurb = side * hr;
        strip(B.concrete, street, sList,
          side > 0 ? [hr + 0.24, hc] : [-hc, -(hr + 0.24)],
          walkY, uvC, nrm);

        // the vertical curb face. It is buried 0.35 m into the roadway so a
        // sampling mismatch between road and kerb can never open a crack.
        const redRuns = [];
        const L = span.s1 - span.s0;
        if (L > 14) {
          redRuns.push([span.s0, span.s0 + 6 + rng() * 4]);
          redRuns.push([span.s1 - (6 + rng() * 4), span.s1]);
        }
        if (rng() < 0.35 && L > 34) {
          const a = span.s0 + 10 + rng() * (L - 26);
          redRuns.push([a, a + 7 + rng() * 5]);
        }
        const cuts = [span.s0, span.s1];
        for (const r of redRuns) cuts.push(r[0], r[1]);
        cuts.sort((p, q) => p - q);
        for (let k = 0; k < cuts.length - 1; k++) {
          const a = cuts[k], b2 = cuts[k + 1];
          if (b2 - a < 0.4) continue;
          const mid = (a + b2) / 2;
          const red = redRuns.some((r) => mid > r[0] && mid < r[1]);
          const target = red ? B.curbRed : B.concrete;
          const sub = samples(a, b2, 4);
          wall(target, street, sub, oCurb,
            (x, z) => F.heightAt(x, z) + F.CURB_H,
            (x, z) => F.heightAt(x, z) - 0.35,
            -side,
            (s, hi) => [s / CONCRETE_M, hi * 0.35]);
          // The kerb TOP goes in the same builder as its face. Emitting a grey
          // top over the whole span and a red one over the painted sub-spans
          // makes two coplanar surfaces, and the red loses the z-fight.
          strip(target, street, sub, [oCurb, oCurb + side * 0.30], walkY, uvC, flat);
        }
      }
    }
  }

  /* --- corner pads: the quarter of ground inside every intersection ---------
   *
   * THE ARC WAS SWEPT TO THE WRONG SIDE OF THE CORNER, AND IT LEFT A HOLE IN
   * THE WORLD AT ALL 84 CORNERS OF THE DISTRICT.
   *
   * `outer` is the outer corner of the pad and also the centre of the kerb
   * radius, so the arc has to be swept back TOWARD the intersection from it.
   * It was swept the other way:
   *
   *     const th = Math.PI + (k / N) * (Math.PI / 2);
   *     ax = cx + sx * R * Math.cos(th + Math.PI);   // cos runs 1 -> 0
   *     az = cz + sz * R * Math.sin(th + Math.PI);   // sin runs 0 -> 1
   *
   * puts every intermediate point between `outer` and `outer + R` — outside the
   * corridor, in the middle of the block, under the buildings. Only k = 0 and
   * k = N came out on the kerb, and only because the two lines below then
   * overwrote them with the snapped values. So the fan drew a quarter-disc of
   * pavement inside the block and nothing at the corner.
   *
   * Nothing else covers that square. The straight sidewalk runs stop at the
   * crossing street's `halfCorridor` (see `spansOf`), the roadway ribbons stop
   * at `halfRoad`, and the terrain sheet is cut away under the city — so a ray
   * dropped on the kerb corner at (9.5, -23.5), seven metres from where the
   * player spawns, fell through the district and hit the bay at y = -66. 1113
   * of 59056 standable square metres were holes, in a regular pattern of four
   * per intersection, which is why a probe that walked the perimeter read it as
   * a "bare band at the retaining wall": the perimeter corners are simply the
   * ones with a wall behind them.
   *
   * Two fans off the SAME arc now fill the square, which is what makes the kerb
   * watertight: CONCRETE from the outer corner (the pavement), and ASPHALT from
   * the inner corner (the rounded roadway corner that a radiused kerb implies
   * and that the square-cut ribbons never drew). Their shared edge is the arc
   * the red kerb face stands on.
   */
  for (const it of F.intersections) {
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const R = F.SIDEWALK_W;      // cornerX - halfX, by construction
        const outer = [it.x + sx * it.cornerX, it.z + sz * it.cornerZ];
        const inner = [it.x + sx * it.halfX, it.z + sz * it.halfZ];
        const oy = walkY(outer[0], outer[1]);
        const arc = [];
        const N = 7;
        for (let k = 0; k <= N; k++) {
          const ph = (k / N) * (Math.PI / 2);
          arc.push([outer[0] - sx * R * Math.cos(ph), outer[1] - sz * R * Math.sin(ph)]);
        }
        // ends of the arc, snapped onto the two straight kerb lines. These are
        // what the sweep already produces to within rounding; they are kept so
        // the join with the straight kerb runs is exact rather than nearly.
        arc[0] = [inner[0], outer[1]];
        arc[N] = [outer[0], inner[1]];
        // sidewalk fan
        for (let k = 0; k < N; k++) {
          const p0 = arc[k], p1 = arc[k + 1];
          B.concrete.tri(
            [[outer[0], oy, outer[1]],
             [p0[0], walkY(p0[0], p0[1]), p0[1]],
             [p1[0], walkY(p1[0], p1[1]), p1[1]]],
            [0, 1, 0],
            [[outer[0] / CONCRETE_M, outer[1] / CONCRETE_M],
             [p0[0] / CONCRETE_M, p0[1] / CONCRETE_M],
             [p1[0] / CONCRETE_M, p1[1] / CONCRETE_M]],
          );
        }
        /* the roadway's rounded corner — the lune between the arc and the two
         * straight kerb lines. At road height, not walk height: this is the bit
         * a car drives over when it turns, and it is the floor the kerb face
         * below stands on. uv1 is [0, 0] — no wheel polish and no gutter —
         * because a corner apron has neither, and because the asphalt shader
         * reads uv1 as two 0..1 weights. */
        const iy = F.heightAt(inner[0], inner[1]);
        for (let k = 0; k < N; k++) {
          const p0 = arc[k], p1 = arc[k + 1];
          B.asphalt.tri(
            [[inner[0], iy, inner[1]],
             [p0[0], F.heightAt(p0[0], p0[1]), p0[1]],
             [p1[0], F.heightAt(p1[0], p1[1]), p1[1]]],
            [0, 1, 0],
            [[inner[0], inner[1]], [p0[0], p0[1]], [p1[0], p1[1]]],
            [[0, 0], [0, 0], [0, 0]],
          );
        }
        // corner kerb wall, painted red — SF paints every corner red
        for (let k = 0; k < N; k++) {
          const p0 = arc[k], p1 = arc[k + 1];
          const nx = ((p0[0] + p1[0]) / 2 - outer[0]), nz = ((p0[1] + p1[1]) / 2 - outer[1]);
          const nl = Math.hypot(nx, nz) || 1;
          B.curbRed.quad(
            [[p0[0], walkY(p0[0], p0[1]), p0[1]],
             [p1[0], walkY(p1[0], p1[1]), p1[1]],
             [p1[0], F.heightAt(p1[0], p1[1]) - 0.35, p1[1]],
             [p0[0], F.heightAt(p0[0], p0[1]) - 0.35, p0[1]]],
            [nx / nl, 0, nz / nl],
            [[k / N * 2, 0.35], [(k + 1) / N * 2, 0.35], [(k + 1) / N * 2, 0], [k / N * 2, 0]],
          );
        }
      }
    }
  }
}

/* ---------------------------------------------------------------- paint --- */

function paintStrip(b, street, s0, s1, o, width, repeat, step = 6) {
  const sList = samples(s0, s1, step);
  const len = Math.abs(s1 - s0);
  strip(b, street, sList, [o - width / 2, o + width / 2],
    (x, z, oo) => roadY(x, z, oo, street.halfRoad) + PAINT_LIFT,
    (x, z, s, oo) => [(oo - (o - width / 2)) / width, (s - s0) / repeat],
    () => [0, 1, 0]);
  return len;
}

function buildMarkings(B, rng) {
  for (const street of [...F.streetsNS, ...F.streetsEW]) {
    const plan = markingPlan(street);
    const cross = street.axis === 'z' ? F.streetsEW : F.streetsNS;

    for (const span of spansOf(street)) {
      const s0 = span.s0 - F.SIDEWALK_W, s1 = span.s1 + F.SIDEWALK_W;
      const step = Math.min(span.sStep, 7);
      for (const y of plan.yellow) {
        paintStrip(B.paintYellow, street, s0, s1, y.o, 0.135, 2.4, step);
      }
      for (const d of plan.dashes) {
        // 3 m of paint, 9 m of gap — the US standard broken lane line
        for (let a = s0; a < s1 - 1; a += 12) {
          paintStrip(B.paintWhite, street, a, Math.min(a + 3, s1), d, 0.13, 2.4, 3);
        }
      }
      for (const e of [plan.edge, -plan.edge]) {
        paintStrip(B.paintWhite, street, s0, s1, e, 0.12, 2.4, step);
      }
    }

    // --- crosswalks + stop bars on every approach ---------------------------
    for (const c of cross) {
      const at = c.line;
      if (at < street.from || at > street.to) continue;
      const dist = Math.hypot(
        street.axis === 'z' ? street.line : at,
        (street.axis === 'z' ? at : street.line) + 20,
      );
      if (dist > 420) continue;
      const hr = street.halfRoad;
      for (const dirSign of [-1, 1]) {
        const zc0 = at + dirSign * (c.halfRoad + 0.9);
        const zc1 = at + dirSign * (c.halfRoad + 3.7);
        const a = Math.min(zc0, zc1), b2 = Math.max(zc0, zc1);
        // zebra bars run PARALLEL to vehicle travel, spaced across the roadway
        let o = -hr + 0.55;
        while (o < hr - 0.55) {
          paintStrip(B.paintWhite, street, a, b2, o + 0.28, 0.56, 2.4, 1.6);
          o += 1.35;
        }
        // Stop bar, across the APPROACHING half only. On a north-south street
        // the +x lanes head north and so approach from +z; on an east-west
        // street the +z lanes head east and approach from -x. The side the bar
        // belongs on therefore flips with the street's axis.
        const sb = at + dirSign * (c.halfRoad + 4.6);
        const half = hr - 0.4;
        const positiveHalf = street.axis === 'z' ? dirSign > 0 : dirSign < 0;
        const lo = positiveHalf ? 0.25 : -half;
        const hi = positiveHalf ? half : -0.25;
        paintStrip(B.paintWhite, street, sb - 0.22, sb + 0.22,
          (lo + hi) / 2, Math.abs(hi - lo), 2.4, 0.5);
      }
    }
  }
}

/* ------------------------------------------------------------ cable car --- */

function buildTracks(B) {
  const street = F.streetsNS.find((s) => s.tracks);
  if (!street) return;
  const s0 = street.from, s1 = street.to;
  const sList = samples(s0, s1, 4.5);
  const g = F.TRACK_GAUGE / 2;
  const railW = 0.075;
  const railTop = (x, z) => F.heightAt(x, z) + 0.012;
  const flat = () => [0, 1, 0];

  for (const side of [-1, 1]) {
    // the rail head, sitting a few millimetres proud of the setts
    strip(B.rail, street, sList, [side * g - railW, side * g + railW],
      railTop, (x, z, s) => [s / 2, 0.5], flat);
    // dark groove either side of it, where the flangeway is
    for (const d of [-1, 1]) {
      strip(B.slot, street, sList,
        [side * g + d * railW, side * g + d * (railW + 0.055)],
        (x, z) => F.heightAt(x, z) - 0.035, (x, z, s) => [s / 2, 0.5], flat);
    }
  }
  // the centre slot the cable actually runs in
  strip(B.slot, street, sList, [-0.055, 0.055],
    (x, z) => F.heightAt(x, z) - 0.10, (x, z, s) => [s / 2, 0.5], flat);
  // the granite setts the rails are bedded into
  strip(B.trackBed, street, sList, samples(-g - 0.34, g + 0.34, 0.45),
    (x, z) => F.heightAt(x, z) + 0.004,
    (x, z) => [x / (CONCRETE_M * 0.5), z / (CONCRETE_M * 0.5)], flat);
}

/* ------------------------------------------------------------ blocks/land - */

function buildBlocks(B) {
  const walkY = (x, z) => F.heightAt(x, z) + F.CURB_H;
  const uv = (x, z) => [x / CONCRETE_M, z / CONCRETE_M];
  const nrm = (x, z) => { const n = F.normalAt(x, z); return [n.x, n.y, n.z]; };
  for (const bl of F.blocks) {
    rect(B.lot, bl.x0 - 0.4, bl.x1 + 0.4, bl.z0 - 0.4, bl.z1 + 0.4, 9, walkY, uv, nrm);
  }
}

function buildTerrain(ctx, mats, group) {
  const { THREE } = ctx;
  const N = 220;
  const L = 1500, k = 0.34;
  const coord = (t) => L * (k * t + (1 - k) * t * t * t);
  const axis = new Array(N + 1);
  for (let a = 0; a <= N; a++) axis[a] = coord(a / N * 2 - 1);

  const b = new Builder();
  // The hole punched in the hillside is now the DISTRICT rectangle exactly —
  // the paved extent — instead of bounds+16 m. At the old grid size that 16 m
  // ring sat at x = ±368 where nobody stood; on a 197 m district it would be a
  // 16 m gash of missing ground right where the player walks up to the edge.
  //
  // The sink that keeps the hillside from z-fighting the pavement is a RAMP,
  // not a step, for the same reason: a step drops 0.55 m across whichever quad
  // happens to straddle the boundary and tears the ground open there.
  const D = F.roadNetwork.district;
  const inset = (x, z) => Math.min(
    x - D.minX, D.maxX - x, z - D.minZ, D.maxZ - z,
  );
  const inside = (x, z) => inset(x, z) > 0;
  const sm = (t) => { const s = Math.max(0, Math.min(1, t)); return s * s * (3 - 2 * s); };
  const sink = (x, z) => 0.55 * sm(inset(x, z) / 8);
  const y = (x, z) => F.heightAt(x, z) - sink(x, z);
  const uv = (x, z) => [x / 26, z / 26];

  for (let a = 0; a < N; a++) {
    for (let c = 0; c < N; c++) {
      const x0 = axis[c], x1 = axis[c + 1], z0 = axis[a], z1 = axis[a + 1];
      // punch a hole where the city already paves the ground
      if (inside(x0, z0) && inside(x1, z1) && inside(x0, z1) && inside(x1, z0)) continue;
      const p = [[x0, y(x0, z0), z0], [x1, y(x1, z0), z0], [x1, y(x1, z1), z1], [x0, y(x0, z1), z1]];
      if (p.every((q) => q[1] < F.SEA_LEVEL - 14)) continue;   // deep bay floor
      const ns = p.map((q) => { const n = F.normalAt(q[0], q[2]); return [n.x, n.y, n.z]; });
      b.quad(p, ns, [uv(x0, z0), uv(x1, z0), uv(x1, z1), uv(x0, z1)]);
    }
  }
  const g = b.build(THREE, 'hillside');
  if (g) {
    const m = new THREE.Mesh(g, mats.groundMat);
    m.receiveShadow = true;
    m.name = 'sf-hillside';
    group.add(m);
  }
}

function buildWater(ctx, mats, group) {
  const { THREE } = ctx;
  const g = new THREE.PlaneGeometry(7000, 7000, 24, 24);
  g.rotateX(-Math.PI / 2);
  const m = new THREE.Mesh(g, mats.waterMat);
  m.position.set(0, F.SEA_LEVEL, -1900);
  m.name = 'bay-water';
  m.renderOrder = -1;
  group.add(m);
  return m;
}

/* ---------------------------------------------------------------- install -- */

export function install(ctx) {
  const { scene, THREE, renderer, camera, preset } = ctx;
  const rng = ctx.rng.fork('10-terrain-streets');
  const wet = THREE.MathUtils.clamp(preset?.wetness ?? 0, 0, 1);

  /* ---- the contract, published first so nothing downstream can lose it ---- */
  const terrain = {
    heightAt: F.heightAt,
    laneAt: F.laneAt,
    sidewalkPolys: F.sidewalkPolys,
    roadNetwork: F.roadNetwork,
    // extras — additive, safe to rely on
    normalAt: F.normalAt,
    gradeAt: F.gradeAt,
    surfaceAt: F.surfaceAt,
    isRoad: F.isRoad,
    isSidewalk: F.isSidewalk,
    isWater: F.isWater,
    inCity: F.inCity,
    /** The playable district: the outer kerb rectangle. Nothing renders
     *  outside it that the player can reach. */
    district: F.DISTRICT,
    inDistrict: F.inDistrict,
    blocks: F.blocks,
    intersections: F.intersections,
    streets: F.streets,
    seaLevel: F.SEA_LEVEL,
    curbHeight: F.CURB_H,
    sidewalkWidth: F.SIDEWALK_W,
    /** heightAt does NOT include the road crown; the mesh drops at most this. */
    crown: F.CROWN,
    grid: F.roadNetwork.grid,
  };
  ctx.registry.set('terrain', terrain);

  /* ---- materials & geometry ---------------------------------------------- */
  // ?ts=... — bisect the surfacing when it looks off. Bisecting beats guessing:
  // `blackroad,nowet,flatrough` is what proved the roadway's "milky wet veil"
  // was a broad specular lobe off a globally-glossed roughness map, not albedo
  // (zero-albedo road: luma 77 glossy vs 27 matte), after `norefl` had already
  // ruled out the planar mirror.
  //   nonorm norough nomap nomacro noenv blackroad flatrough nowet norefl
  //   maskroad maskwalk maskbed maskpaint  (see the mask block below)
  const dbg = new Set((ctx.params?.get('ts') || '').split(',').filter(Boolean));
  const mats = buildMaterials(ctx, wet);
  if (dbg.size) {
    for (const m of [mats.asphaltMat, mats.concreteMat, mats.lotMat]) {
      if (dbg.has('nonorm')) m.normalMap = null;
      if (dbg.has('noreflmix')) m.onBeforeCompile = () => {};
      if (dbg.has('norough')) m.roughnessMap = null;
      if (dbg.has('nomap')) m.map = null;
    }
    if (dbg.has('nomacro')) { mats.macroTex.image = T.makeCanvas(4); mats.macroTex.needsUpdate = true; }
    if (dbg.has('noenv')) mats.asphaltMat.envMapIntensity = 0;
    // ?ts=blackroad — how bright does the roadway render with ZERO albedo? That
    // is the floor no amount of texture work can get under, and it decides
    // whether the value gap is an albedo problem or a lighting one.
    if (dbg.has('blackroad')) { mats.asphaltMat.map = null; mats.asphaltMat.color.setHex(0x000000); }
    // ?ts=greyroad — a PERFECTLY neutral albedo at roughly the road's own
    // luminance. Whatever R-B this measures is the light plus the grade, not
    // the material, and it is the floor the asphalt tint has to be chosen
    // against. Measuring the tint against a white surface instead is what
    // hides the real amplifier: the grade's S-curve runs per channel, so at
    // road luminance it roughly squares a chroma ratio that is harmless at
    // wall luminance.
    if (dbg.has('greyroad')) { mats.asphaltMat.map = null; mats.asphaltMat.color.setHex(0x3a3a3a); }
    if (dbg.has('flatrough')) { mats.asphaltMat.roughnessMap = null; mats.asphaltMat.roughness = 1; }
    // ?ts=noaniso — anisotropic filtering exists to STOP the mip chain from
    // averaging a texture away along the compressed axis, which on a grazing
    // ground plane is exactly the mid-distance road. It is the right call for a
    // lane line and the wrong one for grain: it is what lets per-texel noise
    // survive to 40 m and read as sandpaper. This flag measures how much.
    if (dbg.has('noaniso')) { mats.grainTex.anisotropy = 1; mats.grainTex.needsUpdate = true; }
  }
  const group = new THREE.Group();
  group.name = 'terrain-streets';
  scene.add(group);

  // 00-placeholder ships a flat 1200x1200 slab at y=0 plus a centre stripe. The
  // real grid descends below y=0 one block north of the origin, so that slab
  // OCCLUDES the whole receding street in every unskipped screenshot. This piece
  // is the real ground, so it takes the ground over — via the registry handle
  // the placeholder publishes, never by touching another module's file. The
  // placeholder itself says to delete it once real pieces land; this only makes
  // the screenshots honest until an integrator does.
  ctx.registry.on('placeholder', (ph) => {
    let hidden = 0;
    if (ph && ph.ground) { ph.ground.visible = false; hidden++; }
    for (const o of scene.children) {
      if (!o.isMesh || o.geometry?.type !== 'PlaneGeometry') continue;
      const q = o.geometry.parameters;
      if (q && q.width < 1 && q.height > 100 && Math.abs(o.position.y) < 0.3) { o.visible = false; hidden++; }
    }
    if (hidden) {
      console.warn(`[10-terrain-streets] hid ${hidden} placeholder ground mesh(es) — a flat y=0 slab `
        + 'occludes the real street. Foundation should delete src/modules/00-placeholder.js.');
    }
  });

  const B = {
    asphalt: new Builder(true),
    concrete: new Builder(),
    curbRed: new Builder(),
    lot: new Builder(),
    paintWhite: new Builder(),
    paintYellow: new Builder(),
    rail: new Builder(),
    slot: new Builder(),
    trackBed: new Builder(),
  };

  buildRoads(B, mats);
  buildCurbsAndWalks(B, rng);
  buildMarkings(B, rng);
  buildTracks(B);
  buildBlocks(B);

  const road = new THREE.Group();
  road.name = 'roadway';
  group.add(road);

  const add = (builder, material, name, parent, shadowCast = false) => {
    const g = builder.build(THREE, name);
    if (!g) return null;
    const m = new THREE.Mesh(g, material);
    m.name = name;
    m.receiveShadow = true;
    m.castShadow = shadowCast;
    (parent || group).add(m);
    return m;
  };

  const asphaltMesh = add(B.asphalt, mats.asphaltMat, 'asphalt', road);
  add(B.concrete, mats.concreteMat, 'sidewalk', road, true);
  add(B.curbRed, mats.curbRedMat, 'curb-red', road, true);
  add(B.lot, mats.lotMat, 'block-pads', group);
  add(B.trackBed, mats.trackBedMat, 'cablecar-bed', road);
  add(B.rail, mats.railMat, 'cablecar-rails', road);
  add(B.slot, mats.slotMat, 'cablecar-slots', road);
  const pw = add(B.paintWhite, mats.paintWhite, 'lane-paint-white', road);
  const py = add(B.paintYellow, mats.paintYellow, 'lane-paint-yellow', road);
  if (pw) pw.renderOrder = 2;
  if (py) py.renderOrder = 2;

  buildTerrain(ctx, mats, group);
  const water = buildWater(ctx, mats, group);

  /* ---- wet surfacing: puddles, macro tone, planar mirror ------------------ */
  const refl = new PlanarReflection(THREE, renderer, scene, camera, {
    width: 704, height: 396,
    fadeStart: 3.5, fadeEnd: 13.0,
    hidden: [group],
  });
  refl.setPlane(new THREE.Vector3(0, 0, 0), new THREE.Vector3(0, 1, 0));

  const wetOpts = {
    macroMap: mats.macroTex, macroScale: 1 / MACRO_M,
    grainMap: mats.grainTex, grainScale: 1 / DETAIL_M,
    puddleScale: 1 / PUDDLE_M, poolEdge: [0.478, 0.510],
    wetness: wet,
  };
  // GRAIN_AMT is the single knob for near-field aggregate contrast; the target
  // is the reference's 7-9 mean |dL/dx| on a mean of ~70 (12-15% of local mean).
  // `sheen` is the mirror weight OUTSIDE a pool and has to stay near nothing —
  // it was 0.56, which is what smeared a structureless white wash over the whole
  // roadway; the reflected content belongs to the pools (`poolMirror`).
  const GRAIN_AMT = dbg.has('nograin') ? 0 : 0.60;
  if (!dbg.has('nowet')) makeWetSurface(mats.asphaltMat, refl.uniforms, {
    ...wetOpts, puddleDepth: 0.44, toneAmount: 0.30, polish: 0.17, gutter: 0.32,
    blur: 0.012,
    // [3, 26] m, not [30, 85]. See the note in the shader: this ramp is the
    // only thing that makes near-field grain and mid-field grain different
    // numbers, and it has to live inside the distance where a real road stops
    // resolving individual stones.
    grainAmount: GRAIN_AMT, grainFade: [3, 34], sheen: 0.10, poolMirror: 4.6,
  });
  // Kerb, sidewalk, block pad and track bed: same rule, slightly more forgiving.
  // No grain — that is gated to the roadway by MIRAGE_ROAD_UV anyway, and
  // darkening the sidewalk would move the value reference the road is measured
  // against rather than fixing the road.
  const dryish = { sheen: 0.20, poolMirror: 4.0 };
  makeWetSurface(mats.concreteMat, refl.uniforms, { ...wetOpts, ...dryish, wetness: wet * 0.62, puddleDepth: 0.18, toneAmount: 0.11, polish: 0.05, blur: 0.011, fresnelFloor: 0.025 });
  makeWetSurface(mats.lotMat, refl.uniforms, { ...wetOpts, ...dryish, wetness: wet * 0.55, puddleDepth: 0.20, toneAmount: 0.13, polish: 0.05, blur: 0.012 });
  makeWetSurface(mats.trackBedMat, refl.uniforms, { ...wetOpts, ...dryish, wetness: wet * 0.75, puddleDepth: 0.22, toneAmount: 0.10, polish: 0.06, blur: 0.011 });
  makeWetSurface(mats.curbRedMat, refl.uniforms, { ...wetOpts, ...dryish, wetness: wet * 0.4, puddleDepth: 0.10, toneAmount: 0.09, polish: 0.03, blur: 0.011 });

  // ?ts=maskroad / ?ts=maskwalk — blow ONE material group out to flat emissive
  // white. Shots are deterministic, so the mask shot registers pixel-for-pixel
  // with the plain one and "differs here" is an exact material mask. That is the
  // only honest way to say "this is asphalt and that is sidewalk" in a frame
  // where kerb, track bed, block pad and roadway all interleave, and it is how
  // the asphalt/sidewalk luma ratio in this piece gets verified rather than
  // eyeballed. Purely a measuring instrument; nothing outside this branch sees it.
  const maskSet = dbg.has('maskroad') ? [mats.asphaltMat]
    : dbg.has('maskwalk') ? [mats.concreteMat, mats.lotMat]
      : dbg.has('maskbed') ? [mats.trackBedMat]
        : dbg.has('maskpaint') ? [mats.paintWhite, mats.paintYellow] : null;
  if (maskSet) {
    for (const m of maskSet) {
      m.map = null; m.roughnessMap = null; m.normalMap = null; m.alphaMap = null;
      m.color = new THREE.Color(0x000000);
      m.emissive = new THREE.Color(0xffffff);
      m.emissiveIntensity = 1.6;
      m.transparent = false; m.opacity = 1;
      m.onBeforeCompile = () => {};
      m.customProgramCacheKey = () => 'mirage-mask';
      m.needsUpdate = true;
    }
  }

  S = {
    ctx, refl, water, group, road, mats, wet,
    strength: wet > 0.02 && !dbg.has('norefl') ? 1 : 0,
    fwd: new THREE.Vector3(),
    origin: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    fitEvery: 3,
    frame: 0,
  };

  const tri = (asphaltMesh?.geometry.index?.count ?? 0) / 3;
  console.log(`[10-terrain-streets] draped grid ${F.streets.length} streets / ${F.intersections.length} intersections; `
    + `asphalt ${tri | 0} tris; wetness ${wet.toFixed(2)}; sea level ${F.SEA_LEVEL}m; heightAt(0,0)=${F.heightAt(0, 0).toFixed(4)}`);
}

/* ----------------------------------------------------------------- update -- */

/** Least-squares fit of the road plane in front of the camera. */
function fitPlane(camera, out) {
  let n = 0, Sx = 0, Sz = 0, Sy = 0, Sxx = 0, Sxz = 0, Szz = 0, Sxy = 0, Szy = 0;
  const cx = out.cx, cz = out.cz;
  for (let a = -2; a <= 2; a++) {
    for (let c = -2; c <= 2; c++) {
      const x = cx + c * 16, z = cz + a * 26;
      const y = F.heightAt(x, z);
      const dx = x - cx, dz = z - cz;
      n++; Sx += dx; Sz += dz; Sy += y;
      Sxx += dx * dx; Sxz += dx * dz; Szz += dz * dz;
      Sxy += dx * y; Szy += dz * y;
    }
  }
  // solve [Sxx Sxz Sx; Sxz Szz Sz; Sx Sz n] [a b c]^T = [Sxy Szy Sy]^T
  const m = [[Sxx, Sxz, Sx], [Sxz, Szz, Sz], [Sx, Sz, n]];
  const r = [Sxy, Szy, Sy];
  const det = m[0][0] * (m[1][1] * m[2][2] - m[1][2] * m[2][1])
            - m[0][1] * (m[1][0] * m[2][2] - m[1][2] * m[2][0])
            + m[0][2] * (m[1][0] * m[2][1] - m[1][1] * m[2][0]);
  if (Math.abs(det) < 1e-6) { out.a = 0; out.b = 0; out.c = F.heightAt(cx, cz); return out; }
  const col = (j) => m.map((row, i2) => (j === 0 ? [r[i2], row[1], row[2]] : j === 1 ? [row[0], r[i2], row[2]] : [row[0], row[1], r[i2]]));
  const det3 = (q) => q[0][0] * (q[1][1] * q[2][2] - q[1][2] * q[2][1])
                    - q[0][1] * (q[1][0] * q[2][2] - q[1][2] * q[2][0])
                    + q[0][2] * (q[1][0] * q[2][1] - q[1][1] * q[2][0]);
  out.a = det3(col(0)) / det;
  out.b = det3(col(1)) / det;
  out.c = det3(col(2)) / det;
  const lim = 0.34;
  out.a = Math.max(-lim, Math.min(lim, out.a));
  out.b = Math.max(-lim, Math.min(lim, out.b));
  return out;
}

const _fit = { a: 0, b: 0, c: 0, cx: 0, cz: 0 };

export function update(ctx, dt) {
  if (!S) return;
  const { THREE, camera } = ctx;

  // drift the bay chop
  if (S.mats.waterNrm) {
    S.mats.waterNrm.offset.x += dt * 0.0045;
    S.mats.waterNrm.offset.y -= dt * 0.0032;
  }

  // The mirror pass runs before the main render, so on the very first frames no
  // shadow map exists yet and every shadow-receiving material would be handed an
  // unbound sampler2DShadow. Let the main pass go first.
  if (S.strength <= 0 || S.frame++ < 2) return;

  if (S.frame % S.fitEvery === 0) {
    S.fwd.set(0, 0, -1).applyQuaternion(camera.quaternion);
    _fit.cx = camera.position.x + S.fwd.x * 26;
    _fit.cz = camera.position.z + S.fwd.z * 26;
    fitPlane(camera, _fit);
    S.origin.set(_fit.cx, _fit.c, _fit.cz);
    S.normal.set(-_fit.a, 1, -_fit.b).normalize();
    // Never let the mirror sit above the camera; that flips the reflection.
    const above = camera.position.clone().sub(S.origin).dot(S.normal);
    if (above < 0.25) S.origin.addScaledVector(S.normal, above - 0.25);
    S.refl.setPlane(S.origin, S.normal);
  }

  const w = ctx.viewport;
  if (w && w.width > 0) {
    S.refl.setSize(Math.min(896, Math.round(w.width * 0.55)), Math.min(504, Math.round(w.height * 0.55)));
  }
  S.refl.render(S.strength);
}
