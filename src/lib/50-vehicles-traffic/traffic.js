/**
 * 50-vehicles-traffic / traffic.js
 *
 * THE DRIVER — what turns a lane graph into moving traffic.
 *
 * `lanegraph.js` answers "where are the lanes and how do they connect". This
 * answers "what does one car do this frame". One agent per AI vehicle:
 *
 *   • it sits on a directed lane EDGE at arc-length `s`, or inside a CORNER
 *     between two edges;
 *   • at every node it PICKS A TURN, weighted, and commits to it;
 *   • it brakes for whatever is in front of it, for the corner it is about to
 *     take, and for a red light at the stop line;
 *   • it never teleports and it never snaps its heading.
 *
 * No three.js, no module imports, no registry — it is fed the graph, an RNG and
 * a couple of query callbacks, so it can be exercised from node.
 */

const TAU = Math.PI * 2;
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const wrapPi = (a) => {
  let v = (a + Math.PI) % TAU;
  if (v < 0) v += TAU;
  return v - Math.PI;
};

/* --------------------------------------------------------------- driving -- */

/** Comfortable deceleration, m/s^2. A city car, not a race car. */
const DECEL = 3.9;
/** How hard an agent may brake when something is genuinely in the way. */
const DECEL_HARD = 7.5;
const ACCEL = 3.1;
/** Bumper-to-bumper standstill gap. */
const GAP_MIN = 1.6;
/** How far ahead the car-following cone looks. */
const LOOK = 30;

/**
 * Turn weights. `straight` dominates because a city where every car turns at
 * every corner reads as a demolition derby; `uturn` is deliberately tiny — the
 * graph only offers one where the street ends, and there it is forced anyway.
 *
 * `laneChange` is a STRAIGHT-through onto a different lane index of the same
 * street, which only exists on the two four-lane east-west streets. Weighted
 * near zero on purpose: pick uniformly among straights and half the traffic
 * weaves across the carriageway at every crossing.
 */
const TURN_W = { straight: 1.0, laneChange: 0.06, right: 0.30, left: 0.22, uturn: 0.04 };

/* ------------------------------------------------------- passing an obstacle
 *
 * THE ONE FAILURE THAT BLOCKS PURSUIT.
 *
 * The car-following brake above has no timeout, and the graph only offers a
 * lane change AT a node. So a car that arrives behind something PARKED IN ITS
 * LANE — the hero standing in the road with the engine off, a wreck, a dead
 * agent — stops 1.9 m off its bumper and stays there for the rest of the run,
 * and everything behind it queues and dies too. Measured over 190 s on
 * onfoot-day: three cars nose-to-tail at z = 5.3 / 11.7 / 18.5 behind a hero
 * parked at (3.375, -1.05), motionless for 130 / 36 / 29 s and still motionless
 * at the end, one more joining every ~30 s. A police car that brakes behind the
 * player and never recovers is the same bug.
 *
 * The fix is what a driver does: wait a moment, check it is really stopped and
 * that nothing is coming, and go round it.
 *
 * WHY THE TRIGGER READS THE BLOCKER'S CLOCK AND NOT `a.held`.
 * `held` only starts counting once the follower has ALREADY stopped, and by
 * then it has no room left to swerve — and `easeJitter` moves the car sideways
 * per METRE TRAVELLED, so at zero speed the offset never changes at all. The
 * pass therefore starts while the follower is still rolling, keyed on how long
 * the thing in front has been motionless. `PASS_CREEP` is the escape hatch for
 * a car that was already stopped when the rule landed: a slow time-based
 * shuffle, counted into `lastAdvance` so the no-teleport invariant stays true
 * by construction rather than by omission.
 */
/** How long the obstacle must have been motionless before it is worth passing. */
const PASS_STILL = 3.0;
/** Start the manoeuvre from this far back — enough road to ease across. */
const PASS_LOOK = 18;
/** How far to the side, metres. Half a lane plus a body. */
const PASS_LAT = 2.55;
/** Lateral metres per metre travelled while crossing — 2.55 m over ~8.5 m. */
const PASS_PER_M = 0.30;
/** Lateral metres per second when the car is already at a standstill. */
const PASS_CREEP = 0.5;
/** Keep rolling this fast while easing across, so there IS forward travel. */
const PASS_CRAWL = 2.2;
/** Give up if it has not worked in this long. */
const PASS_MAX = 30;
/** How far ahead the oncoming lane must be clear to pass on the wrong side. */
const PASS_ONCOMING = 45;

/* =================================================================== arcs == */

/**
 * The corner between two edges, as a cubic Hermite.
 *
 * The lane graph runs every edge node-centre to node-centre at its own lane
 * offset, so the incoming lane ENDS and the outgoing lane BEGINS at the same
 * point in plan but at different lateral offsets — up to 7.5 m apart. A
 * follower that just hops edges snaps sideways by that much and rotates its
 * heading in one frame. This is the geometry that replaces the snap.
 *
 *   P0  on the incoming edge, at the near face of the intersection box
 *   P1  on the outgoing edge, at the far face
 *   T0  the incoming edge's direction,  T1  the outgoing edge's
 *
 * A cubic Hermite has C'(0) = m*T0 and C'(1) = m*T1 exactly, so the heading at
 * the two ends is EXACTLY the two edges' yaw — there is no discontinuity to
 * hide. Between them it sweeps continuously. Arc length is tabulated once per
 * connection so the car travels it at a real speed rather than a real d(u)/dt.
 *
 * Cached on the connection: the graph has 216 of them and they never move.
 */
const ARC = Symbol('corner-arc');

/** Tangent length as a multiple of the chord, per turn kind. */
const ARC_M = { straight: 1.0, right: 1.12, left: 1.12, uturn: 2.0 };
/* 32, not 16. `at(d)` maps arc length to the curve parameter by interpolating
 * linearly INSIDE a bucket, and |C'(u)| is not constant across one, so a coarse
 * table makes the car cover slightly more or less ground than its own speed
 * says. At 16 the worst per-frame displacement measured in the page was 1.098x
 * speed*dt — harmless, but it is exactly the number someone checking for
 * teleports would flag. The table is built once per connection. */
const ARC_SAMPLES = 64;
/* Scratch for the scale > 1 speed profile. Module-level and reused because
 * `speedAt` / `enterSpeedFor` read it and return a scalar inside the same call,
 * so it never escapes — and because a per-connection cache keyed on a
 * `limitScale` that moves every frame is a staleness bug for no measurable win:
 * the pass below is 64 multiply-adds and runs for pursuers only. */
const SCALED_CAP = new Float64Array(ARC_SAMPLES + 1);

