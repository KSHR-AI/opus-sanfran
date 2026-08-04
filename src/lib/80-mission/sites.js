/**
 * 80-mission / sites.js
 *
 * WHERE THE THREE DELIVERIES ARE. No three.js, no module imports, no DOM — it is
 * built purely from a lane graph and a terrain contract, so the run that a
 * player will drive can be generated and checked straight from node:
 *
 *   import * as F from '../10-terrain-streets/field.js';
 *   import { buildLaneGraph } from '../50-vehicles-traffic/lanegraph.js';
 *   const g = buildLaneGraph(F);
 *   generateSites({ navgraph: g, terrain: F, rng: Math.random });
 *
 * ------------------------------------------------------------------ the rule
 *
 * A site is a point ON A TRAVEL LANE. Not a point near a road, not a point on a
 * pavement that happens to be next to one: it is `pointOn(edge, s)` for a real
 * directed lane edge, which is the same primitive the AI drivers sit on. That
 * is the whole reason a beacon can be trusted — anything generated this way is
 * on a carriageway, inside the district, pointing the way traffic goes, and
 * reachable from anywhere else on the graph.
 *
 * FIVE PREDICATES, ALL CHECKED BEFORE A SITE IS ACCEPTED:
 *
 *   1. MID-BLOCK.  `s` is clamped inside `[stopLine.from + margin,
 *      stopLine.to - margin]`. Those two scalars are already on every edge and
 *      mean exactly "clear of the intersection behind" and "before the box
 *      ahead". A beacon inside a junction box is a trigger you clip while
 *      crossing on the other street, which would hand out a delivery for
 *      driving past.
 *
 *   2. ON THE ROADWAY.  `terrain.isRoad(x, z)` and `navgraph.inside(x, z)`.
 *      Belt and braces: the lane geometry says it is a lane, the terrain says
 *      it is asphalt, the district says it is in bounds. If those three ever
 *      disagree the site is thrown away rather than shipped.
 *
 *   3. ROUTABLE.  `navgraph.route()` from the previous site. In a graph this
 *      well connected it rarely rejects anything, but a run whose third
 *      dropoff cannot be driven to is not a run, and the check costs a cached
 *      Dijkstra.
 *
 *   4. SPACED, IN ROUTE METRES — not euclidean. On a grid the two diverge
 *      badly: two points 30 m apart across a block are a 190 m drive. Route
 *      length is what the player actually drives, so that is what the floors
 *      are measured in, and there is a floor on EVERY leg including the
 *      hand-offs (dropoff -> next pickup), because a run with one trivial leg
 *      is a run with a boring delivery in it.
 *
 *   5. CLEAR OF THE SPAWN.  `avoid: [{x, z, r}]`, which 80-mission fills with
 *      the hero car and the body. A site inside the trigger radius of where the
 *      player wakes up is a delivery the run banks on its first frame.
 *
 * AND ONE PREDICATE OVER THE WHOLE CHAIN: district coverage. Six sites can pass
 * all five of the above and still sit in one corner of the map, so a finished
 * chain is also scored by how much of the district it spans and how many cells
 * of a 3x3 grid it touches — see coverageOf(). A chain that misses those floors
 * is not shipped while a better one can still be found.
 *
 * The chain is built greedily with backtracking: pick a first pickup, then keep
 * extending with a site that satisfies every predicate against everything
 * accepted so far. If a step runs out of candidates it unwinds one and tries
 * again; if the whole attempt runs out it restarts from a new first site. It is
 * deterministic for a given rng, which is what makes a persisted best time mean
 * anything — the same seed has to lay out the same six beacons every boot.
 */

