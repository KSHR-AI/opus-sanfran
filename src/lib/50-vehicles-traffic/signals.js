/**
 * 50-vehicles-traffic / signals.js
 *
 * THE PHASE CLOCK for every signalised intersection in the district.
 *
 * WHO OWNS THIS. 50-vehicles-traffic does, and it is published as registry
 * `signals`. 40-street-props builds the mast arms and the three-lens heads, but
 * it bakes the lit lens into instanced geometry at install time and has no
 * clock; nothing anywhere in the game knew what colour a crossing was showing.
 * Traffic has to know (it stops at the line), the police will have to know (a
 * pursuit that runs reds is only interesting if there are reds to run) and the
 * player's HUD may want to. So the clock lives with the thing that consumes it
 * most and is published for everyone else. See `heads()` for the hook a props
 * module can subscribe to when it wants its lenses to follow the phase.
 *
 * ------------------------------------------------------------------ the plan
 *
 * Two-phase fixed-time, no detection — which is what a 1970s SF signal on a
 * grid actually is:
 *
 *   NS green  ->  NS amber  ->  all red  ->  EW green  ->  EW amber  ->  all red
 *
 * The north-south streets get the longer green: they run the full 477 m of the
 * district and carry the cable-car street, the east-west ones are 197 m.
 *
 * OFFSETS ARE A GREEN WAVE, not noise. Every node on the same east-west street
 * shares one offset, so an east-west car crosses the whole district on one
 * green; the offsets step down the north-south streets at one block per
 * `SZ / WAVE_SPEED` seconds, so a north-bound platoon leaving z = 62 keeps
 * catching green. The phase reference is chosen so that at clock 0 — which is
 * the frame every screenshot is taken on — the two crossings in front of the
 * on-foot and chase cameras (z = -14 and z = 62) are both showing green. A
 * preset shot of a street where every car is stopped at a red light reads as
 * broken traffic, whatever the clock says.
 */

/*
 * THE SPLIT, AND WHY IT IS NOT 13/7 ANY MORE.
 *
 * A 13 s NS green against a 7 s EW green on a 27.6 s cycle leaves an east-west
 * approach red or amber for 20.6 s of every 27.6 — 75% of the time — and two
 * independent probes measured the consequence: 34-39% of all agent-frames at a
 * dead standstill, with the longest unbroken wait (21.4 s observed) landing
 * exactly on one east-west red. Traffic that spends over a third of its life
 * stopped does not read as a city being driven through.
 *
 * WHAT BOUNDS THE CHANGE IS THE GREEN WAVE, NOT TASTE. The wave is timed along
 * the north-south streets at WAVE_SPEED, so the crossing at z = 62 sits
 * (62 - -14) / 9 = 8.44 s further into its cycle than the reference crossing at
 * z = -14, which PHASE0_AT_J0 pins at 1.5 s. Both are in shot in the preset
 * frames. So z = 62 is at phase 9.94 s at clock 0, and any GREEN_NS at or below
 * that turns the crossing in front of the on-foot and chase cameras amber —
 * a preset frame of a street stopped at a red reads as broken traffic. 11.5
 * keeps 1.56 s of margin.
 *
 * AMBER and ALL_RED are left alone deliberately. At the 13.4 m/s limit a car
 * needs about 15 m to clear a 7.4 m half-box, and 1.2 s of all-red is what buys
 * it; the probes found 0 genuine red-runs and 0 frames of conflicting green,
 * and that is not a result worth trading for another second of green.
 *
 * The CYCLE is therefore unchanged at 27.6 s — this moves 1.5 s of green from
 * the long phase to the short one, it does not shorten the wait for everybody.
 * Measured over 200 s: standstill share 36.3% -> 33.6%, cars in motion at once
 * p50 27 -> 28 of 42, fleet median distance driven 893 -> 975 m.
 */
const GREEN_NS = 11.5;
const GREEN_EW = 8.5;
const AMBER = 2.6;
const ALL_RED = 1.2;
const CYCLE = GREEN_NS + AMBER + ALL_RED + GREEN_EW + AMBER + ALL_RED;   // 27.6 s

/** Boundaries within one cycle. */
const T_NS_AMBER = GREEN_NS;
const T_NS_CLEAR = GREEN_NS + AMBER;
const T_EW_GREEN = GREEN_NS + AMBER + ALL_RED;
const T_EW_AMBER = T_EW_GREEN + GREEN_EW;
const T_EW_CLEAR = T_EW_AMBER + AMBER;

