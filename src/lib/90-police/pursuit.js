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

/* ------------------------------------------------------- getting past traffic
 *
 * Running reds took the pursuer's stopped fraction from 32.3% to 13.3%. What is
 * left is not the signals and it is not the speed cap: measured over a 90 s
 * chase, a unit whose cruise is 19.6 m/s averaged 7.1 m/s, and the reasons it
 * was stopped were carInFront (1161 frames), boxBusy (1444) and noRoom (779).
 * It is queuing.
 *
 * traffic.js already knows how to go round something — but `updatePass` only
 * fires when the obstacle has been MOTIONLESS for PASS_STILL seconds, which is
 * the right rule for a wreck and useless behind a bus doing 8 m/s. A police car
 * with its lights on does not queue behind moving traffic; it uses the other
 * side of the road.
 *
 * So this drives the SAME field the pass manoeuvre uses — `agent.passLat`,
 * which traffic.js eases the car across per metre travelled — under a policy of
 * our own, with its own safety test. Nothing in traffic.js changes: it goes on
 * braking for whatever the offset cone sees, so the overtake cannot drive
 * through anything, and the moment the lane ahead stops being clear the offset
 * unwinds.
 */
/** Give up on an overtake if the car has not got past in this long. */
const OVERTAKE_MAX = 9;
/** How far to the side, metres. Half a lane plus a body — traffic.js's PASS_LAT. */
const OVERTAKE_LAT = 2.55;
/** Nothing may be coming the other way inside this many metres of the lane we borrow. */
const OVERTAKE_CLEAR = 42;
/** ...and nothing stopped or going our way inside this many. */
const OVERTAKE_NEAR = 13;
/** A blocker has to be there this long before we pull out — no swaying. */
const OVERTAKE_DEBOUNCE = 0.35;
/** After an abandoned overtake, wait this long before trying again. */
const OVERTAKE_COOL = 1.5;
/** Only bother when we are down to this fraction of our own cruise. */
const OVERTAKE_WHEN = 0.62;
/** How far up the road a blocker counts — traffic.js's own cone reach, LOOK. */
const BLOCK_REACH = 30;

/**
 * START THE SIDEWAYS MOVE OF A CAR THAT IS NOT MOVING FORWARDS.
 *
 * This is the difference between an overtake that exists in a field and an
 * overtake that happens on the road, and it cost the pursuit twenty seconds at
 * a time until it was found.
 *
 * traffic.js eases a car across per METRE TRAVELLED — `step = PASS_PER_M *
 * lastAdvance` — and it knows perfectly well that a stopped car has no metres
 * to ease on, so it has an escape hatch: `if (crossing && speed < 0.6) step +=
 * PASS_CREEP * dt`. But `crossing` is `pass || |jitterNow - jitter| > 0.05`,
 * and `pass` is traffic.js's OWN manoeuvre state, which a police overtake does
 * not set. So for us the hatch opens only once the car has already drifted
 * 5 cm sideways — which it can only do by travelling, which is the thing it
 * cannot do. Setting `passLat` on a stopped car did nothing at all.
 *
 * Measured before this: units sat behind a stopped car for 21.2 s with
 * `passLat` already at -2.55 and `jitterNow` still on the lane centre, timing
 * the manoeuvre out at OVERTAKE_MAX and starting it again for ever. Those
 * stalls were the whole of the "stopped for no reason" bucket — 8,584 of the
 * 13,871 frames a unit spent under 1 m/s, more than the red lights, the box
 * rules and the queue put together.
 *
 * One nudge past the threshold hands the manoeuvre to traffic.js's own creep at
 * traffic.js's own rate. We do not move the car; we make it eligible to be
 * moved by the code that was already written to move it.
 *
 * `a.pass` is deliberately NOT set instead. That would arm `crossing` too, but
 * it hands the manoeuvre's lifetime to `updatePass`, which abandons a pass the
 * moment its blocker starts moving (`stillFor(o) < 0.4`) — and going round
 * MOVING traffic is exactly what a police overtake is for and an ordinary car's
 * is not.
 */
