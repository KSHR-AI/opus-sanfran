/**
 * 10-terrain-streets / field.js
 *
 * The San Francisco ground contract, with NO three.js dependency so it can be
 * exercised straight from node:
 *
 *     node --input-type=module -e "import('./src/lib/10-terrain-streets/field.js')..."
 *
 * Two ideas do all the work here.
 *
 * 1. THE DRAPE.  Real SF is a flat Cartesian grid stamped on top of hills that
 *    were there first: intersections are levelled, the block between them takes
 *    the whole grade. So terrain height is defined ONLY at grid corners (street
 *    intersections) and everything between is a *smoothstep* bilinear blend.
 *    Smoothstep has zero derivative at t=0 and t=1, which buys three things for
 *    free:
 *      - intersections are flat pads (as they are in the city),
 *      - mid-block is the steepest point (as it is in the city),
 *      - and every street centreline has ZERO cross-slope, so lane paint,
 *        curbs and parked cars sit level across the roadway instead of rolling.
 *
 * 2. THE PROFILE.  The street the camera looks down (x = 0, running north) is
 *    hand-authored as a 1-D control curve — crest just behind the camera, a
 *    steep block, a terrace, a small rise, then the long fall to the bay. The
 *    east-west hills are added through a mask that is exactly 0 with exactly 0
 *    slope at x = 0, so they can never tilt the hero street.
 *
 * Axes: -Z is north (downhill, toward the bay). +X is east. y is up, and
 * heightAt(0, 0) === 0 by construction — the camera and the character module
 * both assume the ground under the origin is y = 0.
 */

/* ------------------------------------------------------------------ grid -- */

export const SX = 88;    // spacing of the north-south streets
export const SZ = 76;    // spacing of the east-west streets
export const GX0 = 0;    // a north-south street passes through x = 0
export const GZ0 = -14;  // an east-west street passes through z = -14

/**
 * THE DISTRICT.
 *
 * The grid used to run i -4..4, j -9..5 — 135 intersections, 112 blocks, a
 * 704 x 1064 m rectangle of asphalt. Only the hero street was ever BUILT on;
 * one street over the city became bare tan ground running to the horizon, and
 * geometry (the hillside carpet, the downtown towers) stood outside the grid
 * entirely, on ground the player could walk to.
 *
 * So the grid is now cut to the corridor that is actually built, plus one
 * block of margin on every side: 3 north-south streets, 7 east-west, 12
 * blocks. Everything inside is furnished; everything outside is either water
 * or on a hill the player cannot reach.
 *
 * The PROFILE control points are untouched south of z = -394 because the
 * corner set IS the control set — `cornerH` samples `profileZ` exactly at
 * `streetZ(j)`, which is why the hand-authored crest / terrace / rise survives
 * the drape. Changing SZ would interpolate that curve off-phase and smooth the
 * terrace away.
 */
export const I_MIN = -1, I_MAX = 1;    // x = -88 .. 88
export const J_MIN = -5, J_MAX = 1;    // z = -394 .. 62

export const SIDEWALK_W = 4.2;   // constant everywhere — the corner-arc geometry
                                 // is only watertight because this is global.
export const CURB_H = 0.155;
export const CROWN = 0.10;       // road crown, mesh-side only, NOT in heightAt

/**
 * Half-width of the roadway.
 *
 * 7.4 m is not arbitrary: it is the kerb line the rest of the city converged on
 * (30-buildings puts its facade line at x = 8.9, 40-street-props reports the
 * same layout), so a wider roadway would bury this piece's own kerbs and
 * sidewalk behind the shopfronts. A 14.8 m roadway carrying cable-car track is
 * also simply what Powell and Hyde actually measure.
 */
function halfRoadNS(i) {
  if (i === 0) return 7.4;                  // the hero arterial (cable-car street)
  if (i === -2 || i === 2) return 7.4;      // secondary arterials
  return 6.2;                               // ordinary residential streets
}
/** Half-width of the roadway for the east-west street with index j. */
function halfRoadEW(j) {
  if (j === 0 || j === -4) return 7.4;
  return 6.2;
}

export const streetX = (i) => GX0 + i * SX;
export const streetZ = (j) => GZ0 + j * SZ;

