/**
 * 90-police / pursuit.js
 *
 * WHERE DOES THIS UNIT GO THIS FRAME?
 *
 * No three.js, no registry, no module imports — it is handed the lane graph, a
 * driver from traffic.js and a target state, and it plants a route. Everything
 * about how a car then drives that route (corner arcs, braking, the junction
 * box rules) belongs to traffic.js and is not touched.
 *
 * ------------------------------------------------------------------ the plan
 *
 * Every frame, for every unit:
 *
 *   1. AIM. A trailing unit aims at the player. A cutting unit aims at where
 *      the player WILL be — position plus heading times its own lead time —
 *      which on a grid is the whole of "cut them off": the plan resolves to a
 *      junction the player is about to cross, reached from a street they are
 *      not on.
 *   2. PICK AN APPROACH EDGE. Not `nearestEdge`: the lane the target is in and
 *      the lane you can reach soonest are routinely different edges of the same
 *      street, and the opposing lane is often a whole block cheaper. Every edge
 *      within a few metres of the aim point is costed and the cheapest wins.
 *   3. ROUTE. `graph.route` is cached on (from edge, to edge), which is what
 *      makes re-planning against a moving target free — phase 2 measured 10,798
 *      re-routes at 898 cache hits per 900 calls and 5.3 ms total.
 *   4. COMMIT, WITH HYSTERESIS. Near a lane boundary the target's nearest edge
 *      flickers between two answers, and every flicker would re-pick the exit
 *      the car is braking for — which reads as a police car dithering at every
 *      junction. A new first move has to survive HOLD seconds before it is
 *      taken, except on the frame the unit lands on a new edge, where there is
 *      nothing to be loyal to and the fresh plan wins outright.
 *
 * ------------------------------------------- the case the search cannot state
 *
 * `route(e, e)` returns `[e]` — "you have arrived". True if the target is up
 * the edge you are on, useless if it is BEHIND you: carrying straight on drives
 * away from them at closing speed. There is no reverse gear on a lane graph, so
 * the answer is `graph.loopRoute(edge)`: the cheapest cycle that leaves this
 * edge and comes back onto it, which is a u-turn where the graph offers one and
 * a lap of the block where it does not. Same shape as any other route, consumed
 * by the same `pickNext`.
 */

/** Seconds a new first move must hold before the unit commits to it. */
const HOLD = 0.15;
/** Metres of the target's own edge that count as "already ahead of me". */
const AHEAD_MARGIN = 6;
/** How far off the aim point an approach lane may be before it is not one. */
const APPROACH_RADIUS = 18;

export function createPursuit(graph) {
  const stats = {
    plans: 0, commits: 0, loops: 0, sameEdgeAhead: 0, noRoute: 0, cutPlans: 0,
  };

  /**
   * Cost, in seconds, of getting this unit onto `cand` — and the chain that
   * does it. Returns null when the graph cannot connect the two.
   */
  function costTo(a, cand) {
    const e = a.edge;
    if (cand.edge === e) {
      if (cand.s > a.s + AHEAD_MARGIN) {
        // Straight up our own lane. `[e]` is exactly what route(e,e) gives and
        // traffic.js already reads it as "carry on".
        stats.sameEdgeAhead++;
        return { cost: (cand.s - a.s) / e.speedLimit, chain: [e] };
      }
      const loop = graph.loopRoute(e);
      if (!loop) return null;
      let t = 0;
      for (const x of loop) t += x.length / x.speedLimit;
      stats.loops++;
      // A lap of the block to get at something behind you is expensive and
      // should lose to any approach edge that is genuinely closer — it is
      // priced honestly, not penalised.
      return { cost: t, chain: loop };
    }
    const info = graph.routeInfo(e, cand.edge);
    if (!info) return null;
    // routeInfo times whole edges; we start part way down ours and stop part
    // way down theirs.
    const cost = info.time - a.s / e.speedLimit + cand.s / cand.edge.speedLimit;
    return { cost: Math.max(0, cost), chain: info.edges };
  }

  /**
   * Plan one unit. `rec` is the police module's unit record (it owns the
   * hysteresis fields), `a` the traffic.js driver, `t` the target state.
   */
  function plan(rec, a, t, dt) {
    if (!a || !a.edge) return null;
    stats.plans++;
    // Mid-corner there is nothing to decide: the connection is committed and the
    // arc is being driven. Re-planning here would only fight it.
    if (a.phase !== 'edge') { rec.lastEdge = null; return null; }

    const lead = rec.lead || 0;
    if (lead > 0) stats.cutPlans++;
    const dirS = t.dir || 1;
    const ax = t.x + Math.sin(t.yaw) * dirS * t.speed * lead;
    const az = t.z + Math.cos(t.yaw) * dirS * t.speed * lead;

    let cands = graph.nearEdges(ax, az, APPROACH_RADIUS, 6);
    if (!cands.length) {
      const n = graph.nearestEdge(ax, az);
      if (n) cands = [n];
    }
    let best = null;
    for (const c of cands) {
      const r = costTo(a, c);
      if (!r) continue;
      // A lane whose closest point is 12 m from the target is a worse approach
      // than one 2 m from it, even if the drive is the same length.
      const score = r.cost + c.distance / 7;
      if (!best || score < best.score) best = { ...r, score, cand: c };
    }
    if (!best) { stats.noRoute++; return null; }

    // Keep the freshest plan on the driver at all times: if it lands on a new
    // edge inside traffic.js's own step, pickNext runs there and must see a
    // route that starts where the car actually is.
    a.route = best.chain;

    const next = best.chain.length > 1 ? best.chain[1] : null;
    const landed = rec.lastEdge !== a.edge;
    if (landed) rec.hold = HOLD;                 // nothing to be loyal to
    else if (next !== rec.committedNext) rec.hold += dt;
    else rec.hold = 0;

    if (landed || (next !== rec.committedNext && rec.hold >= HOLD)) {
      rec.committedNext = next;
      rec.lastEdge = a.edge;
      rec.hold = 0;
      a.pickNext();
      stats.commits++;
    }
    return best;
  }

  return { plan, stats, graph };
}

export default createPursuit;
