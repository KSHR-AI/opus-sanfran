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
/** How far up the road a blocker counts. See the negative result in overtake(). */
const BLOCK_REACH = 24;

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

/* --------------------------------------------------- arriving on the target
 *
 * THE UNIT THAT CAUGHT THE PLAYER AND KEPT DRIVING.
 *
 * Everything above is about getting a car to where the player is. Nothing was
 * about what it does when it gets there, and a lane-following AI with no
 * terminal state does the only thing it knows: it carries on at cruise. Traced
 * against a player parked mid-block on the x = 0 street, one second apart:
 *
 *     t=22  gap 13.8   speed 12.1   route 1
 *     t=23  gap  1.7   speed 15.3   route 4      <- straight past, at 15 m/s
 *     t=24  gap 15.5   speed 12.0   route 4
 *     ...   gap 81.8 by t=34, having driven a lap of the block
 *
 * `route 1 -> route 4` is `loopRoute` firing: the moment the unit is ahead of
 * the target on its own lane there is no forward plan, so `costTo` prices a lap
 * of the block and takes it. That is the right recovery for an overshoot and
 * the wrong thing to do at the end of a chase, and it is why the arrest was
 * unreachable rather than merely rare — the bust needs BUST_HOLD (1.2 s) of
 * continuous contact inside BUST_RADIUS (5.6 m), and a car at 15 m/s is inside
 * a 5.6 m ball for 0.75 s. `police.stats.contact` was 0 for the whole session.
 *
 * WHAT THIS DOES. Inside CLOSE_IN metres the unit stops driving to the route's
 * speed limit and drives to the TARGET'S pace instead, converging on a standoff
 * a little inside the bust radius:
 *
 *     want = targetSpeed + CLOSE_GAIN * (gap - STANDOFF)
 *
 * which is self-limiting in exactly the way this needs. Against a player doing
 * 15 m/s it asks for 22 m/s at a 10 m gap — i.e. it does not slow down at all,
 * and the cap is still the pursuit's own scale. Against a player who has
 * stopped it asks for 7 m/s at 10 m, 1 m/s at 5 m, and 0 at the standoff. So a
 * unit only ever comes to rest on somebody who is already stationary, which is
 * the same condition BUST_SPEED encodes, and a chase at speed is untouched.
 *
 * A UNIT MAY STOP NOSE-TO-NOSE IN THE OPPOSING LANE, and that is deliberate.
 * The gap is Euclidean and takes no view on which lane the unit approached
 * from, so a car coming the other way at a stopped player stops in front of
 * them rather than sweeping past. That is what being cut off looks like, it
 * ends the pursuit in an arrest a second later, and every unit stands down and
 * gets its speed back the same frame.
 *
 * IT DOES NOT COME TO REST IN A JUNCTION. Past the stop line the car is
 * committed and the box is the one place nothing may stop — that is the rule
 * that keeps the district from seizing — so the ask is floored at CLEAR_BOX
 * until it is out the far side. Mid-corner nothing is clamped at all: the arc's
 * own speed governs there and `cruise` is not consulted.
 */
/** Gap at which a unit stops driving to the route and starts driving to you.
 *  Wider = it locks onto your pace from further back and rides you harder,
 *  rather than route-cruising until it is almost on top of you. */
const CLOSE_IN = 34;
/** The speed a pursuing cruiser is entitled to ANYWHERE, m/s, whatever the
 *  posted limit of the street it happens to be on. The player's car tops out at
 *  11/0.45 = 24.4 m/s, so this has to clear that with enough margin to actually
 *  reel someone in rather than merely keep pace. See closeIn().
 *
 *  WHY 36 AND NOT 30. 30 is a 5.6 m/s advantage, and a pursuit does not spend
 *  its life at its entitlement: it corners, it queues, it restarts. Measured
 *  over a driven 30 s chase the pack realised 10.4 of 30 — and even a PERFECT
 *  30 is not enough arithmetic to win item 1, because closing 100 m of head
 *  start at 5.6 m/s takes 18 s of unbroken straight and this district's longest
 *  street is 16 s at the player's terminal speed. The margin has to survive
 *  being spent. 36 buys 11.6 m/s of closing, i.e. a block of head start every
 *  6.5 s, which is enough that an imperfect pursuit still converges.
 *
 *  It is not a licence to corner harder: `capsFor` in traffic.js scales the
 *  posted-limit term of a corner and NEVER the curvature term, so an arc is
 *  taken at exactly the same speed at 36 as at 30, and the approach brake to
 *  one is unchanged. All of this number is spent on straights, which is the
 *  half of the chase the player wins by flooring it — and none of it on the
 *  half the player wins by driving well. */