const halfCorridorNS = (i) => halfRoadNS(i) + SIDEWALK_W;
const halfCorridorEW = (j) => halfRoadEW(j) + SIDEWALK_W;

/**
 * The district: the outer kerb rectangle, and the only ground the player is
 * ever meant to stand on. Everything that renders is either inside this, or
 * across the water, or up a hill behind a solid frontage.
 */
export const DISTRICT = {
  minX: streetX(I_MIN) - halfCorridorNS(I_MIN),
  maxX: streetX(I_MAX) + halfCorridorNS(I_MAX),
  minZ: streetZ(J_MIN) - halfCorridorEW(J_MIN),
  maxZ: streetZ(J_MAX) + halfCorridorEW(J_MAX),
};
/** Is (x, z) inside the district, with an optional margin (negative = inset)? */
export function inDistrict(x, z, m = 0) {
  return x >= DISTRICT.minX - m && x <= DISTRICT.maxX + m
      && z >= DISTRICT.minZ - m && z <= DISTRICT.maxZ + m;
}

/* --------------------------------------------------------------- profile -- */

/**
 * Height of the hero street (x = 0) as a function of z, in raw metres.
 *
 * Every control point from z = +900 down to z = -394 is byte-identical to what
 * five rounds tuned — those z values ARE the grid corners the drape samples,
 * so moving one moves the hero street's grade.
 *
 * North of -394 the curve is new. The last cross street is at -394 and the
 * district's outer kerb at -404.4; the ground now falls off a bluff there and
 * is under the bay by z = -437. The far shore climbs back out at -675 and
 * carries the downtown skyline. Subtract H0 (60.27) for world height: sea
 * level is -66, i.e. raw -5.7.
 */
const PROFILE = [
  [900, 118], [600, 100], [400, 94], [320, 88], [170, 76],
  [62, 63], [-14, 60], [-90, 51], [-166, 43], [-242, 40],
  [-318, 41], [-394, 34],
  [-418, 16], [-452, -18], [-540, -46], [-620, -44],   // the bluff and the bay
  [-680, -10], [-720, 18], [-800, 44],                 // the far shore
  [-1000, 58], [-1500, 66], [-2400, 70],
];

function profileZ(z) {
  if (z >= PROFILE[0][0]) return PROFILE[0][1];
  const last = PROFILE[PROFILE.length - 1];
  if (z <= last[0]) return last[1];
  for (let k = 0; k < PROFILE.length - 1; k++) {
    const a = PROFILE[k], b = PROFILE[k + 1];
    if (z <= a[0] && z >= b[0]) {
      const t = (a[0] - z) / (a[0] - b[0]);
      const s = t * t * (3 - 2 * t);        // smooth so grades ease in and out
      return a[1] + (b[1] - a[1]) * s;
    }
  }
  return last[1];
}

const gauss = (dx, dz, rx, rz) => Math.exp(-((dx / rx) * (dx / rx) + (dz / rz) * (dz / rz)));

/**
 * East-west relief. `mask` is 0 with zero slope at x = 0, so none of this can
 * put a cross-slope on the hero street; by x = ±350 it is fully applied.
 */
function lateral(x, z) {
  const mask = 1 - Math.exp(-(x / 175) * (x / 175));
  let h = 0;
  h += 46 * gauss(x + 400, z - 60, 330, 420);    // Russian Hill, west
  h += 44 * gauss(x - 430, z + 200, 300, 300);   // Telegraph Hill, north-east
  h += 26 * gauss(x - 270, z - 430, 240, 300);   // rise to the south-east
  h -= 32 * gauss(x + 250, z + 520, 270, 330);   // low ground / cove to the north-west
  h += 5.0 * Math.sin(x / 143 + 0.7) * Math.cos(z / 171 - 0.4);
  h += 2.2 * Math.sin(x / 63 - 1.1) * Math.sin(z / 74 + 0.9);
  return h * mask;
}

const clamp01 = (t) => (t < 0 ? 0 : t > 1 ? 1 : t);
const smooth01 = (t) => { const s = clamp01(t); return s * s * (3 - 2 * s); };