export const DEFAULTS = {
  /** Deliveries in a run. Each one is a pickup site and a dropoff site. */
  deliveries: 3,
  /** Edges shorter than this have no usable mid-block window after margins. */
  minEdgeLength: 46,
  /** Metres of clearance kept between a site and each stop line. */
  endMargin: 11,
  /** Route metres, pickup -> its dropoff. The delivery itself. */
  minPickupLeg: 170,
  /** Route metres, dropoff -> the next pickup. The hand-off. */
  minHandoffLeg: 95,
  /** Nothing may be further than this, or the run is one long boring straight. */
  maxLeg: 620,
  /** Euclidean floor between ANY two sites, so beacons never read as one. */
  minSeparation: 55,
  /** Sample points per qualifying edge. 72 edges -> a few hundred candidates. */
  perEdge: 4,
  /** Whole-chain restarts before giving up. */
  restarts: 240,

  /* ---- district coverage — see coverageOf() ------------------------------
     Six sites can satisfy every leg floor above and still sit in one corner of
     the district, which is the whole point of these three. Measured against
     the district rectangle, so they mean the same thing if it is ever resized. */
  /** Fraction of the district's width the sites must span. */
  minSpanX: 0.65,
  /** Fraction of its depth. The district is 2.4x deeper than it is wide. */
  minSpanZ: 0.70,
  /**
   * Distinct cells of the 3x3 district grid the sites must touch. `null` means
   * "as many as there are sites, up to six" — i.e. at three deliveries every
   * one of the six sites has to be in a cell of its own, which is the strongest
   * spread this grid can ask for at this count and is met on 60 of 60 seeds
   * within a handful of restarts. Six is also the CAP: eight sites cannot be
   * made to occupy eight of nine cells often enough to be a floor, and a
   * literal here would quietly become unsatisfiable — and so silently fall
   * through to best-effort for ever — the next time the count changes.
   */
  minCells: null,

  /**
   * Keep every site this far from a point the run must not start on top of —
   * `avoid: [{x, z, r}]`, which 80-mission fills with the player's spawn.
   * A pickup inside the 9.5 m trigger of where you wake up is a delivery the
   * run banks before you have driven a metre.
   */
  avoid: [],
  /** Trigger radius, metres. Generous on purpose: this is a time attack. */
  radius: 9.5,
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/**
 * Distance a car actually drives from site `a` to site `b`, in metres.
 *
 * `routeInfo` measures whole edges, so it counts the part of the first edge
 * BEHIND you and misses nothing of the last — this trims the first and adds
 * back only what is used of the last. Same-edge pairs are refused outright:
 * `route(e, e)` answers with a one-edge chain that means "you are already
 * here", which is not a leg, and a site pair on one edge is 30 m of straight
 * road either way.
 *
 * @returns {{length:number, turns:number, edges:number}|null}
 */
export function legBetween(navgraph, a, b) {
  if (!a || !b) return null;
  if (a.edge === b.edge) return null;
  const info = navgraph.routeInfo(a.edge, b.edge);
  if (!info) return null;
  const length = info.length - a.s - (b.edge.length - b.s);
  if (!Number.isFinite(length) || length <= 0) return null;
  return { length, turns: info.turns, edges: info.edges.length };
}

/**
 * Every point on the lane graph that could hold a beacon.
 * Pure geometry + terrain; no routing, so it is cheap and cacheable.
 */
export function candidateSites(navgraph, terrain, rng, opts = {}) {
  const O = { ...DEFAULTS, ...opts };
  const out = [];
  const isRoad = terrain && typeof terrain.isRoad === 'function' ? terrain.isRoad : null;
  const inside = typeof navgraph.inside === 'function' ? navgraph.inside : () => true;

  for (const edge of navgraph.edges) {
    if (edge.length < O.minEdgeLength) continue;
    const lo = edge.stopLine.from + O.endMargin;
    const hi = edge.stopLine.to - O.endMargin;
    if (hi - lo < 6) continue;                       // no usable window
    for (let k = 0; k < O.perEdge; k++) {
      // Stratified: one sample per k-th of the window, jittered inside it. A
      // uniform draw clusters, and clustered candidates make the spacing
      // predicates reject over and over for the same reason.
      const t = (k + rng()) / O.perEdge;
      const s = clamp(lo + (hi - lo) * t, lo, hi);
      const p = navgraph.pointOn(edge, s);
      if (isRoad && !isRoad(p.x, p.z)) continue;
      if (!inside(p.x, p.z)) continue;
      // Nowhere the caller has told us the run must not start on top of.
      if (O.avoid && O.avoid.some((a) => (p.x - a.x) ** 2 + (p.z - a.z) ** 2 < a.r * a.r)) continue;
      out.push({
        edge, s,
        x: p.x, y: p.y, z: p.z,
        yaw: edge.yaw,                 // vehicles convention — faces with traffic
        heading: edge.heading,
        street: edge.streetId,
        edgeId: edge.id,
      });
    }
  }
  return out;
}

/**
 * DOES THIS RUN USE THE CITY, OR ONE CORNER OF IT?
 *
 * Every predicate above is LOCAL — it asks about one site, or about one leg
 * between two of them. None of them can see the shape of the whole run, and
 * with three deliveries there are only six sites to shape it with: a chain of
 * 300 m legs that zig-zags around a single block satisfies every floor in
 * DEFAULTS and leaves two thirds of the district unvisited. At five deliveries
 * ten sites and eight spacing floors hid that; at three they do not, which is
 * why this exists rather than being inherited.
 *
 * Three readings, all against the district rectangle so they survive a resize:
 *
 *   spanX / spanZ  the bounding box of the sites as a fraction of the district.
 *                  The cheap, unfoolable half: a run confined to the top of the
 *                  map cannot have a spanZ of 0.62 whatever else it does.
 *   cells          distinct cells of a 3x3 grid over the district. A bounding
 *                  box is satisfied by two clusters at opposite corners with
 *                  nothing between them; counting cells is what makes the run
 *                  actually pass through the middle.
 *
 * `score` is what the generator sorts near-misses by, so the best chain it saw
 * is still the one it ships when nothing clears the floors outright.
 */
export function coverageOf(sites, district, opts = {}) {
  const O = { ...DEFAULTS, ...opts };
  if (!sites.length) return { ok: false, spanX: 0, spanZ: 0, cells: 0, score: 0 };
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const s of sites) {
    if (s.x < x0) x0 = s.x; if (s.x > x1) x1 = s.x;
    if (s.z < z0) z0 = s.z; if (s.z > z1) z1 = s.z;
  }
  const D = district || { minX: x0, maxX: x1, minZ: z0, maxZ: z1 };
  const W = Math.max(1e-6, D.maxX - D.minX);
  const H = Math.max(1e-6, D.maxZ - D.minZ);
  const spanX = (x1 - x0) / W;
  const spanZ = (z1 - z0) / H;
  const cellsSeen = new Set();
  for (const s of sites) {
    const cx = clamp(Math.floor(((s.x - D.minX) / W) * 3), 0, 2);
    const cz = clamp(Math.floor(((s.z - D.minZ) / H) * 3), 0, 2);
    cellsSeen.add(cz * 3 + cx);
  }
  const cells = cellsSeen.size;
  const needCells = O.minCells == null ? Math.min(sites.length, 6) : O.minCells;
  const ok = spanX >= O.minSpanX && spanZ >= O.minSpanZ && cells >= needCells;
  return {
    ok,
    spanX: +spanX.toFixed(3), spanZ: +spanZ.toFixed(3), cells,
    grid: [...cellsSeen].sort((a, b) => a - b),
    floors: { spanX: O.minSpanX, spanZ: O.minSpanZ, cells: needCells },
    // Cells dominate; the spans break ties between chains that touch the same
    // number of them.
    score: +(cells * 2 + spanX + spanZ).toFixed(3),
  };
}