export function cornerArc(conn) {
  if (conn[ARC]) return conn[ARC];
  const inc = conn.from, out = conn.to, node = conn.node;

  // The intersection box's half-extent along each edge's own travel axis. An
  // edge with axis 'z' runs north-south, so it crosses the box's Z half.
  const entry = Math.min(inc.axis === 'z' ? node.halfZ : node.halfX, inc.length * 0.45);
  const exit = Math.min(out.axis === 'z' ? node.halfZ : node.halfX, out.length * 0.45);

  const sIn = inc.length - entry;
  const p0x = inc.ax + (inc.bx - inc.ax) * (sIn / inc.length);
  const p0z = inc.az + (inc.bz - inc.az) * (sIn / inc.length);
  const p1x = out.ax + (out.bx - out.ax) * (exit / out.length);
  const p1z = out.az + (out.bz - out.az) * (exit / out.length);

  const chord = Math.hypot(p1x - p0x, p1z - p0z);
  const kind = conn.laneChange ? 'straight' : conn.kind;
  /* A U-TURN CANNOT BE MADE GENTLE, ONLY MADE WRONG.
   *
   * Its two endpoints are one lane-width apart with opposite headings, so any
   * path between them sweeps 180 degrees across ~2.5 m and the least-curved
   * one is the semicircle, radius half a lane. Sweeping DEEPER into the box
   * does not help — it makes a long narrow U whose nose is far tighter than
   * the semicircle's. So the tangents are sized to bulge the curve about half
   * a chord past the entry face, which is the semicircle, and the car crawls
   * round it at the speed a real driver would. U-turns are ~3% of the turns
   * taken; the graph only offers one where a street ends. */
  const m = kind === 'uturn' ? Math.max(chord * ARC_M.uturn, 4)
    : Math.max(chord * (ARC_M[kind] || 1.05), 1);

  const at = (u) => {
    const u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1;
    const h10 = u3 - 2 * u2 + u;
    const h01 = -2 * u3 + 3 * u2;
    const h11 = u3 - u2;
    return {
      x: h00 * p0x + h10 * m * inc.dir.x + h01 * p1x + h11 * m * out.dir.x,
      z: h00 * p0z + h10 * m * inc.dir.z + h01 * p1z + h11 * m * out.dir.z,
    };
  };
  const tangent = (u) => {
    const u2 = u * u;
    const g00 = 6 * u2 - 6 * u;
    const g10 = 3 * u2 - 4 * u + 1;
    const g01 = -6 * u2 + 6 * u;
    const g11 = 3 * u2 - 2 * u;
    return {
      x: g00 * p0x + g10 * m * inc.dir.x + g01 * p1x + g11 * m * out.dir.x,
      z: g00 * p0z + g10 * m * inc.dir.z + g01 * p1z + g11 * m * out.dir.z,
    };
  };

  // Arc-length table. Without it `u` advances fastest where the curve is
  // longest per unit u, which is a car that speeds up in the middle of a turn.
  const us = new Float64Array(ARC_SAMPLES + 1);
  const cum = new Float64Array(ARC_SAMPLES + 1);
  /** Per-sample speed cap from the LOCAL curvature — see below. */
  const vAt = new Float64Array(ARC_SAMPLES + 1);
  /* THE SAME CAP WITH THE POSTED LIMIT TAKEN BACK OUT, i.e. what the geometry
     alone allows: `Infinity` wherever the curve is straight. Kept separate
     because the two halves of `vAt` answer to different authorities — see
     `capsFor` at the bottom of this function. */
  const vCurve = new Float64Array(ARC_SAMPLES + 1);
  const A_LAT = 3.4;                 // lateral acceleration a passenger tolerates
  const V_MIN = 2.0;
  const vLimit = Math.min(inc.speedLimit, out.speedLimit);
  let prev = at(0);
  let prevYaw = Math.atan2(tangent(0).x, tangent(0).z);
  let kMax = 0;
  us[0] = 0; cum[0] = 0; vAt[0] = vLimit; vCurve[0] = Infinity;
  for (let i = 1; i <= ARC_SAMPLES; i++) {
    const u = i / ARC_SAMPLES;
    const p = at(u);
    const step = Math.hypot(p.x - prev.x, p.z - prev.z);
    cum[i] = cum[i - 1] + step;
    us[i] = u;
    const g = tangent(u);
    const yaw = Math.atan2(g.x, g.z);
    /* CURVATURE IS HOW MUCH THE HEADING TURNS PER METRE TRAVELLED, sampled
     * LOCALLY rather than averaged over the corner. A Hermite is not a
     * circular arc: a mean radius flatters the pinch in the middle of it, and
     * the pinch is exactly where a car would slew. Every sample carries its
     * own speed cap v = sqrt(a_lat / kappa), so a car eases off into the tight
     * part of a corner and picks up again on the way out — which is also what
     * bounds the per-frame yaw change to something an eye reads as steering
     * rather than as a snap. */
    const k = step > 1e-6 ? Math.abs(wrapPi(yaw - prevYaw)) / step : 0;
    vCurve[i] = k > 1e-4 ? Math.sqrt(A_LAT / k) : Infinity;
    vAt[i] = clamp(Math.min(vCurve[i], vLimit), V_MIN, vLimit);
    if (k > kMax) kMax = k;
    prevYaw = yaw;
    prev = p;
  }
  vAt[0] = vAt[1];
  vCurve[0] = vCurve[1];
  const length = cum[ARC_SAMPLES];

  const turn = Math.abs(wrapPi(out.yaw - inc.yaw)) || (kind === 'uturn' ? Math.PI : 0);
  const radius = kMax > 1e-4 ? 1 / kMax : Infinity;
  // The speed to be down to BEFORE entering: the tightest the corner ever gets.
  let speed = vLimit;
  for (let i = 0; i <= ARC_SAMPLES; i++) speed = Math.min(speed, vAt[i]);

  /* BRAKING FOR THE TIGHTEST POINT OF A CORNER FROM 60 M BACK IS A CRAWL.
   *
   * `speed` above is the MINIMUM cap over the whole arc, and the approach brake
   * used to aim at it: a car was down to corner speed roughly 10 m before the
   * box and then crept for three seconds before the arc even started. Measured
   * over 34 right turns, every one held 3.4-4.0 m/s from well out on the
   * straight all the way round.
   *
   * The cap a driver actually needs at a point is not "the slowest this corner
   * ever gets" but "the fastest I may be going HERE and still meet every cap
   * still to come", which is one backward pass:
   *
   *     vCap[i] = min( vAt[i], sqrt( vCap[i+1]^2 + 2 * DECEL * ds ) )
   *
   * `enterSpeed` is vCap[0] — what to be doing at the entry face — and
   * `speedAt` now reads the same profile, so a car eases in, slows through the
   * pinch and picks up on the way out instead of holding the pinch speed
   * throughout. `speed` is kept as the arc's true minimum for anything that
   * wants to describe the corner rather than drive it. */
  const vCap = new Float64Array(ARC_SAMPLES + 1);
  vCap[ARC_SAMPLES] = vAt[ARC_SAMPLES];
  for (let i = ARC_SAMPLES - 1; i >= 0; i--) {
    const ds = cum[i + 1] - cum[i];
    vCap[i] = Math.min(vAt[i], Math.sqrt(vCap[i + 1] * vCap[i + 1] + 2 * DECEL * ds));
  }
  const enterSpeed = vCap[0];

  /* A CORNER CAPS TWO DIFFERENT THINGS AND ONLY ONE OF THEM IS THE LAW.
   *
   * `vAt` above is `min(sqrt(A_LAT/k), speedLimit)`. The first term is physics
   * — how fast this curve can be taken without slewing — and applies to
   * anybody. The second is the posted limit, and `Driver.limitScale` exists
   * precisely so that some drivers are not bound by it: `cruise` is
   * `speedLimit * limitScale`. Baking the unscaled limit into the arc meant a
   * pursuer entitled to 30 m/s was clamped back to 9 or 11.2 at every junction
   * — and on this grid the junctions are 76 m apart, with the approach brake
   * reaching 60 m back, so it got ~16 m of free acceleration per block and
   * never realised its entitlement. Measured on a pursuing unit: cruise 30.0,
   * actual speed sawtoothing 3.4 -> 13.4 -> 4.7, mean 8.6, never once above 20.
   *
   * So the limit term is scaled AT READ TIME. It cannot be baked in: the arc
   * is memoised on `conn[ARC]` and shared by every car that ever takes this
   * turn, civilian and pursuer alike, and a pursuer's scale moves every frame
   * as it closes. The curvature term is deliberately NOT scaled — a police car
   * does not corner harder than physics, which is exactly why cornering is
   * still the way to shake one off. A straight-through connection has k ~ 0,
   * `vCurve` is Infinity along all of it, and a pursuer that is not turning now
   * carries its speed through the junction unaltered.
   *
   * `scale <= 1` returns the memoised profile untouched, so the ~40 civilian
   * agents do no extra work and their behaviour is bit-identical to before.
   * The floor at 1 is deliberate: `closeIn` drives `limitScale` BELOW 1 to hold
   * a unit at the standoff, and honouring that inside the arc would let a
   * closing unit come to rest in an intersection box, which is the one thing
   * that seizes the district. On the edge its `cruise` is throttled as before.
   */
  function capsFor(scale) {
    if (!(scale > 1.0001)) return vCap;
    const cap = vLimit * scale;
    const out = SCALED_CAP;
    const vA = (i) => Math.max(V_MIN, Math.min(vCurve[i], cap));
    out[ARC_SAMPLES] = vA(ARC_SAMPLES);
    for (let i = ARC_SAMPLES - 1; i >= 0; i--) {
      const ds = cum[i + 1] - cum[i];
      out[i] = Math.min(vA(i), Math.sqrt(out[i + 1] * out[i + 1] + 2 * DECEL * ds));
    }
    return out;
  }

  const arc = {
    conn, inc, out, entry, exit, sIn, length, radius, turn, speed, enterSpeed,
    /** Arc-length -> point + heading. `d` in metres from the entry. */
    at(d) {
      const t = clamp(d, 0, length);
      // Table lookup, then linear interpolation inside the bucket.
      let i = 1;
      while (i < ARC_SAMPLES && cum[i] < t) i++;
      const span = cum[i] - cum[i - 1];
      const f = span > 1e-9 ? (t - cum[i - 1]) / span : 0;
      const u = us[i - 1] + (us[i] - us[i - 1]) * f;
      const p = at(u);
      const g = tangent(u);
      return { x: p.x, z: p.z, yaw: Math.atan2(g.x, g.z), u };
    },
    /**
     * Speed cap `d` metres into the corner: the tighter of its two samples on
     * the BACKWARD-SMOOTHED profile, so it already accounts for whatever is
     * still to come and the car does not have to brake inside the arc.
     */
    speedAt(d, scale) {
      const caps = capsFor(scale == null ? 1 : scale);
      const t = clamp(d, 0, length);
      let i = 1;
      while (i < ARC_SAMPLES && cum[i] < t) i++;
      return Math.min(caps[i - 1], caps[i]);
    },
    /** `enterSpeed` for a driver entitled to `scale` times the posted limit. */
    enterSpeedFor(scale) { return capsFor(scale == null ? 1 : scale)[0]; },
  };
  conn[ARC] = arc;
  return arc;
}

