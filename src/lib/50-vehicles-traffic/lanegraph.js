/**
 * 50-vehicles-traffic / lanegraph.js
 *
 * THE LANE GRAPH — the thing that lets something in this city navigate.
 *
 * No three.js, no module imports. It is built purely from the `terrain`
 * registry object (`streets`, `intersections`, `heightAt`), so it can be
 * exercised straight from node against 10-terrain-streets' field.js:
 *
 *   const g = buildLaneGraph({ streets: F.streets, intersections: F.intersections,
 *                              heightAt: F.heightAt });
 *
 * ---------------------------------------------------------------- the model
 *
 * NODE   one per intersection, at the crossing of a north-south and an
 *        east-west street centreline. 21 of them.
 *
 * EDGE   one per travel lane per block, DIRECTED, running node centre to node
 *        centre and laterally offset to that lane's centre. An edge is where a
 *        car belongs: sit on it and you are in the right lane, on the right
 *        side of the road, pointing the right way. Because both endpoints are
 *        node centres, a chain of edges is contiguous by construction and the
 *        intersection interior needs no geometry of its own — phase 2 owns how
 *        a car actually swings through the box.
 *
 * STOP LINE   a scalar arc-length on the edge, at each end: `stopLine.to` is
 *        where you must stop before entering the intersection ahead (the
 *        crossing street's half-roadway back from the far node), `stopLine.from`
 *        is where you have cleared the intersection behind you.
 *
 * TURN   connections are edge -> edge at a node, tagged straight / left /
 *        right / uturn. U-turns exist ONLY where an incoming edge has no
 *        straight continuation — i.e. the end of that street — because that is
 *        the only place a real driver has no choice.
 *
 * ------------------------------------------------------------- conventions
 *
 * -Z is north, +X is east. Right-hand traffic: a north-bound lane sits at
 * positive x offset from a north-south centreline; an east-bound lane sits at
 * positive z offset from an east-west centreline. That is exactly what
 * terrain.laneAt() reports (`side > 0` heads north on a NS street, east on an
 * EW street), so the two agree by construction.
 *
 * YAW. There are two yaw conventions in this codebase and they are PI apart.
 *   - terrain.laneAt() returns `heading = atan2(dir.x, -dir.z)`  (0 = north)
 *   - registry 'vehicles' drive/place/heroYaw use forward = (sin, 0, cos),
 *     i.e. `yaw = atan2(dir.x, dir.z)` (PI = north — the hero is seated at
 *     yaw = PI in a north-bound lane).
 * follow() emits the VEHICLES convention, because that is what its consumer
 * feeds straight into vehicles.place(). Both are on every edge as `yaw`
 * (vehicles) and `heading` (laneAt) so nobody has to guess.
 */

/* ------------------------------------------------------------------ util -- */

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/** Signed 2D cross product. > 0 means `b` is a RIGHT turn from `a`. */
const cross2 = (a, b) => a.x * b.z - a.z * b.x;
const dot2 = (a, b) => a.x * b.x + a.z * b.z;

/** Vehicles-convention yaw: forward = (sin(yaw), 0, cos(yaw)). */
const yawOf = (dir) => Math.atan2(dir.x, dir.z);
/** laneAt-convention heading: 0 = north (-Z). */
const headingOf = (dir) => Math.atan2(dir.x, -dir.z);

const wrapPi = (a) => {
  let v = (a + Math.PI) % TAU;
  if (v < 0) v += TAU;
  return v - Math.PI;
};

/**
 * Speed limit, m/s. `street.arterial` is dead — halfRoadNS/halfRoadEW only ever
 * return 7.4 or 6.2, so `halfRoad >= 8.0` is false on every street in the city.
 * Derive it here instead.
 */
function speedLimitFor(street) {
  if (street.tracks) return 9.0;          // ~20 mph — the cable-car street
  if (street.halfRoad >= 7.0) return 13.4; // ~30 mph — the wide east-west pair
  return 11.2;                             // ~25 mph — everything else
}

/* Turn cost, in seconds of penalty. Routing minimises time, not distance, so a
 * pursuer prefers a longer straight run to a slalom of left turns. */
const TURN_COST = { straight: 0, right: 1.6, left: 3.2, uturn: 9.0 };
const LANE_CHANGE_COST = 1.1;

/* =============================================================== the build */