/**
 * Lay out a whole run: `deliveries * 2` sites, alternating pickup / dropoff,
 * and covering the district rather than one corner of it.
 *
 * @param {object} deps  { navgraph, terrain, rng }
 * @param {object} opts  overrides for DEFAULTS
 * @returns {{sites:Array, legs:Array, total:number, candidates:number,
 *            restarts:number, ok:boolean}}
 */
export function generateSites(deps, opts = {}) {
  const O = { ...DEFAULTS, ...opts };
  const { navgraph, terrain } = deps;
  const rng = deps.rng || Math.random;
  if (!navgraph || !Array.isArray(navgraph.edges) || !navgraph.edges.length) {
    return { sites: [], legs: [], total: 0, candidates: 0, restarts: 0, ok: false,
      reason: 'no lane graph' };
  }

  const pool = candidateSites(navgraph, terrain, rng, O);
  const need = O.deliveries * 2;
  if (pool.length < need) {
    return { sites: [], legs: [], total: 0, candidates: pool.length, restarts: 0,
      ok: false, reason: `only ${pool.length} candidate points on the lane graph` };
  }

  const shuffled = shuffle(pool, rng);
  const sep2 = O.minSeparation * O.minSeparation;
  /** The best-covering complete chain seen so far — see the note below. */
  let best = null;

  for (let attempt = 0; attempt < O.restarts; attempt++) {
    const first = shuffled[Math.floor(rng() * shuffled.length)];
    const chain = [first];
    const legs = [];
    // Cursor per depth, so a failed extension resumes the scan instead of
    // re-testing the same rejects.
    const cursor = [0];

    while (chain.length < need) {
      const depth = chain.length;             // the index we are trying to fill
      const prev = chain[depth - 1];
      // Even depths are pickups; the leg INTO a dropoff is the delivery.
      const minLeg = depth % 2 === 1 ? O.minPickupLeg : O.minHandoffLeg;
      let picked = null;
      let pickedLeg = null;

      const start = Math.floor(rng() * shuffled.length);
      for (let n = cursor[depth] || 0; n < shuffled.length; n++) {
        cursor[depth] = n + 1;
        const c = shuffled[(start + n) % shuffled.length];
        if (chain.includes(c)) continue;
        if (chain.some((s) => s.edge === c.edge)) continue;
        if (chain.some((s) => (s.x - c.x) ** 2 + (s.z - c.z) ** 2 < sep2)) continue;
        const leg = legBetween(navgraph, prev, c);
        if (!leg) continue;
        if (leg.length < minLeg || leg.length > O.maxLeg) continue;
        picked = c; pickedLeg = leg;
        break;
      }

      if (!picked) {
        // Unwind one site and let the level above resume its own scan.
        cursor[depth] = 0;
        chain.pop();
        legs.pop();
        if (chain.length === 0) break;        // this attempt is exhausted
        continue;
      }
      chain.push(picked);
      legs.push(pickedLeg);
    }

    if (chain.length === need) {
      const sites = chain.map((c, i) => ({
        index: i,
        kind: i % 2 === 0 ? 'pickup' : 'dropoff',
        delivery: Math.floor(i / 2) + 1,
        x: c.x, y: c.y, z: c.z,
        yaw: c.yaw, heading: c.heading,
        street: c.street, edgeId: c.edgeId, s: +c.s.toFixed(2),
        radius: O.radius,
        edge: c.edge,
      }));
      const total = legs.reduce((n, l) => n + l.length, 0);
      const coverage = coverageOf(sites, navgraph.district, O);
      const run = {
        sites,
        legs: legs.map((l, i) => ({
          from: i, to: i + 1,
          kind: i % 2 === 0 ? 'delivery' : 'handoff',
          length: +l.length.toFixed(1), turns: l.turns, edges: l.edges,
        })),
        total: +total.toFixed(1),
        candidates: pool.length,
        restarts: attempt,
        coverage,
        ok: true,
      };
      /* THE COVERAGE FLOORS ARE A FILTER OVER WHOLE CHAINS, NOT A PREDICATE
         DURING ONE. They are a property of all six sites together, so there is
         nothing to test until a chain is finished — and rejecting a finished
         chain is exactly what `restarts` is for. Near-misses are kept and the
         best-scoring one ships if nothing clears the bar, because a slightly
         lopsided run beats no run at all: `coverage.ok` says which happened and
         80-mission logs it. */
      if (coverage.ok) return run;
      if (!best || coverage.score > best.coverage.score) best = run;
    }
  }

  if (best) return best;
  return { sites: [], legs: [], total: 0, candidates: pool.length,
    restarts: O.restarts, ok: false, reason: 'no chain satisfied the spacing floors' };
}