/* ================================================================ agents == */

/**
 * One AI driver.
 *
 * `v` is the vehicle record (needs `.spec.len`); everything else is this
 * module's. The agent owns `v.x/v.z/v.yaw/v.speed/v.steer` from here on.
 */
export class Driver {
  constructor(graph, v, edge, s, opts = {}) {
    this.g = graph;
    this.v = v;
    this.edge = edge;
    this.s = s;
    /** 'edge' | 'corner' */
    this.phase = 'edge';
    this.conn = null;         // the corner being traversed
    this.arc = null;
    this.arcS = 0;
    this.next = null;         // the connection chosen for the END of this edge
    this.speed = opts.speed != null ? opts.speed : 0;
    /** Per-driver multiplier on the posted limit — a street of identical
     *  speeds reads as a conveyor belt, not as traffic. */
    this.limitScale = opts.limitScale != null ? opts.limitScale : 1;
    /**
     * Per-driver multiplier on ACCEL — how hard this car may get back up to its
     * entitlement. Not the same handle as `limitScale` and not substitutable
     * for it: one says how fast you may END UP going, the other how long you
     * take to get there, and on a 76 m grid the second is what decides whether
     * the first is ever reached.
     *
     * Measured on a pursuing unit entitled to 30 m/s (cruise 30.99 across 227
     * samples of a driven chase): mean speed 8.63, and NOT ONE SAMPLE above
     * 85% of cruise. At ACCEL = 3.1 a car leaving a corner at 5 m/s needs
     * (900 - 25) / (2 * 3.1) = 141 m to reach 30, and a block here is 76 m —
     * so the entitlement was unreachable by construction, and every blocker,
     * junction hold and corner reset a ramp that could not finish before the
     * next one. See the block comment on PURSUIT_ACCEL_SCALE in 90-police.js.
     *
     * Default 1 leaves the ~40 civilian agents bit-identical.
     */
    this.accelScale = opts.accelScale != null ? opts.accelScale : 1;
    /** Lateral offset inside the lane, metres, +ve to the right. */
    this.jitter = opts.jitter || 0;
    /* The offset actually applied, eased toward `jitter` on a straight and
     * toward zero through a corner. Two reasons, and the second is the real
     * one: cars line themselves up in a turn, and an offset that stays fixed
     * while the heading sweeps drags the car sideways at jitter * yawRate —
     * up to 0.38 m/s, which shows up as a car covering ~7% more ground in a
     * frame than its own speed allows. Rate-limited, so it never jumps. */
    this.jitterNow = this.jitter;
    /** Extra lateral offset while going round a stopped obstacle. See PASS_*. */
    this.passLat = 0;
    /** { blocker, t, side } while a pass is in progress, else null. */
    this.pass = null;
    /** Seconds before another pass may be attempted, after one timed out. */
    this.passCool = 0;
    this.half = (v.spec ? v.spec.len : 4.4) * 0.5;
    this.halfW = (v.spec ? v.spec.wid : 1.8) * 0.5;
    this.wheelbase = opts.wheelbase || (v.spec ? v.spec.len * 0.58 : 2.6);
    this.route = null;
    this.lastAdvance = 0;
    this.held = 0;            // seconds stopped at a hold point
    this.turns = 0;           // how many corners it has taken
    this.travelled = 0;
    this.log = null;
    // Seeded BEFORE the first turn choice, or frame zero is Math.random() and
    // no two screenshots of the same seed agree.
    this._rng = opts.rng || null;
    this.pickNext();
  }

  get cruise() { return this.edge.speedLimit * this.limitScale; }

  /** Weighted random choice of the exit to take at the end of the current edge. */
  pickNext() {
    const e = this.edge;
    if (!e.exits.length) { this.next = null; return; }
    // A route, if one was planted, wins outright.
    if (this.route && this.route.length) {
      while (this.route.length && this.route[0] === e) this.route.shift();
      const want = this.route[0];
      const c = want && e.exits.find((x) => x.to === want);
      if (c) { this.next = c; return; }
      /* THE ROUTE RAN OUT ON THIS EDGE — WHICH FOR A PURSUER MEANS IT HAS
       * CAUGHT UP, NOT THAT IT HAS NOTHING TO DO.
       *
       * `route(from, to)` returns a single-edge chain whenever the target is on
       * the edge the chaser is already on, and this used to drop straight
       * through to the weighted-random draw below: the pursuer forgot the
       * player at the exact moment it was closest to him and could commit to a
       * random turn off the street. Measured over a 90 s chase: 477 of 10,798
       * frames handed back a one-edge route, and all 477 discarded it. Carrying
       * straight on keeps the car pointed at a target that is right there. */
      this.route = null;
      const on = e.exits.find((x) => x.kind === 'straight' && !x.laneChange)
        || e.exits.find((x) => x.kind === 'straight');
      if (on) { this.next = on; return; }
    }
    let total = 0;
    for (const c of e.exits) total += c.laneChange ? TURN_W.laneChange : (TURN_W[c.kind] || 0.1);
    let r = this.rand() * total;
    for (const c of e.exits) {
      r -= c.laneChange ? TURN_W.laneChange : (TURN_W[c.kind] || 0.1);
      if (r <= 0) { this.next = c; return; }
    }
    this.next = e.exits[e.exits.length - 1];
  }