/** The speed the green wave is timed for, m/s. The hero street's own limit. */
const WAVE_SPEED = 9.0;
/**
 * Phase at clock 0 for the crossing at z = -14 — 1.5 s into its north-south
 * green. See the note above: this is the frame the screenshots are taken on.
 */
const PHASE0_AT_J0 = 1.5;

export function buildSignals(graph, terrain) {
  const nodes = [];
  const byNode = new Map();
  const byId = new Map();

  // The wave is timed along the north-south streets, which is the direction a
  // platoon runs: -Z is north, so it starts at the district's largest z.
  const zStart = Math.max(...graph.nodes.map((m) => m.z));
  // The reference row is the crossing nearest the cameras — z = -14.
  const zRef = graph.nodes.reduce(
    (m, o) => (Math.abs(o.z + 14) < Math.abs(m.z + 14) ? o : m), graph.nodes[0]).z;
  const arrival0 = (zStart - zRef) / WAVE_SPEED;

  for (const n of graph.nodes) {
    const arrival = (zStart - n.z) / WAVE_SPEED;
    const offset = ((PHASE0_AT_J0 + arrival0 - arrival) % CYCLE + CYCLE) % CYCLE;
    const rec = { node: n, id: n.id, offset, x: n.x, z: n.z };
    nodes.push(rec);
    byNode.set(n, rec);
    byId.set(n.id, rec);
  }

  let clock = 0;

  /** Where in the cycle a node is, right now. */
  function phaseT(node) {
    const rec = byNode.get(node) || byId.get(node && node.id ? node.id : node);
    if (!rec) return null;
    return (clock + rec.offset) % CYCLE;
  }

  /**
   * The colour an approach travelling along `axis` sees at `node`.
   * `axis` is the EDGE's axis: 'z' = a north-south street, 'x' = east-west.
   */
  function colorFor(node, axis) {
    const t = phaseT(node);
    if (t == null) return 'green';
    const ns = axis === 'z';
    if (t < T_NS_AMBER) return ns ? 'green' : 'red';
    if (t < T_NS_CLEAR) return ns ? 'amber' : 'red';
    if (t < T_EW_GREEN) return 'red';
    if (t < T_EW_AMBER) return ns ? 'red' : 'green';
    if (t < T_EW_CLEAR) return ns ? 'red' : 'amber';
    return 'red';
  }

  /** Seconds until the colour on `axis` changes. */
  function remaining(node, axis) {
    const t = phaseT(node);
    if (t == null) return Infinity;
    const marks = [T_NS_AMBER, T_NS_CLEAR, T_EW_GREEN, T_EW_AMBER, T_EW_CLEAR, CYCLE];
    for (const m of marks) if (t < m) return m - t;
    return CYCLE - t;
  }

  /** Full record, for a HUD or a debug overlay. */
  function phaseAt(node) {
    const t = phaseT(node);
    if (t == null) return null;
    return {
      node, t, cycle: CYCLE,
      ns: colorFor(node, 'z'), ew: colorFor(node, 'x'),
      remaining: { ns: remaining(node, 'z'), ew: remaining(node, 'x') },
    };
  }

  /** What the car on this edge sees at the node it is driving toward. */
  function forEdge(edge) {
    if (!edge || !edge.to) return null;
    return {
      node: edge.to,
      color: colorFor(edge.to, edge.axis),
      remaining: remaining(edge.to, edge.axis),
      stopLine: edge.stopLine.toPoint,
    };
  }

  /**
   * Every lens in the district, as a flat list a props module can walk each
   * frame to drive its own emissive materials:
   *   { node, axis, x, z, color }
   * 40-street-props does not consume this yet — its heads are baked instanced
   * geometry with a fixed `active` lens. This is the hook for when it does.
   */
  function heads() {
    const out = [];
    for (const rec of nodes) {
      out.push({ node: rec.node, id: rec.id, axis: 'z', x: rec.x, z: rec.z, color: colorFor(rec.node, 'z') });
      out.push({ node: rec.node, id: rec.id, axis: 'x', x: rec.x, z: rec.z, color: colorFor(rec.node, 'x') });
    }
    return out;
  }

  return {
    version: 1,
    owner: '50-vehicles-traffic',
    cycle: CYCLE,
    timings: { greenNS: GREEN_NS, greenEW: GREEN_EW, amber: AMBER, allRed: ALL_RED },
    nodes, byNode, byId,
    /** Advance the phase clock. Only the owner should call this. */
    step(dt) { clock = (clock + dt) % CYCLE; },
    get clock() { return clock; },
    set clock(v) { clock = ((v % CYCLE) + CYCLE) % CYCLE; },
    colorFor, remaining, phaseAt, phaseT, forEdge, heads,
  };
}

export default buildSignals;