const PURSUIT_MIN_SPEED = 36;
/**
 * WHAT 36 COSTS AT THE OTHER END, AND THE TWO CEILINGS THAT PAY IT BACK.
 *
 * 36 is the number that made "they never catch you" false. It also made "you can
 * get away by driving well" false, and for a reason that is arithmetic and not
 * taste: the escape gate is 105 m of daylight HELD for 7 s, and a flat 48%
 * speed advantage erases 105 m of daylight in about three seconds. Measured, by
 * a critic driving it: the gap was opened to 99 m at t=4.1 and was back to
 * 24.6 m at t=7.2 with the nearest unit reading 35.13 m/s. Nothing the player
 * does with the wheel survives that, so item 3 was unwinnable — which is exactly
 * as broken as item 1 was.
 *
 * So the entitlement is not one number, it is three, chosen by what the pursuit
 * CURRENTLY KNOWS. `rec.losing` and `rec.blind` are written by 90-police, which
 * owns both facts.
 *
 *   36  THEY HAVE YOU. Every unit is inside the evade radius. Unchanged; this
 *       is the run-down and it is the whole of item 1.
 *
 *   26  THEY ARE LOSING YOU BUT CAN STILL SEE YOU. `losing` is a fact about the
 *       WHOLE pursuit — tickEscape clears it the moment the NEAREST unit is
 *       inside EVADE_REGAIN — so this can only ever apply when every unit is
 *       past 85 m. 26 is a shade over the hero car's 24.4 terminal: a straight
 *       is still slowly lost by the player, but it is lost over twenty seconds
 *       and not three, which is long enough for a 7 s hold to fill. NOTE THIS IS
 *       A CEILING AND NOT A FLOOR. The critic's patch wrote it as another term
 *       of the same Math.max, which on the 13.4 streets leaves chaseScale 2.6 =
 *       34.8 m/s untouched and fixes nothing on the wide pair.
 *
 *   18  THEY ARE LOSING YOU AND CANNOT SEE YOU. A unit with no line of sight is
 *       driving to where you WERE (90-police feeds plan() the last-seen point),
 *       and it does that at a searching speed rather than a pursuit speed. This
 *       is the one that actually makes item 3 reachable, and it is the one the
 *       bar names: "corners, the slow street, breaking line of sight."
 *
 * WHY THE CEILINGS CANNOT TOUCH ITEM 1. The critic's flee traces close the gap
 * head-on, not from behind: 145 -> 85 m in 3.2 s while the player held 24.3
 * is a 19 m/s net closure that no tail can produce — it is a cut unit ahead and
 * the player driving into it, and the cop-speed column over those samples reads
 * 20.5, 21.5, 22.8. Both ceilings are ABOVE what the pack realises on that
 * geometry, so they take nothing off it; and a unit on the same street as the
 * player, ahead or behind, is by construction never `blind`.
 */