  rand() { return this._rng ? this._rng() : Math.random(); }

  /** Where the front bumper must stop to hold at this edge's stop line. */
  get stopS() { return this.edge.stopLine.to - this.half; }

  /** The node this agent is approaching (null while inside a corner). */
  get nodeAhead() { return this.phase === 'edge' ? this.edge.to : null; }

  /** World pose right now, without advancing. */
  pose() {
    if (this.phase === 'corner') {
      const p = this.arc.at(this.arcS);
      return this.offsetPose(p.x, p.z, p.yaw);
    }
    const e = this.edge;
    const t = e.length > 0 ? clamp(this.s, 0, e.length) / e.length : 0;
    return this.offsetPose(e.ax + (e.bx - e.ax) * t, e.az + (e.bz - e.az) * t, e.yaw);
  }

  /**
   * Apply the lateral offset, in the pose's own frame. `+j` is to the car's
   * RIGHT.
   *
   * THIS SIGN WAS BACKWARDS AND IT DID NOT MATTER UNTIL SOMETHING ASKED FOR A
   * SIDE. Lane jitter is a symmetric ±0.15 m wobble, so a flipped normal is
   * invisible in it. The pass manoeuvre is not symmetric — it has to go round
   * the correct side — and with the old sign every overtake steered into the
   * kerb and the parked rows. In a y-up right-handed frame, right = forward ×
   * up: for forward (sin y, cos y) that is (-cos y, sin y), which is also the
   * normal `lanegraph.nearestEdge` measures its `offset` against. The two
   * agree now.
   */
  offsetPose(x, z, yaw) {
    const j = this.jitterNow;
    if (!j) return { x, z, yaw };
    return { x: x - Math.cos(yaw) * j, z: z + Math.sin(yaw) * j, yaw };
  }

  /**
   * Ease the applied offset, PER METRE TRAVELLED rather than per second.
   *
   * Per second, a car crawling round a corner at 2 m/s slides sideways as fast
   * as one doing 13 on a straight, and the sideways component then dominates
   * the forward one — a car that advanced 33 mm along its path moved 38 mm
   * through the world, which is a 15% "overshoot" in any teleport check. Per
   * metre it is a fixed sixteenth of the forward motion, i.e. a lane change
   * that takes about 3.5 m, and world displacement stays within 0.2% of path
   * advance.
   */
  easeJitter(dt, perMetre = 0.06) {
    const want = this.phase === 'corner' ? 0 : this.jitter + this.passLat;
    const d = want - this.jitterNow;
    // A pass — and unwinding one — moves a lot further sideways than lane
    // jitter does, and has to do it inside the gap to the obstacle.
    const crossing = this.pass || Math.abs(this.jitterNow - this.jitter) > 0.05;
    let step = (crossing ? PASS_PER_M : perMetre) * this.lastAdvance;
    /* The escape hatch for a car that is already stopped — and it has to cover
     * UNWINDING as well as passing. A pass that is abandoned (the obstacle it
     * was going round is gone, or PASS_MAX ran out) sets `passLat` back to 0,
     * but a stopped car has no forward travel to ease on, so without this the
     * car is stranded straddling the road for ever — which is a worse obstacle
     * than the one it set out to avoid. Measured on overcast-combat: cars
     * abandoned mid-manoeuvre and died at x = 0.79 on a street whose lanes are
     * at +-3.3. Gated on `crossing`, so it can never move a car that is simply
     * sitting in its own lane at a red. */
    if (crossing && this.speed < 0.6) step += PASS_CREEP * dt;
    const move = d > step ? step : (d < -step ? -step : d);
    this.jitterNow += move;
    /* Sideways motion is world displacement, whether or not the car advanced
     * along its path. `lastAdvance` is the honest no-teleport bound, so the two
     * perpendicular components go in as a vector sum — otherwise the creep
     * above would be exactly the kind of unaccounted-for motion this module
     * claims not to have. */
    if (move) this.lastAdvance = Math.hypot(this.lastAdvance, move);
  }
}

/* ============================================================= the system = */

/**
 * The traffic system: every agent, stepped together so they can see each other.
 *
 * `step(dt, others, extra)`:
 *   others        every solid vehicle in the world; the cone reads it directly
 *   extra.hero    the player's car, which obeys no signal and is never timed out
 *   extra.sensor  (agent, pose) -> metres to the nearest thing the collision
 *                 world knows about that is not a vehicle: a pedestrian, the
 *                 player on foot, a static footprint in the carriageway
 * `opts.signals` — optional, `.colorFor(node, axis)`.
 */