/**
 * Build the directed lane graph from a terrain registry object.
 *
 * @param {object} terrain  needs `streets`, `intersections`; `heightAt` optional.
 * @returns {object} the navigation service published as registry 'navgraph'.
 */
export function buildLaneGraph(terrain) {
  if (!terrain || !Array.isArray(terrain.streets) || !Array.isArray(terrain.intersections)) {
    throw new Error('lanegraph: terrain.streets / terrain.intersections required');
  }
  const heightAt = typeof terrain.heightAt === 'function' ? terrain.heightAt : () => 0;

  /* ---- nodes ------------------------------------------------------------ */

  const nodes = [];
  const nodeById = new Map();
  const nodeByIJ = new Map();
  const ij = (i, j) => `${i},${j}`;

  for (const it of terrain.intersections) {
    const node = {
      id: `n${it.i}_${it.j}`,
      i: it.i, j: it.j,
      x: it.x, z: it.z, y: it.y != null ? it.y : heightAt(it.x, it.z),
      /** Half-extent of the intersection box along each world axis. */
      halfX: it.halfX, halfZ: it.halfZ,
      ns: it.ns, ew: it.ew,
      in: [], out: [],
      /** { from, to, kind, laneChange, cost } — populated below. */
      turns: [],
    };
    nodes.push(node);
    nodeById.set(node.id, node);
    nodeByIJ.set(ij(it.i, it.j), node);
  }

  /* ---- edges ------------------------------------------------------------ */

  const edges = [];
  const edgeById = new Map();

  /** Nodes on a street, in ascending order of the coordinate it runs along. */
  function nodesOn(street) {
    const isNS = street.axis === 'z';
    const list = nodes.filter((n) => (isNS ? n.i === street.index && n.ns === street
                                           : n.j === street.index && n.ew === street));
    // Fall back to a geometric match if the intersection didn't carry `ns`/`ew`.
    const use = list.length ? list : nodes.filter((n) => Math.abs((isNS ? n.x : n.z) - street.line) < 0.01);
    return use.sort((a, b) => (isNS ? a.z - b.z : a.x - b.x));
  }

  for (const street of terrain.streets) {
    const isNS = street.axis === 'z';
    const chain = nodesOn(street);
    if (chain.length < 2) continue;
    const speedLimit = speedLimitFor(street);

    for (const lane of street.lanes) {
      // side > 0 heads north (-Z) on a NS street, east (+X) on an EW street.
      const dir = isNS ? { x: 0, z: lane.side > 0 ? -1 : 1 }
                       : { x: lane.side > 0 ? 1 : -1, z: 0 };
      // `chain` ascends in the along-axis; walk it the way this lane travels.
      const forward = isNS ? dir.z > 0 : dir.x > 0;
      const seq = forward ? chain : chain.slice().reverse();
      const letter = isNS ? (lane.side > 0 ? 'N' : 'S') : (lane.side > 0 ? 'E' : 'W');

      for (let k = 0; k + 1 < seq.length; k++) {
        const a = seq[k], b = seq[k + 1];
        const ax = isNS ? street.line + lane.offset : a.x;
        const az = isNS ? a.z : street.line + lane.offset;
        const bx = isNS ? street.line + lane.offset : b.x;
        const bz = isNS ? b.z : street.line + lane.offset;
        const length = Math.hypot(bx - ax, bz - az);
        if (length < 1) continue;

        // The intersection box extends this far along the TRAVEL axis at each
        // end; the stop line sits on its near face.
        const clearFrom = isNS ? a.halfZ : a.halfX;
        const stopTo = isNS ? b.halfZ : b.halfX;

        const edge = {
          id: `${street.id}${letter}${lane.index}:${a.id}>${b.id}`,
          index: edges.length,
          street, streetId: street.id,
          axis: street.axis,              // 'z' = runs north-south
          line: street.line,
          lane,                            // { side, index, offset, width }
          laneIndex: lane.index,
          side: lane.side,
          laneOffset: lane.offset,
          laneWidth: lane.width,
          tracks: !!street.tracks,
          from: a, to: b,
          ax, az, bx, bz,
          length,
          dir,                             // unit, world
          yaw: yawOf(dir),                 // vehicles convention (PI = north)
          heading: headingOf(dir),         // laneAt convention (0 = north)
          speedLimit,
          /** Arc-lengths, measured from the edge start. */
          stopLine: {
            from: Math.min(clearFrom, length),          // clear of the box behind
            to: Math.max(0, length - stopTo),           // stop before the box ahead
          },
          /** Outgoing turn connections at `to`. Filled in below. */
          exits: [],
        };
        edge.stopLine.fromPoint = pointOn(edge, edge.stopLine.from);
        edge.stopLine.toPoint = pointOn(edge, edge.stopLine.to);
        edges.push(edge);
        edgeById.set(edge.id, edge);
        a.out.push(edge);
        b.in.push(edge);
      }
    }
  }

  /* ---- turn connections -------------------------------------------------- */

  let counts = { straight: 0, left: 0, right: 0, uturn: 0, laneChange: 0 };

  for (const node of nodes) {
    for (const inc of node.in) {
      // Classify every outgoing edge relative to the one arriving.
      const cand = [];
      let hasStraight = false;
      for (const out of node.out) {
        const d = dot2(inc.dir, out.dir);
        const c = cross2(inc.dir, out.dir);
        let kind;
        if (d > 0.9) kind = 'straight';
        else if (d < -0.9) kind = 'uturn';
        else kind = c > 0 ? 'right' : 'left';
        if (kind === 'straight') hasStraight = true;
        cand.push({ out, kind });
      }
      for (const { out, kind } of cand) {
        // U-turn only where it is real: the end of the street, where there is
        // no straight continuation to take instead.
        if (kind === 'uturn' && hasStraight) continue;
        const laneChange = kind === 'straight' && out.laneIndex !== inc.laneIndex;
        const conn = {
          from: inc, to: out, node, kind, laneChange,
          cost: TURN_COST[kind] + (laneChange ? LANE_CHANGE_COST : 0),
          /**
           * The lateral jump between where the incoming lane ends and where the
           * outgoing one begins — both are at the node CENTRE, but at different
           * lane offsets. This is the corner arc phase 2 has to synthesise; a
           * follower that ignores it snaps sideways by this much at every turn.
           * 0 for a straight-through in the same lane, up to ~5 m for a turn.
           */
          gap: Math.hypot(out.ax - inc.bx, out.az - inc.bz),
        };
        inc.exits.push(conn);
        node.turns.push(conn);
        counts[kind]++;
        if (laneChange) counts.laneChange++;
      }
    }
  }

  /* ---- geometry helpers --------------------------------------------------- */

  function pointOn(edge, s) {
    const t = edge.length > 0 ? clamp(s, 0, edge.length) / edge.length : 0;
    const x = edge.ax + (edge.bx - edge.ax) * t;
    const z = edge.az + (edge.bz - edge.az) * t;
    return { x, z, y: heightAt(x, z) };
  }

  /**
   * Closest point on the lane graph to (x, z). TOTAL — never null for finite
   * input. A pursuer will call this while the target is on a sidewalk, inside a
   * block, or out in the 10.4 m stub past the outermost intersection, and it has
   * to answer something sane every time.
   *
   * @returns {{edge, t, s, offset, distance, point}}
   *   t       0..1 along the edge (clamped)
   *   s       metres along the edge
   *   offset  signed lateral distance, +ve to the edge's RIGHT
   *   distance perpendicular-ish distance to the clamped closest point
   */
  function nearestEdge(x, z, filter) {
    let best = null, bestD2 = Infinity;
    for (const e of edges) {
      if (filter && !filter(e)) continue;
      const ex = e.bx - e.ax, ez = e.bz - e.az;
      const len2 = ex * ex + ez * ez;
      let t = len2 > 0 ? ((x - e.ax) * ex + (z - e.az) * ez) / len2 : 0;
      t = clamp(t, 0, 1);
      const px = e.ax + ex * t, pz = e.az + ez * t;
      const dx = x - px, dz = z - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 < bestD2) { bestD2 = d2; best = { edge: e, t, px, pz, dx, dz }; }
    }
    if (!best) return null;
    const e = best.edge;
    // Right of the direction of travel is (dir.z, -dir.x) rotated: for
    // forward (dx,dz) the right-hand normal in this axis convention is
    // (-dir.z, dir.x) — check: north (0,-1) -> right = (1, 0) = east. Correct.
    const offset = best.dx * -e.dir.z + best.dz * e.dir.x;
    return {
      edge: e,
      t: best.t,
      s: best.t * e.length,
      offset,
      distance: Math.sqrt(bestD2),
      point: { x: best.px, z: best.pz, y: heightAt(best.px, best.pz) },
    };
  }

  /* ---- routing ------------------------------------------------------------ */

  const routeCache = new Map();
  const ROUTE_CACHE_MAX = 512;
  const stats = { routeCalls: 0, routeHits: 0, searches: 0 };

  /**
   * Edge-based Dijkstra. Turn penalties live on the connection, so the search
   * has to be over edges, not nodes. 72 edges — a linear-scan frontier is
   * faster than a heap and has no allocation churn.
   */
  function search(fromEdge, toEdge) {
    stats.searches++;
    if (fromEdge === toEdge) return [fromEdge];
    const n = edges.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    dist[fromEdge.index] = 0;
    for (;;) {
      let u = -1, bd = Infinity;
      for (let i = 0; i < n; i++) if (!done[i] && dist[i] < bd) { bd = dist[i]; u = i; }
      if (u < 0) break;
      if (u === toEdge.index) break;
      done[u] = 1;
      const e = edges[u];
      const traverse = e.length / e.speedLimit;
      for (const c of e.exits) {
        const v = c.to.index;
        if (done[v]) continue;
        const nd = bd + traverse + c.cost;
        if (nd < dist[v]) { dist[v] = nd; prev[v] = u; }
      }
    }
    if (!Number.isFinite(dist[toEdge.index])) return null;
    const out = [];
    for (let i = toEdge.index; i !== -1; i = prev[i]) out.push(edges[i]);
    out.reverse();
    return out;
  }

  /**
   * THE ROUTE `search` CANNOT EXPRESS: A TARGET BEHIND YOU ON YOUR OWN EDGE.
   *
   * `search(e, e)` returns `[e]` — "you have arrived" — which is the right
   * answer when the thing you are chasing is further up the edge you are on,
   * and useless when it is behind you. There is no reverse gear in a lane graph
   * and a u-turn connection only exists where a street ends, so the honest
   * answer is the one a driver gives: go round the block and come back onto
   * this same edge.
   *
   * The chain is `[edge, ...the cheapest cycle back to edge]`. It is a real
   * route, so `Driver.pickNext` consumes it exactly like any other: it shifts
   * the leading edge, takes the exit toward the next one, and when the car
   * lands back on `edge` at the far end the trailing entry has already been
   * shifted off, so the route runs out on that edge and the existing
   * "carry straight on" branch takes over. Nothing special is needed there.
   *
   * Cached like every other route, keyed on the edge alone.
   */
  function loopRoute(fromEdge) {
    const e = resolveEdge(fromEdge);
    if (!e) return null;
    const key = `loop:${e.index}`;
    let path = routeCache.get(key);
    if (path === undefined) {
      let best = null, bestCost = Infinity;
      const traverse = e.length / e.speedLimit;
      for (const c of e.exits) {
        // A u-turn back onto the opposing lane is a legal exit where the graph
        // offers one, and it is by far the cheapest way back — it is allowed to
        // win here for exactly the same reason a driver would take it.
        const tail = c.to === e ? [] : search(c.to, e);
        if (!tail) continue;
        let cost = traverse + c.cost;
        for (const t of tail) cost += t.length / t.speedLimit;
        if (cost < bestCost) { bestCost = cost; best = c.to === e ? [e] : [e, ...tail]; }
      }
      path = best;
      if (routeCache.size >= ROUTE_CACHE_MAX) routeCache.delete(routeCache.keys().next().value);
      routeCache.set(key, path);
    }
    return path ? path.slice() : null;
  }

  /**
   * Every edge whose closest point is within `radius` of (x, z), nearest first.
   *
   * `nearestEdge` answers "which lane is this on", which is the wrong question
   * for a pursuer: the lane a fleeing car is in and the lane you can reach it
   * from soonest are routinely different edges of the same street, and the
   * opposing lane is often a whole block cheaper. Same shape as `nearestEdge`.
   */
  function nearEdges(x, z, radius = 14, max = 8) {
    const out = [];
    const r2 = radius * radius;
    for (const e of edges) {
      const ex = e.bx - e.ax, ez = e.bz - e.az;
      const len2 = ex * ex + ez * ez;
      let t = len2 > 0 ? ((x - e.ax) * ex + (z - e.az) * ez) / len2 : 0;
      t = clamp(t, 0, 1);
      const px = e.ax + ex * t, pz = e.az + ez * t;
      const dx = x - px, dz = z - pz;
      const d2 = dx * dx + dz * dz;
      if (d2 > r2) continue;
      out.push({
        edge: e, t, s: t * e.length,
        offset: dx * -e.dir.z + dz * e.dir.x,
        distance: Math.sqrt(d2),
        point: { x: px, z: pz, y: heightAt(px, pz) },
      });
    }
    out.sort((a, b) => a.distance - b.distance);
    return out.length > max ? out.slice(0, max) : out;
  }

  /** Cached shortest edge chain between two edges. Never handed out by reference. */
  function edgeRoute(fromEdge, toEdge) {
    stats.routeCalls++;
    const key = `${fromEdge.index}>${toEdge.index}`;
    let path = routeCache.get(key);
    if (path !== undefined) {
      stats.routeHits++;
    } else {
      path = search(fromEdge, toEdge);
      if (routeCache.size >= ROUTE_CACHE_MAX) routeCache.delete(routeCache.keys().next().value);
      routeCache.set(key, path);
    }
    return path ? path.slice() : null;
  }

  /**
   * route(fromXZ, toXZ) -> ordered, contiguous edge list (a fresh array each
   * call, safe to shift()). null only if the graph is genuinely disconnected.
   *
   * Designed for a pursuer to call EVERY FRAME against a MOVING target: the
   * cache is keyed on (from edge, to edge), not on position, so a target
   * drifting down one block is one cache hit per frame and the plan does not
   * flicker between equal-cost alternatives.
   *
   * Accepts {x,z}, [x,z], or an object already carrying an `edge` (a follow
   * state, or a nearestEdge result) — that last form skips the projection.
   */
  function route(from, to) {
    const a = resolveEdge(from);
    const b = resolveEdge(to);
    if (!a || !b) return null;
    return edgeRoute(a, b);
  }

  /** Same, but with the metadata a caller usually wants alongside the chain. */
  function routeInfo(from, to) {
    const a = resolveEdge(from), b = resolveEdge(to);
    if (!a || !b) return null;
    const path = edgeRoute(a, b);
    if (!path) return null;
    let length = 0, time = 0;
    for (const e of path) { length += e.length; time += e.length / e.speedLimit; }
    return { edges: path, fromEdge: a, toEdge: b, length, time, turns: path.length - 1 };
  }

  function resolveEdge(v) {
    if (!v) return null;
    if (v.index !== undefined && v.exits) return v;              // an edge itself
    if (v.edge) return v.edge;                                    // nearestEdge/follow state
    const x = Array.isArray(v) ? v[0] : v.x;
    const z = Array.isArray(v) ? v[1] : (v.z !== undefined ? v.z : v.y);
    if (!Number.isFinite(x) || !Number.isFinite(z)) return null;
    const near = nearestEdge(x, z);
    return near && near.edge;
  }

  /* ---- follow ------------------------------------------------------------- */

  /**
   * Make a follow state seated at the lane nearest (x, z).
   * opts: { speed, maxSpeed, accel, route }
   */
  function spawn(x, z, opts = {}) {
    const near = nearestEdge(x, z);
    if (!near) return null;
    return {
      edge: near.edge,
      s: near.s,
      speed: opts.speed != null ? opts.speed : 0,
      maxSpeed: opts.maxSpeed != null ? opts.maxSpeed : Infinity,
      accel: opts.accel != null ? opts.accel : 4.0,
      route: opts.route ? opts.route.slice() : null,
      goalS: opts.goalS != null ? opts.goalS : null,
      done: false,
      travelled: 0,
    };
  }

  /**
   * follow(state, dt) -> { x, z, y, yaw, speed, done, edge, s }
   *
   * Advances `state` (mutated in place) along its edge, hopping to the next
   * edge of `state.route` at the boundary, or — with no route — taking the
   * straight continuation when there is one and otherwise the first legal turn.
   * Deterministic: pass `state.pick(exits, state)` to choose differently.
   *
   * This is a KINEMATIC primitive: no collision, no signals, no yielding. It
   * exists so phase 2 has something correct to build behaviour on top of. It
   * does not touch any vehicle and nothing calls it yet.
   */
  function follow(state, dt) {
    let e = state.edge;
    if (!e) return null;
    const limit = Math.min(e.speedLimit, state.maxSpeed != null ? state.maxSpeed : Infinity);
    const accel = state.accel != null ? state.accel : 4.0;
    if (state.speed == null) state.speed = limit;
    state.speed += clamp(limit - state.speed, -accel * dt * 3, accel * dt);

    let remaining = state.speed * (dt || 0);
    let guard = 8;
    while (remaining > 0 && guard-- > 0) {
      const goal = state.goalS != null && (!state.route || state.route.length === 0)
        ? Math.min(state.goalS, e.length) : null;
      const stop = goal != null ? goal : e.length;
      if (state.s + remaining < stop) { state.s += remaining; remaining = 0; break; }
      remaining -= stop - state.s;
      state.s = stop;
      if (goal != null) { state.done = true; state.speed = 0; remaining = 0; break; }
      const next = advance(state, e);
      if (!next) { state.done = true; state.speed = 0; remaining = 0; break; }
      state.travelled += e.length;
      e = state.edge = next;
      state.s = 0;
    }

    const p = pointOn(e, state.s);
    return {
      x: p.x, z: p.z, y: p.y,
      yaw: e.yaw,              // vehicles convention: forward = (sin, 0, cos)
      heading: e.heading,      // laneAt convention
      speed: state.speed,
      edge: e, s: state.s, t: e.length > 0 ? state.s / e.length : 0,
      done: !!state.done,
    };
  }

  /** Choose the edge to leave `e` on, honouring the state's route if it has one. */
  function advance(state, e) {
    if (state.route && state.route.length) {
      // Consume the route entry we just finished, then take the next.
      while (state.route.length && state.route[0] === e) state.route.shift();
      const want = state.route[0];
      if (want && e.exits.some((c) => c.to === want)) return want;
      if (!want) return null;
      // The route lost contact (target moved, plan replaced mid-block): fall
      // through to the default rule rather than stopping dead.
      state.route = null;
    }
    if (!e.exits.length) return null;
    if (typeof state.pick === 'function') {
      const chosen = state.pick(e.exits, state);
      if (chosen) return chosen.to || chosen;
    }
    const straight = e.exits.find((c) => c.kind === 'straight' && !c.laneChange)
      || e.exits.find((c) => c.kind === 'straight');
    return (straight || e.exits[0]).to;
  }

  /* ---- debug / introspection ---------------------------------------------- */

  const graph = {
    version: 1,
    nodes, edges, nodeById, edgeById,
    nodeAt: (i, j) => nodeByIJ.get(ij(i, j)) || null,
    nearestEdge,
    nearEdges,
    route,
    routeInfo,
    edgeRoute,
    loopRoute,
    follow,
    spawn,
    pointOn,
    /** Vehicles-convention yaw for an arbitrary direction, for callers. */
    yawOf, headingOf,
    stats() {
      return {
        nodes: nodes.length,
        edges: edges.length,
        turns: nodes.reduce((n, v) => n + v.turns.length, 0),
        ...counts,
        maxTurnGap: +nodes.reduce((m, v) => v.turns.reduce((q, c) => Math.max(q, c.gap), m), 0).toFixed(2),
        streets: terrain.streets.length,
        cache: routeCache.size,
        routeCalls: stats.routeCalls,
        routeHits: stats.routeHits,
        searches: stats.searches,
      };
    },
    /** All-pairs reachability — the check that proves the turn rules are sane. */
    audit() {
      let pairs = 0, unreachable = 0, worst = null;
      for (const a of edges) for (const b of edges) {
        pairs++;
        const p = search(a, b);
        if (!p) { unreachable++; if (!worst) worst = [a.id, b.id]; }
      }
      const outside = edges.filter((e) => !inside(e.ax, e.az) || !inside(e.bx, e.bz)).map((e) => e.id);
      return { pairs, unreachable, worst, outsideDistrict: outside };
    },
  };

  const D = terrain.district || (terrain.roadNetwork && terrain.roadNetwork.district) || null;
  function inside(x, z, m = 0.01) {
    if (!D) return true;
    return x >= D.minX - m && x <= D.maxX + m && z >= D.minZ - m && z <= D.maxZ + m;
  }
  graph.district = D;
  graph.inside = inside;

  return graph;
}

export default buildLaneGraph;