/** Fisher-Yates against the supplied rng — deterministic for a seeded stream. */
function shuffle(arr, rng) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const t = a[i]; a[i] = a[j]; a[j] = t;
  }
  return a;
}

/**
 * Independent audit of a generated run — the check that does not trust the
 * generator. Re-asks every predicate from scratch: on the roadway per TERRAIN
 * (not per the lane geometry that produced the point), inside the district,
 * clear of every junction box, and routable from its predecessor.
 */
export function auditSites(navgraph, terrain, sites) {
  const problems = [];
  const rows = [];
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    const onRoad = terrain && terrain.isRoad ? !!terrain.isRoad(s.x, s.z) : null;
    const inDistrict = navgraph.inside ? navgraph.inside(s.x, s.z) : true;
    const near = navgraph.nearestEdge(s.x, s.z);
    const offLane = near ? Math.abs(near.offset) : Infinity;
    // Clear of every intersection box, measured against the nodes themselves.
    let boxClear = Infinity;
    for (const n of navgraph.nodes) {
      const dx = Math.abs(s.x - n.x) - n.halfX;
      const dz = Math.abs(s.z - n.z) - n.halfZ;
      boxClear = Math.min(boxClear, Math.max(dx, dz));
    }
    const prev = i > 0 ? sites[i - 1] : null;
    const leg = prev ? legBetween(navgraph, prev, s) : null;
    const row = {
      i, kind: s.kind, delivery: s.delivery,
      x: +s.x.toFixed(2), z: +s.z.toFixed(2), y: +s.y.toFixed(2),
      street: s.street, onRoad, inDistrict,
      offLane: +offLane.toFixed(2),
      boxClear: +boxClear.toFixed(2),
      legLength: leg ? +leg.length.toFixed(1) : null,
      legTurns: leg ? leg.turns : null,
    };
    rows.push(row);
    if (onRoad === false) problems.push(`site ${i} is not on a roadway`);
    if (!inDistrict) problems.push(`site ${i} is outside the district`);
    if (offLane > 0.5) problems.push(`site ${i} is ${offLane.toFixed(2)} m off its lane centre`);
    if (boxClear < 4) problems.push(`site ${i} is ${boxClear.toFixed(1)} m of an intersection box`);
    if (prev && !leg) problems.push(`site ${i} is not routable from site ${i - 1}`);
  }
  return { rows, problems, ok: problems.length === 0 };
}

export default generateSites;