/**
 * THE RIM. Hills that close the district off to the east, west and south.
 *
 * The bay caps the north for free; these three edges had nothing behind them
 * but flat tan ground running 1500 m to the fog, which is what made a street
 * one over from the hero read as the end of the world. The rim raises the
 * land beyond the district into Russian-Hill / Telegraph-Hill shoulders that
 * carry the relocated residential carpet, so from inside the district the city
 * visibly continues upward in every direction you cannot drive.
 *
 * It starts at |x| = 150 and z = +150 — a full grid cell OUTSIDE the district's
 * outer kerb (98.4 / 72.4) — and not at the district edge. `rawDrape` blends
 * the four surrounding grid corners, so a rim that lifted the corner at
 * x = 88 or 176 would lay a cross-slope on the perimeter roadway, which is the
 * exact failure `lateral()`'s x-mask exists to prevent. At x = 176 the rim is
 * 1.7 m and reaches the kerb at 98.4 attenuated to 6 cm.
 *
 * The east/west shoulders fade out north of z = -340 so the bay opens up
 * instead of running north as a canal between two ridges.
 */
function rim(x, z) {
  const rx = smooth01((Math.abs(x) - 150) / 250) * smooth01((z + 560) / 220);
  const rz = smooth01((z - 150) / 270);
  return 58 * (1 - (1 - rx) * (1 - rz));
}

/** Raw (undraped, un-offset) terrain height. */
export function terrainRaw(x, z) {
  return profileZ(z) + lateral(x, z) + rim(x, z);
}

/* ---------------------------------------------------------------- drape --- */

const cornerCache = new Map();
function cornerH(i, j) {
  const key = i * 4096 + j;
  let v = cornerCache.get(key);
  if (v === undefined) {
    v = terrainRaw(streetX(i), streetZ(j));
    cornerCache.set(key, v);
  }
  return v;
}

const sstep = (t) => t * t * (3 - 2 * t);

function rawDrape(x, z) {
  const fi = (x - GX0) / SX;
  const fj = (z - GZ0) / SZ;
  const i = Math.floor(fi), j = Math.floor(fj);
  const u = sstep(fi - i), v = sstep(fj - j);
  const c00 = cornerH(i, j), c10 = cornerH(i + 1, j);
  const c01 = cornerH(i, j + 1), c11 = cornerH(i + 1, j + 1);
  const a = c00 + (c10 - c00) * u;
  const b = c01 + (c11 - c01) * u;
  return a + (b - a) * v;
}

/** The global offset that pins the ground under the world origin to y = 0. */
export const H0 = rawDrape(0, 0);

/** Ground height at (x, z). The single most load-bearing function in the piece. */
export function heightAt(x, z) {
  return rawDrape(x, z) - H0;
}

/** Sea level, in the same offset space. The shoreline is wherever they meet. */
export const SEA_LEVEL = -66.0;

export function isWater(x, z) { return heightAt(x, z) < SEA_LEVEL; }