const PURSUIT_LOST_SPEED = 26;
const PURSUIT_SEARCH_SPEED = 18;
/** ...and the gap it settles at. Inside BUST_RADIUS, so contact actually holds. */
const STANDOFF = 4.2;
/** How hard it converges on that, per second. */
const CLOSE_GAIN = 1.2;
/** Nothing stops in a box it has already entered. Metres per second. */
const CLEAR_BOX = 4.0;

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
    /* Frames a unit spent driving to the target's pace rather than the route's
       speed limit, and frames it spent held at the standoff. `standoff` being
       0 for a whole session is the signature of the bug closeIn() exists for:
       units that reach the player and drive on past. */
    closing: 0, standoff: 0,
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
   * Drive the last twenty metres of the chase. See the block comment above.
   *
   * @param rec  the unit record — owns `chaseScale` (the scale it pursues at,
   *             which this must not overwrite) and `standoff`
   * @param a    the traffic.js driver
   * @param t    the target state
   * @param gap  metres from the unit to the target
   * @returns    true when the unit is being held back, i.e. it has arrived
   */
  function closeIn(rec, a, t, gap) {
    /* A PURSUIT SPEED IS ABSOLUTE, NOT A MULTIPLE OF THE STREET.
     *
     * chaseScale multiplies the posted limit, and the limit is not uniform:
     * this district runs 9.0 on the cable-car street, 11.2 on most, 13.4 on the
     * wide pair. The hero street — the one a player actually drives — is the
     * 9.0. At chaseScale 2.6 that capped a cruiser at 23.4 m/s against a car
     * whose terminal speed is 11/0.45 = 24.4, so on the only street that
     * mattered the police were permanently 1 m/s slower and could nothing but
     * fall behind. Raising the multiple did not fix it; the multiple was the
     * bug. A police car in pursuit drives at a police car's speed wherever it
     * is, so the scale is floored to whatever buys PURSUIT_MIN_SPEED here.
     *
     * This is a floor on the ENTITLEMENT, not on what is driven: closeIn still
     * clamps down to the target's pace inside CLOSE_IN, corners are still
     * governed by the arc, and traffic and the box rules are untouched. It only
     * removes the case where a slow street makes the chase unloseable-in-reverse. */
    const lim = (a.edge && a.edge.speedLimit) || 13;
    let scale = Math.max(rec.chaseScale || a.limitScale || 1, PURSUIT_MIN_SPEED / lim);
    /* ...and the two ceilings that pay 36 back. See PURSUIT_LOST_SPEED. These
       are Math.min, i.e. absolute speeds like the floor above and not another
       multiple of a street: a ceiling written as a floor is not a ceiling. */
    const ceiling = rec.blind ? PURSUIT_SEARCH_SPEED : rec.losing ? PURSUIT_LOST_SPEED : 0;
    if (ceiling) scale = Math.min(scale, ceiling / lim);
    /* Mid-corner `cruise` is not consulted — `arc.speedAt` governs — so there
       is nothing to clamp and writing limitScale there would only be a value
       the next edge inherits. */
    if (!(gap < CLOSE_IN) || a.phase !== 'edge' || !a.edge) {
      a.limitScale = scale;
      rec.standoff = false;
      return false;
    }
    let want = t.speed + CLOSE_GAIN * (gap - STANDOFF);
    if (a.next && a.s > a.stopS - 1.0) want = Math.max(want, CLEAR_BOX);
    const asked = Math.max(0, want) / (a.edge.speedLimit || 13);
    a.limitScale = Math.min(scale, asked);
    stats.closing++;
    rec.standoff = asked < scale;
    if (rec.standoff) stats.standoff++;
    return rec.standoff;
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
    /* HOW MUCH ROOM A STANDING CAR IN THE BORROWED LANE HAS TO LEAVE.
     *
     * OVERTAKE_NEAR is a margin for a car that is MOVING into the space it is
     * about to take. A pursuer that has already come to a complete stop is not
     * about to take any space at all — it is going to creep, at PASS_CRAWL's
     * 2.2 m/s, behind traffic.js's own cone, which brakes for whatever is in
     * the borrowed lane once the car is offset into it and hard-stops at
     * GAP_MIN. Holding a stopped car to a 13 m window there is asking it to
     * prove the manoeuvre is unnecessary before it may start.
     *
     * This was the last stall left. Traced one sample per 0.5 s: a unit sat at
     * 0.0 m/s for three continuous seconds, 6.4 m off the bumper of a car that
     * was itself stopped, with no hold rule on it at all and 6.2 m of its own
     * road left — cycling debounce (149 stalled frames) -> notClear (69) ->
     * cooling (85) and never once starting. Head-on is untouched: something
     * coming the other way still has to be a long way off, and that is the test
     * that stops this driving into anybody. */
    const nearGap = stalled ? 6.5 : OVERTAKE_NEAR;
    /* AND HOW FAR OFF SOMETHING COMING THE OTHER WAY HAS TO BE.
     *
     * 42 m is sized for pulling out at speed, where the closing rate with
     * oncoming traffic is 40-50 m/s and the manoeuvre is committed for several
     * seconds. A unit crawling out from behind a stopped queue is a different
     * manoeuvre with different arithmetic: it is doing 2-6 m/s, it is offset
     * inside one car length, and it can be back on its own side in under a
     * second — traffic.js unwinds `passLat` per metre travelled and this
     * function drops the manoeuvre the frame the lane stops being clear.
     *
     * Holding the crawl to the speed manoeuvre's window is what made
     * `declined.notClear` the single largest refusal once the stop-line holds
     * were dealt with: 293 stalled frames in one 30 s chase, on a two-way grid
     * where the borrowed lane is almost never clear of oncoming for 42 m. The
     * closing arithmetic at 4 m/s against an 11 m/s oncoming car gives 1.2 s of
     * warning at 18 m, and the forward cone — which is what actually stops this
     * hitting anything — reaches 30 m. */
    const oncomingClear = Math.abs(a.speed || 0) < 6 ? 18 : OVERTAKE_CLEAR;
    const laneClear = (lat, ignore) => {
      for (const o of world) {
        if (o === a.v || o === ignore || !o.spec) continue;
        const r = rel(o);
        if (r.fwd < -5 || r.fwd > oncomingClear) continue;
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
        if (r.fwd < nearGap) return false;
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
    /* A STOPPED CAR HAS NOTHING TO SWAY.
     *
     * The cooldown exists so an abandoned overtake is not restarted the next
     * frame, which on a MOVING car reads as weaving. On a car that has come to
     * a standstill it is dead time and nothing else: the reason it wanted the
     * other lane has not gone away, it is not going anywhere until it gets it,
     * and there is no lateral motion to look wrong. Measured over a 40 s driven
     * chase, `declined.cooling` was the single largest reason an overtake did
     * not start ON THE FRAMES A UNIT WAS ACTUALLY STATIONARY — 1,045 of them in
     * one run, 1,215 in another, across four units.
     *
     * The retry is not free-running: `blockedFor` still has to clear
     * OVERTAKE_DEBOUNCE and `laneClear` still has to say yes, so the fastest
     * this can re-attempt is every 0.35 s and it can no more drive through
     * something than before. */
    if (rec.cool > 0) {
      rec.cool -= dt * (Math.abs(a.speed || 0) < 1 ? 4 : 1);
      if (rec.cool > 0) return no('cooling');
    }

    /* ---- worth starting one? --------------------------------------------
     * THE FLOOR IS THE CAR YOU ARE ACTUALLY TOUCHING. This search used to start
     * at fwd > 0.5 m, and a unit that has crept up to a stopped car's bumper
     * sits at fwd = 0.4 — so the one obstacle it most needed to go round was
     * the one obstacle it could not see, and no overtake ever started. Measured:
     * a unit stationary 0.4 m off a stopped car for 20 s while the gap to the
     * player went from 95 m to 260 m. Anything in front of our own nose counts;
     * `o === a.v` already excludes ourselves. */
    /* A NEGATIVE RESULT, SO IT IS NOT RE-TRIED. traffic.js publishes
       `a.blockedBy` — the car its own cone is braking for — and that cone
       reaches 30 m and widens to ~3.1 m lateral, so it sees blockers this
       window does not. Taking it as the blocker and reaching 30 m was measured
       against this window on a repeatable pinned chase: 2.5% of frames below
       1 m/s against 2.3%, mean 8.13 m/s against 8.14, closest approach 84.4 m
       against 85.5. Nothing. The reason is one line down in `laneClear`: on a
       two-way street the borrowed lane is almost never clear of oncoming for
       42 m, so seeing MORE blockers just declines more overtakes. Queuing
       behind traffic is 11% of a pursuer's frames; the corners and the block
       length are the ceiling, and neither is ours. */
    let block = null;
    for (const o of world) {
      if (o === a.v || !o.spec) continue;
      const r = rel(o);
      if (r.fwd < -0.5 || r.fwd > BLOCK_REACH) continue;
      if (Math.abs(r.lat) > 1.9) continue;         // our own lane, our own axis
      if (!block || r.fwd < block.fwd) block = { o, fwd: r.fwd, speed: Math.abs(o.speed || 0) };
    }
    if (!block) { rec.blockedFor = 0; return no('noBlock'); }
    if (block.speed > cruise * OVERTAKE_WHEN || a.speed > cruise * OVERTAKE_WHEN) {
      rec.blockedFor = 0;
      return no('movingOn');
    }
    rec.blockedFor = (rec.blockedFor || 0) + dt;
    /* AND THE DEBOUNCE IS THERE SO A ROLLING CAR DOES NOT SWAY. A car at a
       standstill has nothing to sway; the wait is dead time on exactly the
       frames the manoeuvre is most needed, and it accounted for 149 of the
       410 stalled frames in the trace above. Same reasoning as the cooldown
       decaying four times as fast at a standstill, one rule along. */
    if (rec.blockedFor < (stalled ? OVERTAKE_DEBOUNCE * 0.3 : OVERTAKE_DEBOUNCE)) return no('debounce');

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

  return { plan, closeIn, overtake, stats, graph };
}

export default createPursuit;
