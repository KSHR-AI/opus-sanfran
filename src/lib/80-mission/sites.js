/**
 * 80-mission / sites.js
 *
 * WHERE THE FIVE DELIVERIES ARE. No three.js, no module imports, no DOM — it is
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
 * FOUR PREDICATES, ALL CHECKED BEFORE A SITE IS ACCEPTED:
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
 * The chain is built greedily with backtracking: pick a first pickup, then keep
 * extending with a site that satisfies every predicate against everything
 * accepted so far. If a step runs out of candidates it unwinds one and tries
 * again; if the whole attempt runs out it restarts from a new first site. It is
 * deterministic for a given rng, which is what makes a persisted best time mean
 * anything — the same seed has to lay out the same ten beacons every boot.
 */

export const DEFAULTS = {
  /** Deliveries in a run. Each one is a pickup site and a dropoff site. */
  deliveries: 5,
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
  restarts: 60,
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
 * Lay out a whole run: `deliveries * 2` sites, alternating pickup / dropoff.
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
      return {
        sites,
        legs: legs.map((l, i) => ({
          from: i, to: i + 1,
          kind: i % 2 === 0 ? 'delivery' : 'handoff',
          length: +l.length.toFixed(1), turns: l.turns, edges: l.edges,
        })),
        total: +total.toFixed(1),
        candidates: pool.length,
        restarts: attempt,
        ok: true,
      };
    }
  }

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