/** Surface normal, by central difference. */
export function normalAt(x, z, out) {
  const e = 1.5;
  const hx = (heightAt(x + e, z) - heightAt(x - e, z)) / (2 * e);
  const hz = (heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
  const len = Math.hypot(hx, 1, hz);
  const n = out || { x: 0, y: 0, z: 0 };
  n.x = -hx / len; n.y = 1 / len; n.z = -hz / len;
  return n;
}

/** Steepest-descent grade at (x, z), as a fraction (0.18 = an 18% hill). */
export function gradeAt(x, z) {
  const e = 1.5;
  const hx = (heightAt(x + e, z) - heightAt(x - e, z)) / (2 * e);
  const hz = (heightAt(x, z + e) - heightAt(x, z - e)) / (2 * e);
  return Math.hypot(hx, hz);
}

/* --------------------------------------------------------- road network --- */

const LANE_TARGET = 3.3;
const PARK_W = 2.4;
export const TRACK_GAUGE = 1.06;   // real cable-car gauge, 3 ft 6 in
const TRACK_ZONE = 1.75;           // reserved centre strip on the cable-car street

/** Lane centre offsets (signed, from the roadway centreline) for a street. */
function buildLanes(halfRoad, tracks) {
  const inner = tracks ? TRACK_ZONE : 0;
  const usable = halfRoad - PARK_W - inner;
  const n = Math.max(1, Math.round(usable / LANE_TARGET));
  const w = usable / n;
  const lanes = [];
  for (const side of [1, -1]) {
    for (let k = 0; k < n; k++) {
      lanes.push({ side, index: k, offset: side * (inner + w * (k + 0.5)), width: w });
    }
  }
  return { lanes, laneWidth: w, perSide: n, inner, parkEdge: halfRoad - PARK_W };
}

function makeStreet(axis, index) {
  const isNS = axis === 'z';
  const halfRoad = isNS ? halfRoadNS(index) : halfRoadEW(index);
  const line = isNS ? streetX(index) : streetZ(index);
  const tracks = isNS && index === 0;
  const L = buildLanes(halfRoad, tracks);
  return {
    id: `${axis}${index}`,
    axis,                                  // 'z' = runs north-south, 'x' = east-west
    index,
    line,                                  // constant coordinate of the centreline
    halfRoad,
    halfCorridor: halfRoad + SIDEWALK_W,
    tracks,
    arterial: halfRoad >= 8.0,
    // The street ENDS at the district's outer kerb line. It used to run 40 m
    // past the last intersection, which drew asphalt stubs poking out of the
    // city into open ground — the same defect as a building outside the grid.
    from: isNS ? streetZ(J_MIN) - halfCorridorEW(J_MIN) : streetX(I_MIN) - halfCorridorNS(I_MIN),
    to: isNS ? streetZ(J_MAX) + halfCorridorEW(J_MAX) : streetX(I_MAX) + halfCorridorNS(I_MAX),
    ...L,
    /** Centreline point at arc-length parameter s (world z for NS, world x for EW). */
    pointAt(s, offset = 0) {
      const x = isNS ? line + offset : s;
      const z = isNS ? s : line + offset;
      return { x, z, y: heightAt(x, z) };
    },
  };
}

export const streets = [];
for (let i = I_MIN; i <= I_MAX; i++) streets.push(makeStreet('z', i));
for (let j = J_MIN; j <= J_MAX; j++) streets.push(makeStreet('x', j));

export const streetsNS = streets.filter((s) => s.axis === 'z');
export const streetsEW = streets.filter((s) => s.axis === 'x');
const nsByIndex = new Map(streetsNS.map((s) => [s.index, s]));
const ewByIndex = new Map(streetsEW.map((s) => [s.index, s]));

export const intersections = [];
for (let i = I_MIN; i <= I_MAX; i++) {
  for (let j = J_MIN; j <= J_MAX; j++) {
    const ns = nsByIndex.get(i), ew = ewByIndex.get(j);
    const x = streetX(i), z = streetZ(j);
    intersections.push({
      i, j, x, z, y: heightAt(x, z),
      ns, ew,
      halfX: ns.halfRoad, halfZ: ew.halfRoad,
      cornerX: ns.halfCorridor, cornerZ: ew.halfCorridor,
      grade: gradeAt(x, z),
    });
  }
}

const clampI = (i) => Math.min(I_MAX, Math.max(I_MIN, i));
const clampJ = (j) => Math.min(J_MAX, Math.max(J_MIN, j));

export function nearestNS(x) { return nsByIndex.get(clampI(Math.round((x - GX0) / SX))); }
export function nearestEW(z) { return ewByIndex.get(clampJ(Math.round((z - GZ0) / SZ))); }

/**
 * What is under (x, z)? Returns the closest lane on the closest street, plus
 * whether the point is actually on the roadway. Right-hand traffic: on a
 * north-south street the +X half runs north (-Z); on an east-west street the
 * +Z half runs east (+X).
 */
export function laneAt(x, z) {
  const ns = nearestNS(x), ew = nearestEW(z);
  const dNS = Math.abs(x - ns.line);     // distance to the north-south centreline
  const dEW = Math.abs(z - ew.line);
  const onNS = dNS <= ns.halfRoad;
  const onEW = dEW <= ew.halfRoad;
  // Prefer whichever roadway we are actually inside; when inside both (an
  // intersection) prefer the wider street, which is the one that runs through.
  let street, offset, along;
  if (onNS && onEW) {
    street = ns.halfRoad >= ew.halfRoad ? ns : ew;
  } else if (onNS) street = ns;
  else if (onEW) street = ew;
  else street = dNS / ns.halfRoad <= dEW / ew.halfRoad ? ns : ew;

  if (street.axis === 'z') { offset = x - street.line; along = z; }
  else { offset = z - street.line; along = x; }

  let best = street.lanes[0], bestD = Infinity;
  for (const l of street.lanes) {
    const d = Math.abs(l.offset - offset);
    if (d < bestD) { bestD = d; best = l; }
  }

  const isNS = street.axis === 'z';
  // side>0 on a NS street heads north (-Z); side>0 on an EW street heads east (+X)
  const dir = isNS ? { x: 0, z: best.side > 0 ? -1 : 1 } : { x: best.side > 0 ? 1 : -1, z: 0 };
  const cx = isNS ? street.line + best.offset : along;
  const cz = isNS ? along : street.line + best.offset;

  return {
    onRoad: onNS || onEW,
    isIntersection: onNS && onEW,
    street,
    axis: street.axis,
    line: street.line,
    halfRoad: street.halfRoad,
    lane: best,
    laneIndex: best.index,
    side: best.side,
    laneWidth: best.width,
    laneOffset: best.offset,
    offset,
    along,
    center: { x: cx, z: cz, y: heightAt(cx, cz) },
    dir,
    heading: Math.atan2(dir.x, -dir.z),
    distToLaneCenter: bestD,
  };
}

/* -------------------------------------------------------- sidewalk polys -- */

/**
 * Axis-aligned sidewalk rectangles: the straight runs beside every block, plus
 * the square pad at each intersection corner. Consumers (street furniture,
 * pedestrians, storefront awnings) scatter inside these.
 */
export const sidewalkPolys = [];

function pushRect(x0, x1, z0, z1, meta) {
  if (x1 - x0 < 0.5 || z1 - z0 < 0.5) return;
  sidewalkPolys.push({
    ...meta,
    x0, x1, z0, z1,
    points: [[x0, z0], [x1, z0], [x1, z1], [x0, z1]],
    center: { x: (x0 + x1) / 2, z: (z0 + z1) / 2 },
    width: x1 - x0, depth: z1 - z0,
  });
}

for (const s of streetsNS) {
  for (let j = J_MIN; j < J_MAX; j++) {
    const a = ewByIndex.get(j), b = ewByIndex.get(j + 1);
    const z0 = streetZ(j) + a.halfCorridor;
    const z1 = streetZ(j + 1) - b.halfCorridor;
    for (const side of [-1, 1]) {
      const x0 = side > 0 ? s.line + s.halfRoad : s.line - s.halfCorridor;
      const x1 = side > 0 ? s.line + s.halfCorridor : s.line - s.halfRoad;
      pushRect(x0, x1, z0, z1, { kind: 'strip', axis: 'z', street: s.id, side, curbSide: side });
    }
  }
}
for (const s of streetsEW) {
  for (let i = I_MIN; i < I_MAX; i++) {
    const a = nsByIndex.get(i), b = nsByIndex.get(i + 1);
    const x0 = streetX(i) + a.halfCorridor;
    const x1 = streetX(i + 1) - b.halfCorridor;
    for (const side of [-1, 1]) {
      const z0 = side > 0 ? s.line + s.halfRoad : s.line - s.halfCorridor;
      const z1 = side > 0 ? s.line + s.halfCorridor : s.line - s.halfRoad;
      pushRect(x0, x1, z0, z1, { kind: 'strip', axis: 'x', street: s.id, side, curbSide: side });
    }
  }
}
for (const it of intersections) {
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      const x0 = sx > 0 ? it.x + it.halfX : it.x - it.cornerX;
      const x1 = sx > 0 ? it.x + it.cornerX : it.x - it.halfX;
      const z0 = sz > 0 ? it.z + it.halfZ : it.z - it.cornerZ;
      const z1 = sz > 0 ? it.z + it.cornerZ : it.z - it.halfZ;
      pushRect(x0, x1, z0, z1, { kind: 'corner', i: it.i, j: it.j, sx, sz });
    }
  }
}