export function createTraffic(graph, opts = {}) {
  const agents = [];
  const rng = opts.rng || Math.random;
  const signals = opts.signals || null;
  /** (x, z) -> is there carriageway there? Gates the pass manoeuvre. */
  const onRoad = typeof opts.onRoad === 'function' ? opts.onRoad : null;

  /* HOW LONG HAS EACH SOLID THING IN THE WORLD BEEN MOTIONLESS?
   *
   * Read off world position, not off anybody's reported speed: the hero sits
   * at speed 0 but so does a car that is merely queuing, and the difference
   * between "wait for it" and "go round it" is exactly how long it has been
   * like that. Keyed on the vehicle record, so parked rows and the player's
   * car are covered by the same rule as agents. */
  const still = new WeakMap();
  /** vehicle record -> its driver, so a blocker can be asked why it is stopped. */
  const agentOf = new Map();
  function noteStill(o, dt) {
    let rec = still.get(o);
    if (!rec) { rec = { x: o.x, z: o.z, t: 0 }; still.set(o, rec); return; }
    if (Math.hypot(o.x - rec.x, o.z - rec.z) > 0.05) { rec.t = 0; rec.x = o.x; rec.z = o.z; }
    else rec.t += dt;
  }
  const stillFor = (o) => { const r = still.get(o); return r ? r.t : 0; };

  /* Node-box occupancy, rebuilt once a frame. A car may not commit to a corner
   * while somebody is moving through the box — that is the rule that stops an
   * AI car T-boning the hero, who obeys no signal at all. */
  const busy = new Map();               // node -> an AI car is moving through it
  const heroBusy = new Map();           // node -> the PLAYER is in it or coming
  const xs = [...new Set(graph.nodes.map((n) => n.x))].sort((a, b) => a - b);
  const zs = [...new Set(graph.nodes.map((n) => n.z))].sort((a, b) => a - b);
  const nearestIn = (list, v) => {
    let best = list[0], bd = Infinity;
    for (const c of list) { const d = Math.abs(c - v); if (d < bd) { bd = d; best = c; } }
    return best;
  };
  const nodeAtXZ = new Map();
  for (const n of graph.nodes) nodeAtXZ.set(`${n.x},${n.z}`, n);

  /** The node whose box (x,z) is inside, or null. */
  function boxAt(x, z, pad = 0) {
    const n = nodeAtXZ.get(`${nearestIn(xs, x)},${nearestIn(zs, z)}`);
    if (!n) return null;
    if (Math.abs(x - n.x) > n.halfX + pad || Math.abs(z - n.z) > n.halfZ + pad) return null;
    return n;
  }

  /* ---- car following ---------------------------------------------------- */

  /**
   * The point `d` metres further along this agent's planned path: the rest of
   * the corner it is in, then the edge it will land on. Used to aim the
   * car-following cone through a turn.
   */
  function aheadPoint(a, d) {
    if (a.phase === 'corner') {
      const left = a.arc.length - a.arcS;
      if (d <= left) return a.arc.at(a.arcS + d);
      const e = a.conn.to;
      const s = Math.min(a.arc.exit + (d - left), e.length);
      const t = s / e.length;
      return { x: e.ax + (e.bx - e.ax) * t, z: e.az + (e.bz - e.az) * t };
    }
    const e = a.edge;
    const t = Math.min(a.s + d, e.length) / e.length;
    return { x: e.ax + (e.bx - e.ax) * t, z: e.az + (e.bz - e.az) * t };
  }

  /**
   * Metres to the nearest thing in front, in a narrow forward cone.
   *
   * A cone rather than "the next agent on my edge" because the interesting
   * cases are exactly the ones an edge-local query misses: the car queued on
   * the edge AHEAD of mine, the car halfway through the corner I am entering,
   * the hero parked across my lane, the car on the far side of a turn.
   */
  /* ---- going round something that is not going to move ------------------- */

  /**
   * Is the lane we would borrow clear far enough ahead?
   *
   * `oncoming()` below only looks at cars about to arrive at the NODE, which is
   * the right question for an unprotected left and the wrong one for a pass
   * halfway down a block. This asks the block question: is anything coming the
   * other way within `PASS_ONCOMING` metres of where we are about to be.
   */
  function laneClear(a, pose, lat, extra) {
    const sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
    const test = (o, ox, oz, odirx, odirz, ospeed) => {
      if (odirx * sy + odirz * cy > -0.7) return false;      // not head-on
      const dx = ox - pose.x, dz = oz - pose.z;
      const fwd = dx * sy + dz * cy;
      if (fwd < -4 || fwd > PASS_ONCOMING + ospeed * 2) return false;
      // Right-positive, same normal as offsetPose, so it compares with `lat`.
      const side = dz * sy - dx * cy;
      return Math.abs(side - lat) < 3.0;
    };
    for (const o of agents) {
      if (o === a) continue;
      const p = o.pos || o.pose();
      if (test(o, p.x, p.z, Math.sin(p.yaw), Math.cos(p.yaw), o.speed)) return false;
    }
    const hero = extra && extra.hero;
    if (hero && Math.abs(hero.speed || 0) > 0.5) {
      const s = Math.sign(hero.speed) || 1;
      if (test(hero, hero.x, hero.z, Math.sin(hero.yaw) * s, Math.cos(hero.yaw) * s,
        Math.abs(hero.speed))) return false;
    }
    return true;
  }

  /**
   * Start, maintain or abandon a pass. Called once per agent per frame with the
   * cone gap and whether the agent is already holding at a stop line.
   */
  function updatePass(a, dt, gap, hold, extra) {
    if (a.pass) {
      a.pass.t += dt;
      const o = a.pass.blocker;
      const p = a.pose();
      const fwd = (o.x - p.x) * Math.sin(p.yaw) + (o.z - p.z) * Math.cos(p.yaw);
      const done = a.phase === 'corner'
        || a.pass.t > PASS_MAX
        || fwd < -(a.half + 0.8)              // it is behind us; tuck back in
        || stillFor(o) < 0.4;                 // it drove off; no longer an obstacle
      if (done) {
        /* A pass that TIMED OUT gets a cooling-off period. Without it the car
           unwinds into its lane, finds the same immovable obstacle in front of
           it, and starts the identical manoeuvre again for ever. */
        a.passCool = a.pass.t > PASS_MAX ? PASS_MAX : 0;
        a.pass = null;
        a.passLat = 0;
      }
      return;
    }
    if (a.passCool > 0) { a.passCool -= dt; return; }
    if (a.phase !== 'edge' || hold) return;   // never swerve out of a red-light queue
    if (!(gap < PASS_LOOK)) return;
    const o = a.blockedBy;
    if (!o || stillFor(o) < PASS_STILL) return;

    /* ONLY THE CAR AT THE FRONT OF THE QUEUE PASSES.
     *
     * Without this the queue peels off sideways instead of draining: every car
     * sees the one in front of it standing still, every car swerves, and they
     * re-form a dead queue one lane over — measured, 6 dead cars where there
     * had been 3. If the thing in front is an agent that is itself obeying a
     * stop line or itself stuck behind something, it is not the obstacle; wait
     * for it. The car whose blocker is the REAL obstacle — the parked hero, a
     * wreck, a car with nothing in front of it — is the one that goes round,
     * and when it clears, the next one back inherits the same situation. */
    const oa = agentOf.get(o);
    if (oa && (oa.holding || oa.blockedBy)) return;

    /* WHICH SIDE. Prefer another lane of our own carriageway if the street has
     * one — that is a lane change, not a wrong-side pass. `+offset` is to the
     * RIGHT for a lane travelling with side > 0 and to the left for side < 0,
     * on both axes, so one sign flip covers the whole district. */
    const e = a.edge;
    const rightSign = e.side > 0 ? 1 : -1;
    let side = -1;
    const lanes = e.street && Array.isArray(e.street.lanes) ? e.street.lanes : [];
    for (const l of lanes) {
      if (l.side !== e.side || l.index === e.laneIndex) continue;
      if ((l.offset - e.laneOffset) * rightSign > 1.6) { side = 1; break; }
    }
    const lat = side * PASS_LAT;

    /* A wrong-side pass waits for a clear road. A pass onto another lane of our
       own carriageway does not need this test — `laneClear` looks for head-on
       traffic, and there is none in a lane going the same way; what is in that
       lane is same-direction traffic, which the cone will see and brake for
       once we are in it. */
    const pose = a.pose();
    if (side < 0 && !laneClear(a, pose, lat, extra)) return;

    // And it has to land on tarmac, here and where we will be when across.
    if (onRoad) {
      const sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
      for (const d of [0, 6, 12]) {
        // Same normal as offsetPose: right of forward (sin, cos) is (-cos, sin).
        const x = pose.x + sy * d - cy * lat;
        const z = pose.z + cy * d + sy * lat;
        if (!onRoad(x, z)) return;
      }
    }
    a.pass = { blocker: o, t: 0, side };
    a.passLat = lat;
    stats.passes++;
  }

  function coneGap(a, pose, others) {
    const corner = a.phase === 'corner';
    a.blockedBy = null;
    /* AIM THE CONE DOWN THE PLANNED PATH, NOT DOWN THE BONNET.
     *
     * Halfway through a right turn the car's instantaneous heading points
     * diagonally across the intersection — straight at whatever is queued at
     * the OPPOSING stop line, which it is turning away from and will never
     * touch. Every permanent jam in the first working build was that: a
     * right-turner froze mid-box aimed at a car waiting on the cross street's
     * red, its own box went `busy` for ever, and the approaches behind it
     * stacked up until the district seized. Aiming at the point 9 m further
     * along the path it is actually going to drive puts that car 4.4 m off to
     * the side, where it belongs. On a straight edge the two are identical. */
    let sy = Math.sin(pose.yaw), cy = Math.cos(pose.yaw);
    if (corner) {
      const p = aheadPoint(a, 9);
      const dx = p.x - pose.x, dz = p.z - pose.z;
      const len = Math.hypot(dx, dz);
      if (len > 0.4) { sy = dx / len; cy = dz / len; }
    }
    const reach = corner ? 16 : LOOK;
    const halfW = corner ? 1.2 : 1.45;
    let best = Infinity;
    for (let i = 0; i < others.length; i++) {
      const o = others[i];
      if (o === a.v) continue;
      const dx = o.x - pose.x, dz = o.z - pose.z;
      if (dx * dx + dz * dz > reach * reach) continue;
      const fwd = dx * sy + dz * cy;
      if (fwd <= 0) continue;
      const lat = dx * cy - dz * sy;
      // The cone widens a little with distance so a car already leaning into
      // its corner is still seen, but not so much that it brakes for parked
      // rows 3 m off the lane.
      if (Math.abs(lat) > halfW + fwd * 0.055) continue;
      const gap = fwd - a.half - (o.spec ? o.spec.len * 0.5 : 2.2);
      if (gap < best) { best = gap; a.blockedBy = o; }   // blockedBy: for debugging jams
    }
    return best;
  }

  /** Speed you may be doing now to be down to `vEnd` in `dist` metres. */
  const approach = (dist, vEnd, decel) => (dist <= 0 ? vEnd
    : Math.sqrt(Math.max(0, vEnd * vEnd + 2 * decel * dist)));

  /**
   * How far up each edge its FIRST occupant's rear bumper is — the room a car
   * has to land in if it turns onto that edge. Rebuilt once a frame.
   *
   * This is the anti-gridlock invariant, and without it the district seizes.
   * A car that enters an intersection on green and then finds the far side
   * full stops IN THE BOX; the cross street's cone now sees a stationary
   * obstacle in its own path and queues at its stop line; two of those and
   * nothing in the district moves again. Blocking the box is illegal for the
   * same reason in the real world.
   */
  const firstOn = new Map();
  function noteRoom(edge, rear) {
    const cur = firstOn.get(edge);
    if (cur === undefined || rear < cur) firstOn.set(edge, rear);
  }
  function roomOn(edge) {
    const v = firstOn.get(edge);
    return v === undefined ? Infinity : v;
  }

  /* ---- the frame -------------------------------------------------------- */

  const stats = { steps: 0, turnsTaken: 0, kinds: { straight: 0, left: 0, right: 0, uturn: 0 }, held: 0, passes: 0 };

  /**
   * One frame. `others` is every solid vehicle in the world (agents' vehicles,
   * the hero, the parked rows) — the cone reads it directly.
   */
  function step(dt, others, extra = {}) {
    if (!(dt > 0)) return;
    stats.steps++;

    // 1. rebuild box occupancy: anything MOVING inside an intersection, plus
    //    the hero wherever it is (a player sitting in the box is a hazard).
    //    And, on the same pass, where the first car on each edge is sitting.
    busy.clear();
    heroBusy.clear();
    firstOn.clear();
    for (let i = 0; i < others.length; i++) noteStill(others[i], dt);
    if (extra.hero && !others.includes(extra.hero)) noteStill(extra.hero, dt);
    for (const a of agents) {
      if (a.phase === 'corner') {
        busy.set(a.conn.node, true);
        // It is going to land on its outgoing edge — that space is spoken for.
        noteRoom(a.conn.to, a.arc.exit - a.half);
      } else {
        noteRoom(a.edge, a.s - a.half);
        if (a.speed >= 0.4) {
          const n = boxAt(a.v.x, a.v.z, 1.0);
          if (n) busy.set(n, true);
        }
      }
    }
    /* THE PLAYER GETS HIS OWN SET, AND IT NEVER TIMES OUT.
     *
     * The `busy` timeout below exists so a stalled AI car cannot hold an
     * approach for ever. Putting the hero in the same map handed the player
     * that same expiry: any AI car stopped for 7 s — trivial, an east-west red
     * runs 16.8 s — would stop honouring him entirely, pull away on its green
     * and meet a player running the cross red at the z = -14 crossing seven
     * metres from where he spawns. That is the exact T-bone the old yieldStop
     * was written for. So the hero is tracked separately and unconditionally. */
    const hero = extra.hero;
    if (hero) {
      const n = boxAt(hero.x, hero.z, 3.5);
      if (n) heroBusy.set(n, true);
      // and the box it is about to enter, if it is moving at it
      if (Math.abs(hero.speed || 0) > 1.0) {
        const ahead = 2.6 * Math.abs(hero.speed);
        const dirS = Math.sign(hero.speed) || 1;
        const n2 = boxAt(hero.x + Math.sin(hero.yaw) * ahead * dirS,
          hero.z + Math.cos(hero.yaw) * ahead * dirS, 2.0);
        if (n2) heroBusy.set(n2, true);
      }
    }

    // 2. step every agent.
    for (const a of agents) stepAgent(a, dt, others, extra);
  }

  function stepAgent(a, dt, others, extra) {
    const pose0 = a.pose();
    const yaw0 = pose0.yaw;

    /* ---- how fast may I be going? -------------------------------------- */
    /* Both corner caps are read at this agent's own entitlement — see
       `capsFor`. Without it the arc clamps a pursuer back to the posted limit
       at every junction and `limitScale` buys nothing but a straight. */
    let target = a.phase === 'corner' ? a.arc.speedAt(a.arcS, a.limitScale) : a.cruise;
    let hardStop = Infinity;            // metres to a point I must not pass

    // (a) a red light, or a box I may not enter yet. FIRST, because whether we
    //     are holding decides whether the obstacle in front is worth passing:
    //     a queue at a red is not something to swerve out of.
    const hold = a.phase === 'edge' && a.next ? mustHold(a, extra) : false;
    /* Published on the agent so ANOTHER car can ask why this one is stopped —
       a car obeying a stop line must not be treated as an obstacle to pass. */
    a.holding = hold;
    if (hold) {
      const d = a.stopS - a.s;
      target = Math.min(target, approach(d, 0, DECEL_HARD));
      hardStop = Math.min(hardStop, Math.max(0, d));
    }

    // (b) whatever is in front
    let gap = coneGap(a, pose0, others);
    if (extra.sensor) {
      const s = extra.sensor(a, pose0);
      if (s < gap) gap = s;
    }
    updatePass(a, dt, gap, hold, extra);
    if (gap < Infinity) {
      /* Brake at a comfortable rate, so a queue forms smoothly instead of
       * every car standing on its nose 5 m from the one in front.
       *
       * A PURSUER DOES NOT LEAVE A COMFORTABLE GAP. Same flag, same shape: the
       * distance this brake holds is `v^2 / 2d`, so at DECEL a unit entitled to
       * 36 m/s starts giving way to the car in front 166 m out and is down to
       * 12 m/s with 18 m of clear road still in front of it. At DECEL_HARD —
       * the rate every car in this file is ALREADY allowed to brake at when
       * something is genuinely in the way, and the rate the hard stop below
       * assumes — that same 18 m is worth 16.4 m/s. It cannot drive into
       * anything: `gap < GAP_MIN` still zeroes `hardStop`, the cone is
       * unchanged, and braking was never scaled by entitlement for anybody.
       * This buys back the APPROACH to a queue, not the queue: a unit nose to
       * tail behind an 11 m/s civilian still does 11 m/s and still has to go
       * round it. */
      let brake = approach(gap - GAP_MIN, 0, a.pursuit ? DECEL_HARD : DECEL);
      /* Keep rolling while easing across. The lateral ease is per metre
       * travelled, so a car that brakes to a standstill in front of the thing
       * it is trying to pass can never get round it. The floor is dropped as
       * soon as the gap closes to arm's length, so this cannot drive into
       * anything: below 2.2 m the ordinary brake and the GAP_MIN hard stop
       * take over unchanged. */
      if (a.pass && gap > 2.2) brake = Math.max(brake, PASS_CRAWL);
      target = Math.min(target, brake);
      if (gap < GAP_MIN) hardStop = 0;
    }

    /* (c) the corner I am about to take.
     *
     * A PURSUER BRAKES LATE FOR A CORNER; IT DOES NOT TAKE THE CORNER FASTER.
     * These are two different numbers and only the first one is ours to move.
     * `enterSpeedFor` is the speed the ARC allows at its entry face, and its
     * curvature term is deliberately unscaled (see capsFor) — a police car is
     * bound by the same physics through the turn, which is why cornering is how
     * you shake one off, and none of that changes here. What changes is how far
     * back it starts giving that speed up. At the comfortable rate a unit
     * entitled to 36 m/s is off the throttle 85 m before a turn it will take at
     * 5, and this district's junctions are 76 m apart, so it approached every
     * corner from the previous corner and its entitlement described a speed it
     * was never once on a piece of road long enough to reach. Measured over a
     * driven chase, this was the largest single bucket of the nearest unit's
     * time: 22 of 60 samples braking for a corner, against 10 actually in one.
     *
     * DECEL_HARD is not new capability. It is the rate the integrator already
     * lets EVERY agent brake at, the rate the cone brake and the stop line
     * assume, and it is unscaled — a pursuer brakes like a car that means it,
     * not like a car with a bigger engine. */
    if (a.phase === 'edge' && a.next) {
      const arc = cornerArc(a.next);
      const d = arc.sIn - a.s;
      if (d < 60) {
        target = Math.min(target, approach(d, arc.enterSpeedFor(a.limitScale),
          a.pursuit ? DECEL_HARD : DECEL));
      }
    }

    /* ---- integrate ------------------------------------------------------ */
    target = Math.max(0, target);
    const dv = target - a.speed;
    /* Braking is NOT scaled. A car that could stop harder than DECEL_HARD would
       be able to enter a box it has no room to clear on the promise of pulling
       up inside it, and `noRoom` is the rule that keeps this district from
       seizing. Only the throttle side is a per-driver entitlement. */
    a.speed += clamp(dv, -DECEL_HARD * dt, ACCEL * (a.accelScale || 1) * dt);
    if (a.speed < 0.02) a.speed = 0;
    let d = a.speed * dt;
    if (d > hardStop) { d = Math.max(0, hardStop); a.speed = 0; }
    if (a.speed === 0) { a.held += dt; stats.held++; } else a.held = 0;
    /* How far this agent is allowed to move along its path this frame. Kept on
     * the agent because it is the honest no-teleport invariant: comparing world
     * displacement against speed*dt is wrong on any frame a car is accelerating
     * or is clamped to a stop line, and a harness that does it reports 7%
     * "overshoots" that are nothing but its own arithmetic.
     *
     * World displacement tracks this to within about 5% at the very worst, and
     * the residue is real rather than error: the car sits `jitterNow` metres to
     * one side of the path, so on a tight arc its reference point rides a
     * radius of R + jitter and covers d * (1 + jitter/R). On the tightest
     * corner in the district that is 2.8 mm in a frame. */
    a.lastAdvance = d;

    /* ---- advance -------------------------------------------------------- */
    let guard = 6;
    while (d > 1e-6 && guard-- > 0) {
      if (a.phase === 'corner') {
        const left = a.arc.length - a.arcS;
        if (d < left) { a.arcS += d; d = 0; break; }
        d -= left;
        // Land on the outgoing edge exactly where the arc ended.
        a.edge = a.conn.to;
        a.s = a.arc.exit;
        a.phase = 'edge';
        a.conn = null; a.arc = null; a.arcS = 0;
        a.pickNext();
      } else {
        const arc = a.next ? cornerArc(a.next) : null;
        const stop = arc ? arc.sIn : a.edge.length;
        if (a.s + d < stop) { a.s += d; d = 0; break; }
        d -= stop - a.s;
        if (!arc) { a.s = a.edge.length; a.speed = 0; d = 0; break; }
        a.travelled += a.edge.length;
        a.conn = a.next;
        a.arc = arc;
        a.arcS = 0;
        a.phase = 'corner';
        a.turns++;
        stats.turnsTaken++;
        stats.kinds[a.conn.kind] = (stats.kinds[a.conn.kind] || 0) + 1;
        if (a.log) a.log.push({ kind: a.conn.kind, node: a.conn.node.id, to: a.conn.to.id });
      }
    }

    /* ---- write the pose ------------------------------------------------- */
    a.easeJitter(dt);
    const p = a.pose();
    const v = a.v;
    v.speed = a.speed;
    // Steering angle from the yaw rate the car actually turned at, so the front
    // wheels point where the body is going instead of guessing from the plan.
    const rate = wrapPi(p.yaw - yaw0) / dt;
    const want = clamp(Math.atan2(rate * a.wheelbase, Math.max(a.speed, 2.0)), -0.62, 0.62);
    v.steer = (v.steer || 0) + (want - (v.steer || 0)) * Math.min(1, 12 * dt);
    a.pos = p;
  }

  /**
   * Should this agent hold at the stop line?
   *
   * Four reasons, in the order they matter:
   *   RED / AMBER      the signal at the node ahead
   *   DON'T BLOCK      no room on the far side to clear the box into. NOT
   *                    time-limited — this is the invariant that keeps the
   *                    district from seizing; see `firstOn`.
   *   BOX OCCUPIED     somebody is moving through it, or the hero is in or
   *                    bearing down on it. The hero obeys no signal, so this
   *                    is the only thing standing between an AI car and a
   *                    T-bone at the crossing the player spawns next to.
   *   UNPROTECTED LEFT oncoming traffic has the same green you do. A left
   *                    turn crosses it, so it yields.
   */
  function mustHold(a, extra) {
    const e = a.edge;
    const d = a.stopS - a.s;
    /* WHICH RULE STOPPED THIS CAR. Diagnostic only — nothing in traffic reads
       it. A pursuit is throttled by stop rules rather than by its speed limit,
       and "the pursuer is stationary" is not an actionable fact without this. */
    a.holdWhy = null;
    if (d < -1.0) return false;                  // already past the line: committed
    const node = e.to;
    const conn = a.next;

    /* A PURSUER RUNS REDS; IT DOES NOT DRIVE THROUGH PEOPLE.
     *
     * `a.ignoreSignals` skips the phase clock and NOTHING ELSE — the
     * don't-block-the-box rule and the hero-in-the-junction rule below still
     * apply, because those are not traffic law, they are the two invariants
     * that keep the district from seizing and keep an AI car off the player's
     * door. Measured effect on a 90 s chase: see the pursuit probe. Nothing in
     * traffic sets this; it is a handle for phase 4. */
    if (signals && !a.ignoreSignals) {
      const col = signals.colorFor(node, e.axis);
      if (col === 'red') { a.holdWhy = 'red'; return true; }
      if (col === 'amber') {
        // Go if stopping would take more than a firm brake, hold otherwise.
        const need = (a.speed * a.speed) / (2 * DECEL_HARD);
        if (d > need + 0.5) { a.holdWhy = 'amber'; return true; }
      }
    }

    /* Room to land in on the far side, always.
     *
     * "ALWAYS" NOW HAS ONE EXCEPTION AND IT IS THE EXPENSIVE ONE, so here is
     * exactly what it costs and exactly what is kept.
     *
     * `roomOn` is an instantaneous read of where the first car on the far edge
     * is SITTING, and the hold it drives is a stop line — so a car braking for
     * it gives up speed over the whole approach. Traced one sample per 0.5 s on
     * a pursuing unit with a clear road in front of it:
     *
     *     toStop 44.1  sp 26.3   noRoom
     *     toStop 31.1  sp 22.3   noRoom
     *     toStop 20.3  sp 18.3   noRoom
     *     toStop 11.7  sp 14.4   noRoom
     *     toStop  5.1  sp 10.3   noRoom
     *     toStop  0.3  sp  9.1   —          <- cleared, and the block is gone
     *
     * The far side was occupied by traffic that was MOVING, it had moved on by
     * the time the unit arrived, and the hold cost 45 m of a 76 m block anyway.
     * That is the shape of it every time: it is not that a pursuer waits, it is
     * that it spends a whole block's worth of road paying for a wait it does not
     * end up doing. 22-27% of pursuing-unit samples, and every one of them a
     * deceleration from cruise rather than a pause.
     *
     * WHAT IS KEPT. The rule still binds a pursuer at a crawl: below 3 m/s it
     * cannot stop and it cannot creep into a box with nowhere to land, which is
     * the state the district actually seizes from — a car ADDING ITSELF to a
     * blocked junction. What it may no longer do is brake from cruise, half a
     * block out, for a queue that is going to be gone. And it is at most the
     * three or four cars on one call: every one of them is put back to an
     * ordinary agent by standDown, and the other ~40 are bit-identical.
     *
     * Item 4 of the chase bar is the check on this and it is not a formality —
     * measured with it in, on 40 samples either side of a four-unit pursuit:
     * see the commit. */
    if (conn && !(a.pursuit && a.speed > 3)) {
      const arc = cornerArc(conn);
      if (roomOn(conn.to) < arc.exit + a.half + GAP_MIN) { a.holdWhy = 'noRoom'; return true; }
    }

    /* The player is in that box, or driving at it. No timeout, ever.
     *
     * EXCEPT FOR THE CAR THAT IS CHASING HIM, and that exception is the only
     * hold rule in this file that was logically inverted rather than merely
     * expensive. `a.pursuit` is the same shape of handle as `a.ignoreSignals`
     * above — nothing in traffic sets it, it is default-undefined, and every
     * civilian agent's behaviour is bit-identical with it absent.
     *
     * The rule says "yield the junction to the player", which is right for
     * forty ordinary cars and absurd for the one with its lights on: a trailing
     * unit is BEHIND the player by construction, so the player is in or bearing
     * down on its next box at every single junction, and the rule fires
     * continuously on exactly the unit that most needs to keep moving. It has
     * no timeout, so there is nothing else to break the hold either. Measured
     * on a driven chase it was 22 of 195 pursuing-unit samples in aggregate —
     * and near enough all of them the tail car.
     *
     * What it was written to prevent is a T-bone at the crossing the player
     * spawns next to. That protection does not go with it: the forward cone a
     * dozen lines down brakes for the hero exactly like any other solid body,
     * `GAP_MIN` still hard-stops, and a police car arriving on the player is
     * the arrest, not the accident. */
    if (heroBusy.get(node) && !a.pursuit) { a.holdWhy = 'hero'; return true; }

    // Never enter a box another car is moving through. Time-limited: a car
    // stalled IN the box would otherwise hold the approach for ever, and the
    // cone already stops us driving into a stationary obstacle.
    if (busy.get(node) && a.held < 7) { a.holdWhy = 'boxBusy'; return true; }

    // Unprotected left: yield to anything coming the other way on its own
    // green. Time-limited for the same reason — a solid stream of oncoming
    // traffic must not strand a turner for the whole cycle.
    if (conn && conn.kind === 'left' && a.held < 6 && oncoming(a, node, e)) { a.holdWhy = 'yieldLeft'; return true; }

    return false;
  }

  /** Is somebody bearing down on `node` from the opposite direction? */
  function oncoming(a, node, e) {
    for (const o of agents) {
      if (o === a || o.phase !== 'edge') continue;
      if (o.edge.to !== node) continue;
      // Opposite heading, i.e. the traffic this left turn cuts across.
      if (o.edge.dir.x * e.dir.x + o.edge.dir.z * e.dir.z > -0.9) continue;
      if (o.speed < 1.0) continue;
      const dist = o.stopS - o.s;
      // 2.6 s is about how long it takes to swing a 12 m corner from a stop.
      if (dist < o.speed * 2.6 + 4) return true;
    }
    return false;
  }

  /* ---- construction ----------------------------------------------------- */

  /** Seat a vehicle on the lane nearest (x, z) and start driving it. */
  function add(v, x, z, o = {}) {
    const near = graph.nearestEdge(x, z, o.filter);
    if (!near) return null;
    const a = new Driver(graph, v, near.edge, near.s, { rng, ...o });
    // Do not start life standing in an intersection: back the agent out to the
    // stop line of the edge it is on.
    const arc = a.next ? cornerArc(a.next) : null;
    if (arc && a.s > arc.sIn - a.half) a.s = Math.max(0, arc.sIn - a.half - 1.0);
    agents.push(a);
    agentOf.set(v, a);
    return a;
  }

  /**
   * Take a vehicle off the lane graph and return the driver that was steering
   * it, or null if it had none.
   *
   * THIS IS EVICTION, NOT DELETION. The car is not removed from the world and
   * nothing about its pose is touched: the caller (the player boosting a moving
   * car) wants the vehicle exactly where it is, at exactly the speed it was
   * doing, with nobody else steering it. `v.speed` and `v.x/z/yaw` were last
   * written by stepAgent on the previous frame and are left alone, so momentum
   * carries and there is no teleport.
   *
   * Everything keyed on the vehicle goes with the agent. `agentOf` is a plain
   * Map and MUST be cleared or the blocker logic at `blockerFor` would keep
   * finding a driver for a car nobody is driving and treat the player as
   * on-rails AI. `still` is a WeakMap and `busy`/`heroBusy` are rebuilt every
   * frame, so those need nothing.
   *
   * Afterwards the vehicle is just another solid obstacle: `agentOf.get(o)`
   * returns undefined for it, which is the same answer a parked car gives, and
   * the pass manoeuvre that already exists for parked cars handles it.
   */
  function remove(v) {
    const a = agentOf.get(v);
    if (!a) return null;
    const i = agents.indexOf(a);
    if (i >= 0) agents.splice(i, 1);
    agentOf.delete(v);
    a.evicted = true;
    return a;
  }

  return {
    agents, add, remove, step, stats,
    boxAt,
    /** The driver of a vehicle, or null. O(1) — `agents.find` is O(n). */
    driverOf: (v) => agentOf.get(v) || null,
    /** Is a node's box occupied this frame? */
    isBusy: (n) => !!busy.get(n) || !!heroBusy.get(n),
    isHeroBusy: (n) => !!heroBusy.get(n),
    cornerArc,
  };
}

export default createTraffic;