function armLateral(a, want) {
  const j = a.jitter || 0;
  const now = a.jitterNow || 0;
  if (Math.abs(now - j) > 0.05) return false;          // already armed
  /* SET it, do not add to it. Adding 0.06 to a car sitting at jitter - 0.04
     lands on jitter + 0.02, which is still inside the 0.05 dead band and still
     not armed — the bug this whole function exists to avoid, one level down. */
  a.jitterNow = j + Math.sign(((j + want) - now) || 1) * 0.06;
  return true;
}

/** Seconds a new first move must hold before the unit commits to it. */
const HOLD = 0.15;
/** Metres of the target's own edge that count as "already ahead of me". */
const AHEAD_MARGIN = 6;
/** How far off the aim point an approach lane may be before it is not one. */
const APPROACH_RADIUS = 18;

export function createPursuit(graph) {
  const stats = {
    plans: 0, commits: 0, loops: 0, sameEdgeAhead: 0, noRoute: 0, cutPlans: 0,
    overtakes: 0,
    /* WHY AN OVERTAKE DID NOT START, counted only on the frames where the unit
       was stationary and therefore actually needed one. Without this the only
       observable is "the car is stopped and no rule is holding it", which is
       what sent the last investigation to the wrong place twice. */
    declined: { noBlock: 0, movingOn: 0, debounce: 0, notClear: 0, cooling: 0, corner: 0 },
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

  /**
   * Steer one pursuing unit out from behind slow traffic, or unwind it.
   *
   * @param rec    the unit record (owns `lat`, `passing`, `passFor`, `cool`)
   * @param a      the traffic.js driver
   * @param dt     seconds
   * @param world  every solid vehicle — `vehicles.all`
   * @param onRoad optional (x,z) -> is there carriageway there
   */
  function overtake(rec, a, dt, world, onRoad) {
    const stand = () => { rec.lat = 0; rec.passing = null; rec.passFor = 0; a.passLat = 0; };
    // Only count a refusal when the unit is stopped: an overtake declined by a
    // car doing 15 m/s is the rule working, not a stall to explain.
    const stalled = Math.abs(a.speed || 0) < 1;
    const no = (why) => { if (stalled) stats.declined[why]++; return false; };
    if (a.phase !== 'edge') { stand(); return no('corner'); }
    const pose = a.pos || a.pose();
    const sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
    const cruise = a.edge.speedLimit * (a.limitScale || 1);
    const rel = (o) => {
      const dx = o.x - pose.x, dz = o.z - pose.z;
      return { fwd: dx * sy + dz * cy, lat: dx * cy - dz * sy };
    };

    /* Is the lane we are borrowing (or about to) clear? Nothing within
       OVERTAKE_CLEAR metres of the offset line, in either direction, and tarmac
       under the first few car lengths of it. */
    const laneClear = (lat, ignore) => {
      for (const o of world) {
        if (o === a.v || o === ignore || !o.spec) continue;
        const r = rel(o);
        if (r.fwd < -5 || r.fwd > OVERTAKE_CLEAR) continue;
        if (Math.abs(r.lat - lat) > 2.3) continue;
        /* A CAR COMING AT YOU AND A CAR SITTING THERE ARE NOT THE SAME HAZARD.
           The first version needed the borrowed lane clear for 42 m of anything
           at all — and at a red light the borrowed lane is a queue, so a police
           car could never get past the one thing it most needs to get past.
           Something head-on has to be a long way off; something stopped or
           travelling with us only has to be far enough not to be sideswiped,
           because the cone brake in traffic.js is what stops us hitting it. */
        const osp = Math.abs(o.speed || 0);
        const headOn = osp > 1.5
          && (Math.sin(o.yaw) * sy + Math.cos(o.yaw) * cy) * Math.sign(o.speed || 1) < -0.5;
        if (headOn) return false;
        if (r.fwd < OVERTAKE_NEAR) return false;
      }
      if (onRoad) {
        for (const d of [0, 9, 18]) {
          // Right of forward (sin, cos) is (-cos, sin) — offsetPose's own normal.
          const x = pose.x + sy * d - cy * lat;
          const z = pose.z + cy * d + sy * lat;
          if (!onRoad(x, z)) return false;
        }
      }
      return true;
    };

    /* ---- already going round something ---------------------------------- */
    if (rec.passing) {
      rec.passFor += dt;
      const r = rel(rec.passing);
      const done = rec.passFor > OVERTAKE_MAX
        || r.fwd < -(a.half + 1.0)                 // it is behind us now
        || !laneClear(rec.lat, rec.passing);       // somebody wants that lane
      if (done) { const clean = r.fwd < -(a.half + 1.0); stand(); rec.cool = clean ? 0 : OVERTAKE_COOL; return false; }
      a.passLat = rec.lat;
      // Idempotent: a no-op once the car is off the lane centre, and the one
      // thing that gets it moving if it came to a stop mid-manoeuvre.
      armLateral(a, rec.lat);
      return true;
    }
    if (rec.cool > 0) { rec.cool -= dt; return no('cooling'); }

    /* ---- worth starting one? --------------------------------------------
     * THE FLOOR IS THE CAR YOU ARE ACTUALLY TOUCHING. This search used to start
     * at fwd > 0.5 m, and a unit that has crept up to a stopped car's bumper
     * sits at fwd = 0.4 — so the one obstacle it most needed to go round was
     * the one obstacle it could not see, and no overtake ever started. Measured:
     * a unit stationary 0.4 m off a stopped car for 20 s while the gap to the
     * player went from 95 m to 260 m. Anything in front of our own nose counts;
     * `o === a.v` already excludes ourselves. */
    /* ASK THE BRAKE WHAT IT IS BRAKING FOR, rather than guessing.
     *
     * traffic.js publishes `a.blockedBy` — the vehicle its own forward cone
     * picked this frame — and that cone reaches LOOK = 30 m and widens to about
     * 3.1 m of lateral at full range. This search reached 24 m in a 1.9 m
     * corridor, so the car that was actually costing the pursuit its speed was
     * routinely one this could not see: a queue 27 m up the road brakes us to
     * ~11 m/s through `approach()` long before it enters the window, and the
     * unit then trails along at traffic speed with no blocker on the books and
     * no overtake ever attempted. Measured over a 40 s chase: 4 units, mean
     * 8.4 m/s against a cruise of 22, and 7 overtakes in the whole run.
     *
     * The fallback scan stays for the case the cone has nothing (mid-corner,
     * or a blocker just off the cone's axis) and now reaches the same 30 m. */
    let block = null;
    const braking = a.blockedBy;
    if (braking && braking !== a.v && braking.spec) {
      const r = rel(braking);
      if (r.fwd > -0.5 && r.fwd < BLOCK_REACH && Math.abs(r.lat) < 3.4) {
        block = { o: braking, fwd: r.fwd, speed: Math.abs(braking.speed || 0) };
      }
    }
    if (!block) {
      for (const o of world) {
        if (o === a.v || !o.spec) continue;
        const r = rel(o);
        if (r.fwd < -0.5 || r.fwd > BLOCK_REACH) continue;
        if (Math.abs(r.lat) > 1.9) continue;       // our own lane, our own axis
        if (!block || r.fwd < block.fwd) block = { o, fwd: r.fwd, speed: Math.abs(o.speed || 0) };
      }
    }
    if (!block) { rec.blockedFor = 0; return no('noBlock'); }
    if (block.speed > cruise * OVERTAKE_WHEN || a.speed > cruise * OVERTAKE_WHEN) {
      rec.blockedFor = 0;
      return no('movingOn');
    }
    rec.blockedFor = (rec.blockedFor || 0) + dt;
    if (rec.blockedFor < OVERTAKE_DEBOUNCE) return no('debounce');

    const want = a.edge.side > 0 ? -OVERTAKE_LAT : OVERTAKE_LAT;
    if (!laneClear(want, block.o)) return no('notClear');
    rec.passing = block.o;
    rec.passFor = 0;
    rec.blockedFor = 0;
    rec.lat = want;
    a.passLat = want;
    armLateral(a, want);
    stats.overtakes = (stats.overtakes || 0) + 1;
    return true;
  }

  return { plan, overtake, stats, graph };
}

export default createPursuit;