/* -------------------------------------------------------------- queries --- */

/**
 * NOTHING IS PAVED OUTSIDE THE DISTRICT.
 *
 * `nearestNS`/`nearestEW` clamp to the outermost street, so without this every
 * query below answered as if that street's carriageway ran on forever: at
 * z = -242 `surfaceAt` reported `kind: 'road'` out to x = 112 and beyond, while
 * the asphalt mesh stops at x = 98.4 and collision stops the player at 97.8.
 * Anything reading the surface to decide where a body stands, what it sounds
 * like or what it reflects was being told there was a street where there is a
 * hillside. The mesh is the truth; these queries now agree with it.
 */
export function isRoad(x, z) {
  if (!inDistrict(x, z, 0)) return false;
  const ns = nearestNS(x), ew = nearestEW(z);
  return Math.abs(x - ns.line) <= ns.halfRoad || Math.abs(z - ew.line) <= ew.halfRoad;
}
export function isSidewalk(x, z) {
  if (!inDistrict(x, z, 0)) return false;
  const ns = nearestNS(x), ew = nearestEW(z);
  const dx = Math.abs(x - ns.line), dz = Math.abs(z - ew.line);
  if (dx <= ns.halfRoad || dz <= ew.halfRoad) return false;      // roadway wins
  return dx <= ns.halfCorridor || dz <= ew.halfCorridor;
}
/** Is (x, z) inside the built city footprint (roads + sidewalks + block pads)? */
export function inCity(x, z) {
  return inDistrict(x, z, 0);
}

/**
 * Ground the world should stand on at (x, z): road/sidewalk/block-interior.
 * `y` already includes the curb rise where relevant.
 */
export function surfaceAt(x, z) {
  const y = heightAt(x, z);
  // Outside the district there is no kerb to stand on and no paving to stand
  // on it — that is the hillside, the bay shore or the construction site. The
  // kerb rise fades out over two metres rather than stepping off, because the
  // props that CAP the district (retaining wall, hoarding, seawall parapet) sit
  // on its edge and sample a hair outside it, and a 155 mm cliff exactly there
  // opens daylight under their footings.
  if (!inDistrict(x, z, 0)) {
    const d = Math.max(
      DISTRICT.minX - x, x - DISTRICT.maxX,
      DISTRICT.minZ - z, z - DISTRICT.maxZ,
    );
    return { kind: 'terrain', y: y + CURB_H * Math.max(0, 1 - d / 2) };
  }
  const ns = nearestNS(x), ew = nearestEW(z);
  const dx = Math.abs(x - ns.line), dz = Math.abs(z - ew.line);
  if (dx <= ns.halfRoad || dz <= ew.halfRoad) return { kind: 'road', y };
  if (dx <= ns.halfCorridor || dz <= ew.halfCorridor) return { kind: 'sidewalk', y: y + CURB_H };
  return { kind: 'block', y: y + CURB_H };
}

/** The rectangular interior of the block whose south-west corner is (i, j). */
export function blockRect(i, j) {
  const a = nsByIndex.get(i), b = nsByIndex.get(i + 1);
  const c = ewByIndex.get(j), d = ewByIndex.get(j + 1);
  if (!a || !b || !c || !d) return null;
  return {
    i, j,
    x0: streetX(i) + a.halfCorridor, x1: streetX(i + 1) - b.halfCorridor,
    z0: streetZ(j) + c.halfCorridor, z1: streetZ(j + 1) - d.halfCorridor,
  };
}
export const blocks = [];
for (let i = I_MIN; i < I_MAX; i++) {
  for (let j = J_MIN; j < J_MAX; j++) {
    const r = blockRect(i, j);
    if (r) blocks.push(r);
  }
}

export const roadNetwork = {
  grid: { SX, SZ, GX0, GZ0, iMin: I_MIN, iMax: I_MAX, jMin: J_MIN, jMax: J_MAX, sidewalkWidth: SIDEWALK_W, curbHeight: CURB_H },
  streets, streetsNS, streetsEW, intersections, blocks,
  nearestNS, nearestEW, isRoad, inCity, blockRect, inDistrict,
  bounds: {
    minX: streetX(I_MIN), maxX: streetX(I_MAX),
    minZ: streetZ(J_MIN), maxZ: streetZ(J_MAX),
  },
  /** Outer kerb rectangle — the playable district. See DISTRICT. */
  district: DISTRICT,
};
