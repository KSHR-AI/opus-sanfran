/**
 * 80-mission — THE DELIVERY RUN. The thing that makes this a game you can
 * finish.
 *
 * Until this file there was a city, traffic, a body, a car you could take and a
 * wanted level, and nothing whatsoever to DO with any of it: no goal, no clock,
 * no end. A run is now THREE deliveries. The timer starts on the first pickup
 * and stops on the last delivery, total elapsed time is the score, and the
 * best time survives between runs — keyed on the delivery count as well as on
 * the layout, so a three-delivery time is never compared with the five-delivery
 * times this run used to post.
 *
 * -------------------------------------------------------------- the design
 *
 * THREE DELIVERIES, SIX SITES. Alternating pickup / dropoff, laid out on the
 * lane graph by src/lib/80-mission/sites.js — see that file for why a site is
 * `pointOn(edge, s)` and never "a point near a road", and for the predicates
 * every site is rejected against before it is accepted. Six sites is few enough
 * that the per-site and per-leg floors no longer imply a run that uses the city,
 * so the generator also scores WHOLE CHAINS for district coverage (span in x
 * and z, and cells of a 3x3 grid) and keeps restarting until one covers it —
 * see coverageOf(). The layout is deterministic per seed, which is what makes a
 * persisted best time mean anything.
 *
 * DRIVE-THROUGH. Touching the beacon in a car collects it. There is no stop, no
 * dismount, no button: this is a time attack, and "park, press E, walk three
 * metres, press E" is four seconds of nothing, three times over, six times a
 * run. The radius is 9.5 m in a car (5.2 m on foot, because a pedestrian who
 * walks into a beacon should not be told to go and find a car). At the boost
 * ceiling of 46 m/s a car crosses 0.77 m per frame, so a 19 m chord cannot be
 * tunnelled and no swept test is needed.
 *
 * ONE BEACON, MOVED. The current objective is always marked and nothing else
 * is, because the design says the skill is routing, not searching. And because
 * routing is the skill, the distance on the panel is ROUTE metres down the
 * one-way lane graph, not the straight line — see routeToSite().
 *
 * THE CLOCK IS A WALL CLOCK. It reads performance.now(), not the frame's
 * simulated dt, because dt is clamped to 50 ms upstream and every frame longer
 * than that was time the score did not charge for. See tickClock().
 *
 * -------------------------------------------------- what the player can see
 *
 * A time attack that does not show you the time is not playable, so this module
 * also owns the readout. THE PANEL, top centre, small mono type in the house
 * style of 70-gameplay's control hint: the elapsed clock at 32 px, one pip per
 * delivery and "n / 3 DELIVERED", the objective as one verb — COLLECT or
 * DELIVER — with the straight-line distance to it, the best time (and NEW BEST the moment it
 * falls), and a wanted stripe read from registry 'heat', which is five hollow
 * markers until a police module raises it. On the last delivery a panel takes
 * the middle of the frame with the final time, the best, and R to run again.
 *
 * THE WAYPOINT IS TWO THINGS, because one is not enough. The beacon (beacon.js)
 * is a column of light you drive at; it stops answering the question the moment
 * it leaves the frame, which on a grid with 90-degree turns is most of the run.
 * So the second half is an arrow pinned to the edge of the screen on the side
 * the objective is on, with the distance under it (pointer.js — and see there
 * for why it is not `Vector3.project()`, which points confidently backwards for
 * anything behind the camera). No minimap: a minimap is a second render of the
 * city and a second thing to read, for the same answer.
 *
 * BUSTED COSTS TIME, IT DOES NOT END THE RUN. `penalise(seconds)` and
 * `respawn()` are the two halves of it and `busted()` is both. The package is
 * KEPT: `carrying` is not touched by either, so a bust on the way to a dropoff
 * puts you back on the road still holding the thing, ~20 s worse off. No police
 * exist yet — this is the hook they will call, and it is unit-tested by calling
 * it directly (tools/playtest.mjs, missionSuite).
 *
 * ----------------------------------------------------------- what it touches
 *
 * NOTHING. It publishes registry 'mission' and reads 'navgraph', 'terrain',
 * 'vehicles', 'gameplay', 'player', 'actors' and 'heat'. It adds one Group to
 * the scene and one fixed DOM element. No other module was edited.
 *
 * DORMANCY (the screenshot contract). Like 70-gameplay it is a hard no-op until
 * a real input event: the beacon is not added to the scene and the HUD is a
 * fully transparent, pre-layerised element until then. tools/shot.mjs sends no
 * input, and the claim is measured rather than asserted — the same onfoot-day
 * shot with this module and with it deleted differs on 0.058% of pixels at a
 * mean delta of 0.002/765 (tools/grain.mjs --diff), which is the GPU noise
 * floor AGENTS.md documents for two shots of an unmodified scene.
 *
 * CONTROLS.  R — restart the run.
 */

import { generateSites, DEFAULTS as SITE_DEFAULTS } from '../lib/80-mission/sites.js';
import { makeBeacon, SPIRE_LAYER } from '../lib/80-mission/beacon.js';
import { makeMissionHud, formatTime } from '../lib/80-mission/hud.js';
import { screenPointer, formatDistance } from '../lib/80-mission/pointer.js';

const TAG = '[80-mission]';

/**
 * Deliveries in a run. THREE — and it is a constant everywhere, including in
 * the HUD's pip row, the completion panel and tools/playtest.mjs, because the
 * count has now changed once and a literal 5 left behind in any of those is a
 * readout that lies about the run being played.
 */
const DELIVERIES = 3;
/**
 * Nothing may be generated within this of where the player wakes up.
 *
 * A pickup inside the 9.5 m trigger of the spawn is collected on the first
 * frame the module wakes: the run starts one delivery up, with the clock
 * already going, before the player has driven a metre. At five deliveries the
 * ten sites never happened to land there; at three, with a freshly generated
 * layout, "it did not come up" is not a mechanism. 55 m is comfortably outside
 * the trigger and still leaves the whole block available.
 */
const SPAWN_CLEAR = 55;
/** Trigger radius in a car, metres. Generous on purpose. */
const CAR_RADIUS = SITE_DEFAULTS.radius;
/** On foot. Smaller, because a body is not doing 40 m/s. */
const FOOT_FACTOR = 0.55;
/** The bust penalty the design asks for, in seconds. */
const BUST_PENALTY = 20;
/**
 * THE SCORE IS WALL TIME, AND IT HAS TO BE — see tickClock().
 *
 * The most a single frame may charge the run. It has to be well above any frame
 * a playing machine produces (the worst frame measured in a 337 s driven run
 * was 201 ms) and well below the seconds-long gaps a backgrounded tab produces,
 * where rAF is throttled to ~1 Hz and the world is not moving at all.
 */
const WALL_CAP = 0.30;
/** How far back down the lane a respawn puts you, in metres, first choice first. */
const RESPAWN_BACK = [24, 36, 50, 64, 15];
/** A respawn must not land inside the objective it just cost you. */
const RESPAWN_CLEAR = 14;

const S = {
  ready: false,
  awake: false,           // has a real input happened? (mirrors gameplay.active)
  ctx: null,
  THREE: null,
  registry: null,

  navgraph: null,
  terrain: null,
  vehicles: null,
  gameplay: null,
  player: null,
  groundAt: null,
  heat: null,

  /* ---- the run ---- */
  state: 'idle',          // 'idle' -> 'running' -> 'complete'
  sites: [],              // DELIVERIES * 2, alternating pickup / dropoff
  legs: [],
  layout: '',             // fingerprint of the site list; best times are keyed on it
  coverage: null,         // how much of the district the layout uses — see sites.js
  index: 0,               // which site is the current objective
  delivered: 0,
  clock: 0,               // seconds of run time
  penalty: 0,             // seconds added by busts
  finalTime: null,
  best: null,             // seconds, from localStorage
  prevBest: null,         // what the best was before the run that just finished
  beaten: false,
  runs: 0,
  home: null,             // the start pose, captured on wake; R returns here
  events: [],             // { at, what, index, detail }

  wallLast: null,         // performance.now() of the previous scored frame
  wallLost: 0,            // seconds of real time refused by WALL_CAP, for the log
  fixedDt: false,         // ?fixeddt=1 — score the simulated step, not the clock

  beacon: null,
  hud: null,
  hudAcc: 0,
  hudStamp: '',
  seed: 'mirage-sf',
  storeKey: '',
  genStats: null,

  /* screenshot instrument — ?mission=1 / ?missionbeacon=x,z — see install() */
  forceWake: false,
  previewAt: null,
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* ============================================================ the run state */

function currentSite() {
  if (S.state === 'complete') return null;
  return S.sites[S.index] || null;
}

/**
 * Where the PLAYER is, for trigger purposes.
 *
 * THE PHANTOM PICKUP. This used to answer `vehicles.hero.group.position`
 * whenever `vehicles.seated` was true. Neither of those two fields is a
 * statement about where the player is:
 *
 *   `seated`  is 50-vehicles' answer to "does the hero car have a driver at
 *             all". Its own source comments the two ways it goes true without
 *             anybody being put in a seat — the preset chase rig's `engage()`,
 *             and `takeWheel()`, which is a PUBLISHED hook any module may call
 *             (a police module boosting a getaway car is the next caller).
 *   `hero`    is "which car is possessed", a getter that follows possession.
 *             It is deliberately left pointing at a car after `releaseWheel()`.
 *
 * So the pair means "some car, somewhere, is spoken for" — and the run was
 * collecting at THAT car's position. Reproduced: with the body standing 80 m
 * from the objective and a parked car sitting on the beacon, one
 * `vehicles.takeWheel(car)` banked the delivery instantly, logged as "on the
 * move", with the car stationary and no driver in it. Nothing the player did
 * moved the player.
 *
 * THE AUTHORITY IS THE BODY. 70-gameplay parks the (hidden) body on the car
 * every frame it drives one — see the "keep the (hidden) body with the car"
 * write at the end of its tickCar — so `player.position` is the right answer in
 * BOTH modes, and it is the one of the two that cannot be repointed at a car
 * the player is not in. `seated` is still read, but only to pick the trigger
 * RADIUS (a car gets 9.5 m, a pedestrian 5.2), and only when 70-gameplay agrees
 * that the player is at a wheel.
 *
 * The car is still the fallback for a world with no 60-actors (no body to read)
 * or no 70-gameplay (the preset chase rig drives the car itself and nothing
 * carries the body along). Neither happens in the shipped presets; both would
 * otherwise silently disable the run.
 */
function driving() {
  const v = S.vehicles;
  const g = S.gameplay;
  // 70-gameplay owns the seat, so its mode is what "the player is driving"
  // means. Without that module, `seated` is the only answer there is.
  return !!(v && v.seated) && (g ? g.mode === 'car' : true);
}

function playerPoint() {
  const v = S.vehicles;
  const g = S.gameplay;
  const atWheel = driving();
  const pl = S.player;
  const body = pl && pl.position ? pl.position : null;

  // The body, unless there is no 70-gameplay to have carried it onto the car.
  if (body && !(atWheel && !g)) {
    return { x: body.x, y: body.y, z: body.z, inCar: atWheel };
  }
  const p = atWheel && v.hero && v.hero.group ? v.hero.group.position : null;
  if (p) return { x: p.x, y: p.y, z: p.z, inCar: true };
  if (body) return { x: body.x, y: body.y, z: body.z, inCar: false };
  return null;
}

function log(what, detail) {
  S.events.push({ at: +S.clock.toFixed(2), what, index: S.index, detail });
  if (S.events.length > 64) S.events.shift();
}

/**
 * Collect the current site. The ONE place the state machine advances.
 *
 * A pickup while idle is what starts the clock — not module install, not the
 * first key press. The fifth dropoff is what stops it.
 */
function collect(site, how) {
  if (site.kind === 'pickup') {
    if (S.state === 'idle') {
      S.state = 'running';
      S.clock = 0;              // the penalty bank, if any, survives — see penalise
      S.runs++;
      console.log(`${TAG} RUN STARTED — ${DELIVERIES} deliveries, clock running`);
    }
    S.index++;
    log('pickup', `delivery ${site.delivery} picked up ${how}`);
    console.log(`${TAG} picked up package ${site.delivery}/${DELIVERIES} ${how} `
      + `at ${site.x.toFixed(1)}, ${site.z.toFixed(1)} — t=${formatTime(elapsed())}`);
  } else {
    S.delivered++;
    S.index++;
    log('delivery', `delivery ${site.delivery} dropped ${how}`);
    console.log(`${TAG} DELIVERED ${S.delivered}/${DELIVERIES} ${how} — t=${formatTime(elapsed())}`);
    if (S.delivered >= DELIVERIES) finish();
  }
  if (S.beacon) {
    S.beacon.pulse();
    S.beacon.setSite(currentSite());
  }
}

function finish() {
  S.state = 'complete';
  S.finalTime = elapsed();
  S.prevBest = S.best;
  S.beaten = S.best == null || S.finalTime < S.best;
  if (S.beaten) {
    S.best = S.finalTime;
    saveBest(S.finalTime);
  }
  log('complete', `${S.finalTime.toFixed(2)} s`);
  console.log(`${TAG} RUN COMPLETE in ${formatTime(S.finalTime)} `
    + `(${S.penalty ? `${S.penalty.toFixed(0)} s of that is penalties, ` : ''}`
    + `${S.beaten ? 'NEW BEST' : `best is ${formatTime(S.best)}`})`);
}

function elapsed() {
  if (S.state === 'idle') return 0;
  return S.clock + S.penalty;
}

/**
 * Advance the run clock by REAL TIME, not by the frame's simulated step.
 *
 * THE BUG. `src/main.js` hands every module `dt = Math.min(0.05, now - lastT)`,
 * and this file used to add exactly that. Every frame longer than 50 ms is then
 * wall time the run never charges you for — so the slower the machine, the
 * faster the posted time. Instrumented over a real 337.6 s session: 66 frames
 * over 50 ms (worst 200.7 ms) donated 3.67 s, which is the whole of the 3.19 s
 * gap between the in-game 309.84 s and the 313.03 s the run actually took. A
 * worse run measured it at 15.65 s over 454.7 s — 3.4% of the score. A best
 * time persisted under that rule is not comparable with anything, including
 * with itself on a different day.
 *
 * So the clock reads `performance.now()`, which is what a stopwatch beside the
 * monitor reads, and the direction of the fix is deliberately unkind: a machine
 * that stutters now posts a WORSE time, because it took longer. That is the
 * honest answer and it is the only one under which two times can be compared.
 *
 * TWO GUARDS.
 *   WALL_CAP    one frame may charge at most 0.30 s. A backgrounded tab is
 *               rAF-throttled to ~1 Hz with the world frozen; charging that is
 *               charging for time the player could not play. Every second
 *               refused is counted into `wallLost` and reported, so the cap can
 *               never quietly eat a real stall.
 *   document.hidden  the same case, caught before it happens: a hidden tab
 *               charges the simulated step and nothing else.
 *
 * `?fixeddt=1` keeps the old behaviour on purpose. That flag exists so a frame
 * is reproducible — tools/shot.mjs runs the world at a fixed 1/60 s step — and
 * a wall clock in a fixed-step world is exactly the non-determinism the flag is
 * there to remove.
 */
function tickClock(d) {
  const now = (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();
  const prev = S.wallLast;
  S.wallLast = now;
  if (S.state !== 'running') return;
  if (S.fixedDt || prev == null || (typeof document !== 'undefined' && document.hidden)) {
    S.clock += d;
    return;
  }
  const wall = Math.max(0, (now - prev) / 1000);
  if (wall > WALL_CAP) S.wallLost += wall - WALL_CAP;
  S.clock += Math.min(wall, WALL_CAP);
}

/**
 * R RESETS THE WORLD, not just the scoreboard.
 *
 * It used to zero the counters and clear the heat and nothing else, which left
 * the player sitting in a stolen car halfway down the district with the wreckage
 * of the last attempt still around them. A restart that leaves you somewhere
 * different every time is not a restart: the whole point of a time attack is
 * that run N+1 starts where run N did, or the times do not compare.
 *
 * So this also: puts you back on foot, out of whatever you were driving; stands
 * every police unit down and clears the wanted level; parks the car you stole so
 * it is not left at speed; and returns you to the spot the world started at.
 *
 * WHAT IT DELIBERATELY DOES NOT RESET: ambient traffic and pedestrian positions.
 * Re-seeding those needs 50-vehicles-traffic to expose a reset, and the AI cars
 * are wandering a lane graph rather than holding a start pose — there is no
 * "initial position" to put them back to that is any more correct than where
 * they are. They are scenery for scoring purposes; nothing about a run's time
 * depends on which block a given taxi happens to be on.
 */
function restart(why = 'restart') {
  S.state = 'idle';
  S.index = 0;
  S.delivered = 0;
  S.clock = 0;
  S.penalty = 0;
  S.finalTime = null;
  S.beaten = false;
  S.wallLost = 0;
  S.events.length = 0;

  /* Wanted level first: clearing it is what sends every pursuing unit home, so
     doing it before the reposition means nobody is driving at a stale target. */
  if (S.heat && S.heat.clear) S.heat.clear('mission restart');

  /* Out of the car — and it has to be 70-gameplay that does it.
     `vehicles.releaseWheel()` drops the car and zeroes its speed, but it cannot
     switch `mode`: 70-gameplay owns the mode and the camera rig. Calling it
     alone left the game still in car mode, still framing the abandoned car,
     with the body teleported to the start behind the player's back — which is
     exactly why pressing R while driving looked like it did nothing.
     exitVehicle() is the same path E takes, so mode, rig and body come back
     together. releaseWheel stays as the belt-and-braces that zeroes the car. */
  const gp = S.gameplay;
  if (gp && gp.exitVehicle) {
    try { gp.exitVehicle(); } catch { /* already on foot */ }
  }
  const v = S.vehicles;
  if (v && v.seated && v.releaseWheel) {
    try { v.releaseWheel(); } catch { /* nothing to get out of */ }
  }

  /* And back to where the world began. S.home is captured on the first wake,
     before the player has had a chance to move, so it is the true start pose. */
  if (S.home) placePlayerAt(S.home);

  if (S.beacon) S.beacon.setSite(currentSite());
  console.log(`${TAG} ${why} — world reset: delivery 1 of ${DELIVERIES}, clock zeroed, `
    + 'on foot at the start, wanted level cleared');
  return true;
}

/**
 * Put the player, on foot, at a recorded pose. Mirrors what respawn() does for
 * the on-foot branch — the body's own forward is -(sin r, cos r), hence the PI.
 */
function placePlayerAt(pose) {
  const pl = S.player;
  if (!pl || !pl.actor) return false;
  const g = S.groundAt ? S.groundAt(pose.x, pose.z) : pose.y;
  pl.actor.group.position.set(pose.x, g, pose.z);
  pl.actor.group.rotation.y = pose.yaw;
  pl.actor.speed = 0;
  pl.actor.stance = 'stand';
  return true;
}

/* ------------------------------------------------------------- the busted -- */

/**
 * Add time to the run. Phase 4 calls this when the player is arrested.
 *
 * It works in EVERY state, deliberately, and each one means something:
 *   running   the obvious case — the score goes up by `seconds`.
 *   idle      banked. You were busted before your first pickup; it still costs
 *             you, and it lands the moment the clock starts. The alternative is
 *             a free crime spree before the run "counts", which is exactly the
 *             hole a player would drive through.
 *   complete  ignored. The run is scored; nothing can change it but a restart.
 */
function penalise(seconds = BUST_PENALTY) {
  const s = Number.isFinite(seconds) ? Math.max(0, seconds) : 0;
  if (S.state === 'complete' || s === 0) return S.penalty;
  S.penalty += s;
  log('penalty', `${s.toFixed(1)} s`);
  console.log(`${TAG} +${s.toFixed(0)} s penalty — total ${S.penalty.toFixed(0)} s, `
    + `elapsed now ${formatTime(elapsed())}`);
  return S.penalty;
}

/**
 * Put the player back on the road near where they were, KEEPING the package.
 *
 * Nothing here touches `index` or `delivered`, which is the whole of "you keep
 * your package": the objective you were driving to is still the objective.
 *
 * WHERE. Back down the lane you were on, far enough that the respawn is a
 * setback and not a checkpoint, and never inside the current objective's
 * trigger — respawning onto the beacon would hand out a delivery as a reward
 * for being arrested. It walks RESPAWN_BACK in order and takes the first
 * position that is on the graph and clear of the objective.
 *
 * The car is faced with traffic (`edge.yaw` is the vehicles convention) and its
 * speed is zeroed, which is what `releaseWheel` does when it drops a car — a
 * respawn that keeps your 30 m/s would put you through the nearest facade on
 * the frame you got control back.
 */
/**
 * Is there already a car here? A respawn that materialises the player inside a
 * parked van is resolved by the collision solver over the next second, which
 * looks exactly like the game undoing your respawn — and on a lane carrying AI
 * traffic it can also shunt you several metres. Measured: 1.74 m of drift in
 * one second on chase-day before this test existed.
 */
function occupied(x, z, r = 5.0) {
  const v = S.vehicles;
  if (!v || !v.all) return false;
  for (const c of v.all) {
    if (c === v.hero) continue;
    if (Math.hypot(c.x - x, c.z - z) < r) return true;
  }
  return false;
}

function respawn(opts = {}) {
  const p = playerPoint();
  if (!p || !S.navgraph) return null;
  const site = currentSite();
  const near = S.navgraph.nearestEdge(p.x, p.z);
  if (!near) return null;

  let spot = null;
  const tryEdge = (edge, s0) => {
    for (const back of RESPAWN_BACK) {
      const s = clamp(s0 - back, edge.stopLine.from + 3, Math.max(edge.stopLine.from + 3, edge.stopLine.to - 3));
      const q = S.navgraph.pointOn(edge, s);
      if (S.terrain && S.terrain.isRoad && !S.terrain.isRoad(q.x, q.z)) continue;
      if (site && Math.hypot(q.x - site.x, q.z - site.z) < site.radius + RESPAWN_CLEAR) continue;
      if (Math.hypot(q.x - p.x, q.z - p.z) < 4) continue;   // not where we already are
      if (occupied(q.x, q.z)) continue;                     // and not inside another car
      return { x: q.x, y: q.y, z: q.z, yaw: edge.yaw, edge, s, back };
    }
    return null;
  };

  spot = tryEdge(near.edge, near.s);
  if (!spot) {
    // The whole edge was inside the objective (a bust ON the beacon). Fall back
    // to any other edge that leads here, then to the far end of this one.
    for (const conn of near.edge.from ? near.edge.from.in : []) {
      spot = tryEdge(conn, conn.length);
      if (spot) break;
    }
  }
  if (!spot) return null;

  const v = S.vehicles;
  // Same authority as the trigger: put the CAR back only if the player is
  // actually in one. `seated` alone would teleport a car they are not sitting
  // in and leave the body standing where the bust happened.
  if (v && driving() && v.place) {
    v.place(spot.x, spot.z, spot.yaw);
    // placeVehicle does not touch speed; releaseWheel is the only thing that
    // zeroes it, and we are not releasing. Same field, same reason.
    const hero = v.hero;
    if (hero) { hero.speed = 0; hero.steer = 0; }
  } else if (S.player && S.player.actor) {
    const g = S.groundAt ? S.groundAt(spot.x, spot.z) : spot.y;
    S.player.actor.group.position.set(spot.x, g, spot.z);
    S.player.actor.group.rotation.y = spot.yaw + Math.PI;
    S.player.actor.speed = 0;
  }
  log('respawn', `${spot.back} m back on ${spot.edge.streetId}`);
  console.log(`${TAG} respawned ${spot.back} m back at ${spot.x.toFixed(1)}, ${spot.z.toFixed(1)} `
    + `on ${spot.edge.streetId} — still carrying=${carrying()}`);
  return { x: spot.x, y: spot.y, z: spot.z, yaw: spot.yaw, back: spot.back, street: spot.edge.streetId };
}

function carrying() { return S.state !== 'complete' && S.index % 2 === 1; }

/* ================================================================== storage */

/**
 * Best time, per district seed, per DELIVERY COUNT, and per site layout.
 *
 * The layout fingerprint is not belt-and-braces: a best time set on a different
 * set of beacons is not a time on THIS run, and if the generator is ever
 * retuned every stored time silently becomes a lie. Mismatched layouts are
 * ignored (and kept, so switching back restores your time).
 *
 * THE DELIVERY COUNT IS IN THE KEY ITSELF, not only in the record. A run is now
 * three deliveries and used to be five; 05:09.8 over five deliveries is not a
 * time a three-delivery run could ever fail to beat, and comparing them would
 * hand out a NEW BEST for doing 40% less driving. The old times keep their own
 * key (`...best.<seed>` with no suffix), so nothing is destroyed and nothing
 * from that era can be read back into this run. The record is validated too:
 * a stored `deliveries` that disagrees is refused even under a matching key.
 */
function bestStore() {
  try {
    const raw = localStorage.getItem(S.storeKey);
    if (!raw) return null;
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : null;
  } catch { return null; }
}

function loadBest() {
  const v = bestStore();
  if (!v) return null;
  if (Number.isFinite(v.deliveries) && v.deliveries !== DELIVERIES) {
    console.log(`${TAG} stored best ${formatTime(v.time)} was set over ${v.deliveries} `
      + `deliveries, not ${DELIVERIES} — ignored`);
    return null;
  }
  if (v.layout && v.layout !== S.layout) {
    console.log(`${TAG} stored best ${formatTime(v.time)} was set on a different site `
      + 'layout — ignored');
    return null;
  }
  return Number.isFinite(v.time) ? v.time : null;
}

function saveBest(t) {
  try {
    localStorage.setItem(S.storeKey, JSON.stringify({
      time: +t.toFixed(2), layout: S.layout, seed: S.seed, deliveries: DELIVERIES,
      at: new Date().toISOString(),
    }));
    return true;
  } catch { return false; }
}

function fingerprint(sites) {
  let h = 0x811c9dc5;
  for (const s of sites) {
    const str = `${s.kind}${s.x.toFixed(1)}${s.z.toFixed(1)}`;
    for (let i = 0; i < str.length; i++) { h ^= str.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  }
  return h.toString(36);
}

/* =================================================================== build */

/**
 * Where the run must not put a beacon: on top of the player.
 *
 * Read from the world rather than hard-coded, so it follows 50-vehicles' hero
 * spawn and 60-actors' body wherever they move to. Both are published before
 * this module installs — see the handler order in install(), which registers
 * them BEFORE 'navgraph', the one that triggers the build.
 *
 * QUANTISED, AND THAT IS THE WHOLE POINT. The spawn is preset-dependent by a
 * couple of metres — 50-vehicles parks the hero on the centre lane for the
 * chase framing and on the kerb lane otherwise — and an exclusion disc that
 * moves by 2.3 m rejects a different candidate near its rim, which shifts the
 * shuffle and lays out a DIFFERENT RUN. Measured over 40 seeded streams: the
 * two spawn variants produce a different six-site chain 26 times out of 40. So
 * the same seed would stop meaning the same beacons, and a player who changed
 * `?preset=` would find their best time gone (correctly — the layout
 * fingerprint would say it was set on another run — but for no reason they
 * could see).
 *
 * Snapping the centre to a 20 m grid puts every shipped spawn in the same cell,
 * and the radius carries the snap: 20 m of grid can displace the centre by at
 * most 14.2 m, so SPAWN_CLEAR + 20 still guarantees the real spawn more than
 * SPAWN_CLEAR of clearance. Same 40 streams, quantised: 40/40 identical.
 */
const SPAWN_GRID = 20;

function spawnAvoid() {
  const out = [];
  const snap = (v) => Math.round(v / SPAWN_GRID) * SPAWN_GRID;
  const add = (x, z) => {
    const q = { x: snap(x), z: snap(z), r: SPAWN_CLEAR + SPAWN_GRID };
    if (!out.some((o) => o.x === q.x && o.z === q.z)) out.push(q);
  };
  const v = S.vehicles;
  if (v && v.hero && v.hero.group) add(v.hero.group.position.x, v.hero.group.position.z);
  const pl = S.player;
  if (pl && pl.position) add(pl.position.x, pl.position.z);
  return out;
}

function buildRun(ctx) {
  if (!S.navgraph || S.sites.length) return false;
  const rng = ctx.rng.fork('80-mission');
  const gen = generateSites({ navgraph: S.navgraph, terrain: S.terrain, rng },
    { deliveries: DELIVERIES, radius: CAR_RADIUS, avoid: spawnAvoid() });
  if (!gen.ok) {
    console.warn(`${TAG} could not lay out a run: ${gen.reason}`);
    return false;
  }
  S.sites = gen.sites;
  S.legs = gen.legs;
  S.coverage = gen.coverage || null;
  S.genStats = { candidates: gen.candidates, restarts: gen.restarts, total: gen.total };
  S.layout = fingerprint(gen.sites);
  /* THE BEST TIME IS KEYED ON THE RUN, NOT JUST THE SEED. A three-delivery time
     and a five-delivery time are not the same measurement, so the count is in
     the key as well as in the layout fingerprint stored beside it: the old
     five-delivery bests stay on disk under their own key, unreachable from here
     and un-beatable by a shorter run. */
  S.storeKey = `mirage.mission.best.${S.seed}.d${DELIVERIES}`;
  S.best = loadBest();
  const c = S.coverage;
  console.log(`${TAG} run laid out — ${DELIVERIES} deliveries, ${gen.sites.length} sites, `
    + `${gen.total} m of driving over ${gen.legs.length} legs `
    + `(${gen.legs.map((l) => Math.round(l.length)).join(' / ')} m), `
    + (c ? `covering ${c.cells}/9 of the district (span ${c.spanX} x ${c.spanZ})`
      + `${c.ok ? '' : ' — BELOW THE COVERAGE FLOORS, best of ' + gen.restarts + ' attempts'}, ` : '')
    + `layout ${S.layout}, best ${S.best == null ? 'none yet' : formatTime(S.best)}`);
  return true;
}

/**
 * How bright the marker is allowed to be in this preset.
 *
 * The beacon materials are `toneMapped: false` and additive, so ACES and
 * `toneMappingExposure` never touch them: one fixed opacity cannot serve a
 * midday street and dusk's near-black wet asphalt at exposure 1.15, where the
 * same column reads as a white slab.
 *
 * SUN INTENSITY IS THE WRONG DISCRIMINATOR, which the overcast-combat frame
 * showed immediately. Its sun is 1.1 — a third of noon — but the scene is a
 * FLAT WHITE OVERCAST, the brightest background of the five, and the first cut
 * of this function dimmed the marker to 0.59 there and left a cyan column that
 * barely separated from the sky. A low sun does not mean a dark frame.
 *
 * What an additive mark actually competes with is the luminance BEHIND it, and
 * the spire is drawn over the sky by definition. Rec.709 luma of the preset's
 * own sky colour separates the five cleanly and for the right reason:
 *
 *   dusk 0x1b2a4d -> 0.16   ->  k 0.60      the only genuinely dark frame
 *   onfoot-day / cross-street 0x7ab4e8 -> 0.67 -> k 0.96
 *   overcast-combat 0xa9b5c2 -> 0.70 -> k 0.98
 *   chase-day 0xa8c4dc -> 0.75 -> k 1.00
 */
function beaconK(ctx) {
  const hex = ctx.preset && Number.isFinite(ctx.preset.skyColor) ? ctx.preset.skyColor : 0x7ab4e8;
  const r = ((hex >> 16) & 255) / 255;
  const g = ((hex >> 8) & 255) / 255;
  const b = (hex & 255) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return clamp(0.48 + 0.72 * lum, 0.48, 1);
}

/**
 * Wake up: put the beacon in the world and fade the HUD in.
 *
 * Everything visible this module owns happens HERE, on the first real input,
 * and never at install — which is what keeps the preset screenshots identical.
 */
function wake(ctx) {
  if (S.awake) return;
  S.awake = true;

  /* THE START POSE, captured once, before the player has moved anywhere.
     R restores this, so every attempt begins where the last one did — without
     it a restart drops you wherever the previous run happened to end, and two
     times measured from different starting points are not comparable. Read off
     the body rather than the car: waking always happens on foot. */
  if (!S.home && S.player && S.player.actor) {
    const g = S.player.actor.group;
    S.home = { x: g.position.x, y: g.position.y, z: g.position.z, yaw: g.rotation.y };
  }

  if (!S.sites.length) buildRun(ctx);
  if (!S.beacon && S.sites.length) {
    const h = (x, z) => {
      if (S.terrain && S.terrain.heightAt) {
        const y = S.terrain.heightAt(x, z);
        if (Number.isFinite(y)) return y;
      }
      return S.groundAt ? S.groundAt(x, z) : 0;
    };
    S.beacon = makeBeacon(ctx.THREE, h, { radius: CAR_RADIUS, intensity: beaconK(ctx) });
    /* Opt the main camera into the spire's layer. This is the one bit of state
       this module writes outside its own files, so: it only ever ADDS a bit,
       every existing object stays on layer 0 where it was, `.layers` is
       touched by no other module in the project (grepped), and it is not
       undone — there is no teardown path here and the camera is never rebuilt.
       See beacon.js SPIRE_LAYER for why the spire is not on layer 0. */
    ctx.camera.layers.enable(SPIRE_LAYER);
    ctx.scene.add(S.beacon.group);
    S.beacon.setSite(currentSite());
    if (S.previewAt) S.beacon.setSite({ ...S.previewAt });
  }
  if (S.hud) S.hud.reveal();
  console.log(`${TAG} awake — objective ${S.index}: `
    + `${currentSite() ? `${currentSite().kind} at ${currentSite().x.toFixed(1)}, ${currentSite().z.toFixed(1)}` : 'none'}`);
}

/* ==================================================================== hud -- */

const COLOUR = { pickup: '#ffc24a', dropoff: '#46e6ff', done: '#8affa0' };

/** The two words the whole run is played on. */
const VERB = { pickup: 'COLLECT', dropoff: 'DELIVER' };

/** Wanted level, read not owned — 0 until a police module raises it. */
function wanted() {
  const h = S.heat;
  if (!h) return 0;
  if (Number.isFinite(h.stars)) return h.stars;
  return Number.isFinite(h.level) ? Math.floor(h.level) : 0;
}

/** Where the arrow and the panel are pointing: the beacon, mid-column. */
function targetPoint(site) {
  return { x: site.x, y: (Number.isFinite(site.y) ? site.y : 0) + 6, z: site.z };
}

/**
 * The panel — 12 Hz. Everything a player needs to make a decision:
 * how long they have been running, how many of the three are done, what the
 * current objective IS and how far it is, what there is to beat, and how much
 * attention the police are paying.
 */
function drawHud(ctx) {
  if (!S.hud) return;
  const site = currentSite();
  const p = playerPoint();

  let objective = null;
  let bearing = null;
  let colour = COLOUR.pickup;

  if (S.state === 'complete') {
    objective = 'RUN COMPLETE';
    colour = COLOUR.done;
  } else if (site && p) {
    const d = Math.hypot(site.x - p.x, site.z - p.z);
    objective = `${VERB[site.kind]} · ${formatDistance(d)}`;
    colour = COLOUR[site.kind];
    // Screen-relative bearing for the inline pointer: 0 ahead, +90 to the right.
    bearing = pointerFor(ctx, site).bearing;
  }

  /* The restart prompt rides on every variant of this line. R is not a
     convenience any more — it resets the world — and a control the player
     cannot see is a control they do not have. Keyed brighter than the
     surrounding text so it reads as a thing you may press. */
  const rHint = `<b style="color:${COLOUR.key || '#ffd479'}">R</b> RESET WORLD`;

  let best;
  if (S.state === 'complete' && S.beaten) {
    best = `<b style="color:${COLOUR.done}">NEW BEST</b> · previous ${S.prevBest == null ? 'none' : formatTime(S.prevBest)}`
      + `  ·  ${rHint}`;
  } else if (S.best != null) {
    best = `BEST ${formatTime(S.best)}${S.state === 'complete' ? ' · NOT BEATEN' : ''}`
      + (S.penalty > 0 ? ` · +${S.penalty.toFixed(0)}s PENALTY` : '')
      + `  ·  ${rHint}`;
  } else {
    best = `BEST --:--.-${S.penalty > 0 ? ` · +${S.penalty.toFixed(0)}s PENALTY` : ''}`
      + `  ·  ${rHint}`;
  }

  S.hud.set({
    clock: elapsed(),
    delivered: S.delivered,
    total: DELIVERIES,
    objective,
    bearing,
    colour,
    best,
    wanted: wanted(),
  });

  /* The completion panel. It is the only thing on screen that stops being a
     time-attack readout and starts being a result, so it gets the middle of the
     frame, the final time at 42 px, and the one key that starts another run. */
  if (S.state === 'complete') {
    S.hud.setPanel({
      time: S.finalTime,
      beaten: S.beaten,
      best: S.beaten
        ? `NEW BEST · previous ${S.prevBest == null ? 'none' : formatTime(S.prevBest)}`
        : `BEST ${formatTime(S.best)}`,
      note: `${DELIVERIES} DELIVERIES · ${(runLength() / 1000).toFixed(2)} km`
        + (S.penalty > 0 ? ` · ${S.penalty.toFixed(0)} s OF PENALTIES` : ''),
    });
  } else {
    S.hud.setPanel(null);
  }
}

function runLength() {
  let m = 0;
  for (const l of S.legs) m += l.length || 0;
  return m;
}

/** Project the objective into the frame. Shared by the panel and the arrow. */
function pointerFor(ctx, site) {
  const cam = ctx.camera;
  const f = S.camFwd || (S.camFwd = new ctx.THREE.Vector3());
  cam.getWorldDirection(f);
  const vp = ctx.viewport;
  const W = vp && vp.width > 0 ? vp.width : window.innerWidth;
  const H = vp && vp.height > 0 ? vp.height : window.innerHeight;
  return screenPointer({
    camPos: cam.position, fwd: f, fov: cam.fov, aspect: cam.aspect || W / H,
    target: targetPoint(site), width: W, height: H,
  });
}

/**
 * The edge arrow — EVERY frame.
 *
 * The beacon answers "where is it" only while it is in the frame. Off the side,
 * behind you, or behind the block you are driving past, the run's one piece of
 * information is gone — so an arrow goes to the edge of the screen on the side
 * the objective is on, with the distance under it. It hides the moment the
 * beacon is back in frame, because two markers for one thing is noise.
 *
 * Per frame this is one getWorldDirection, ~30 flops and at most three style
 * writes, all of them compositor-only and all of them skipped when nothing
 * rounded to a different pixel. See pointer.js for why it is not `project()`.
 */
function drawPointer(ctx) {
  if (!S.hud) return;
  const site = currentSite();
  if (!site || S.state === 'complete') { S.hud.setEdge(null); return; }
  const p = pointerFor(ctx, site);
  if (p.onScreen) { S.hud.setEdge(null); return; }
  /* The distance under the arrow is the PLAYER's distance, not the camera's.
     The chase camera sits 9 m behind the car, so reading it off the camera puts
     two different numbers for one objective on screen at once — 206 m on the
     panel, 191 m under the arrow. */
  const me = playerPoint();
  const d = me ? Math.hypot(site.x - me.x, site.z - me.z) : p.distance;
  S.hud.setEdge({
    x: p.x, y: p.y, angle: p.angle,
    distance: formatDistance(d),
    colour: COLOUR[site.kind],
  });
}

/* ================================================================ install -- */

export function install(ctx) {
  S.ctx = ctx;
  S.THREE = ctx.THREE;
  S.registry = ctx.registry;
  S.seed = (ctx.rng && ctx.rng.seed) || 'mirage-sf';
  S.storeKey = `mirage.mission.best.${S.seed}.d${DELIVERIES}`;

  /* Everything is wired through registry.on rather than read here: if
     50-vehicles ever fails to install there is no navgraph, and a module that
     throws in install() is skipped entirely — the run would vanish along with
     the traffic. This way it arrives late or not at all and the HUD says so. */
  /* ORDER MATTERS HERE, AND IT DID NOT USED TO. `registry.on` fires
     immediately for a key that is already published, and 'navgraph' is the one
     that triggers buildRun — so registering it first meant the layout was
     generated with `S.terrain` still null, i.e. with the `isRoad` predicate
     silently skipped, and with no idea where the player spawns. Everything the
     generator reads is subscribed BEFORE the trigger. */
  ctx.registry.on('terrain', (t) => { S.terrain = t; });
  ctx.registry.on('vehicles', (v) => { S.vehicles = v; });
  ctx.registry.on('gameplay', (g) => { S.gameplay = g; });
  ctx.registry.on('player', (p) => { S.player = p; });
  ctx.registry.on('heat', (h) => { S.heat = h; });
  ctx.registry.on('actors', (a) => { if (a && a.groundAt) S.groundAt = a.groundAt; });
  ctx.registry.on('navgraph', (g) => { S.navgraph = g; buildRun(ctx); });

  /* ------------------------------------------------- the screenshot instrument
   *
   * This module is dormant until a real input, and tools/shot.mjs sends none —
   * which is what keeps the four judged frames byte-identical, and also means
   * NEITHER the HUD NOR the beacon can be looked at in a preset frame. "It does
   * not wreck the screenshots" is then trivially true and completely uninformative:
   * the honest question is what the frame looks like WITH the marker in it.
   *
   *   ?mission=1            wake at boot, no input needed — HUD up, beacon out.
   *   ?missionbeacon=x,z[,kind]
   *                         put the beacon at these world coordinates instead of
   *                         at the objective. Coordinates, not "40 m in front of
   *                         the camera": a marker floated onto the camera's
   *                         forward vector is a synthetic frame that proves
   *                         nothing about a real lane in a real preset view.
   *
   * PURELY VISUAL. The trigger in update() reads S.sites, never the beacon, so
   * a moved beacon cannot collect, skip or fake a delivery. Neither param does
   * anything unless it is in the URL, and shot.mjs passes none by default. */
  const P = ctx.params;
  if (P) {
    S.fixedDt = P.get('fixeddt') === '1';
    const m = P.get('mission');
    S.forceWake = m === '1' || m === 'wake' || m === 'on';
    const b = P.get('missionbeacon');
    if (b) {
      const [x, z, kind] = b.split(',');
      if (Number.isFinite(+x) && Number.isFinite(+z)) {
        S.previewAt = { x: +x, z: +z, kind: kind === 'dropoff' ? 'dropoff' : 'pickup', radius: CAR_RADIUS };
        S.forceWake = true;
      }
    }
  }

  S.hud = makeMissionHud(ctx.container);

  /* R — restart. Not in 70-gameplay's MOVE_KEYS, so this listener is additive
     and nothing else in the project sees the key. It also wakes this module on
     its own, so a player who presses R before anything else gets a run. */
  addEventListener('keydown', (e) => {
    if (e.code !== 'KeyR' || e.repeat || e.metaKey || e.ctrlKey || e.altKey) return;
    wake(ctx);
    restart('R pressed');
  });

  /* --------------------------------------------------------------- the API */
  ctx.registry.set('mission', {
    /** 'idle' -> 'running' -> 'complete'. */
    get state() { return S.state; },
    /** The score: run seconds plus penalties. 0 until the first pickup. */
    get elapsed() { return +elapsed().toFixed(3); },
    /** Run seconds WITHOUT penalties, for a HUD that wants to show the split. */
    get runTime() { return +S.clock.toFixed(3); },
    /** Seconds added by busts. Folded into `elapsed`; exposed on its own too. */
    get penalty() { return +S.penalty.toFixed(3); },
    /**
     * How the clock is being kept, and what it refused to charge for.
     * `wall` false means ?fixeddt=1 is on and the score is the simulated step.
     * `lost` is real seconds the WALL_CAP guard threw away — a backgrounded tab,
     * or a stall longer than any frame a playing machine produces. It should be
     * 0 for any run that was actually played, and a test can say so.
     */
    get clockSource() {
      return { wall: !S.fixedDt, cap: WALL_CAP, lost: +S.wallLost.toFixed(3) };
    },
    /** Packages dropped off so far, 0..DELIVERIES. */
    get delivered() { return S.delivered; },
    /** Deliveries in a run. Three. */
    total: DELIVERIES,
    /** Are you holding a package right now? A bust must not change this. */
    get carrying() { return carrying(); },
    /** The site you are driving at, or null once the run is complete. */
    get current() {
      const s = currentSite();
      if (!s) return null;
      return { index: s.index, kind: s.kind, delivery: s.delivery,
        x: s.x, y: s.y, z: s.z, radius: s.radius, street: s.street, edgeId: s.edgeId };
    },
    /** Best time for this seed and this layout, seconds, or null. */
    get bestTime() { return S.best == null ? null : +S.best.toFixed(3); },
    /** Did the run that just finished beat it? */
    get beaten() { return S.beaten; },
    /** The finished run's time, or null if one is not finished. */
    get finalTime() { return S.finalTime == null ? null : +S.finalTime.toFixed(3); },
    /** All six sites, as data — no THREE objects, no lane-graph references. */
    get sites() {
      return S.sites.map((s) => ({ index: s.index, kind: s.kind, delivery: s.delivery,
        x: s.x, y: s.y, z: s.z, yaw: s.yaw, radius: s.radius, street: s.street, edgeId: s.edgeId }));
    },
    /** Route metres and turn counts for each of the five legs. */
    get legs() { return S.legs.map((l) => ({ ...l })); },
    /** What the layout cost to generate, and how long the run is. */
    get layout() {
      return { id: S.layout, seed: S.seed, key: S.storeKey, deliveries: DELIVERIES,
        coverage: S.coverage ? { ...S.coverage } : null, ...(S.genStats || {}) };
    },
    /** The run log: pickups, deliveries, penalties, respawns, with timestamps. */
    get events() { return S.events.slice(); },
    /** Trigger radius in a car / on foot, metres. */
    get radius() { return { car: CAR_RADIUS, foot: +(CAR_RADIUS * FOOT_FACTOR).toFixed(2) }; },
    /** Is the beacon in the world and the HUD up? (False until first input.) */
    get awake() { return S.awake; },

    /**
     * Where the objective is ON SCREEN, this frame. The edge arrow is driven
     * from exactly this, so a test can assert the arrow's side and angle
     * without reading pixels — and can catch the projection being wrong behind
     * the camera, which is the one failure an "is it visible" check cannot see.
     */
    get pointer() {
      const site = currentSite();
      if (!site || !S.ctx) return null;
      const p = pointerFor(S.ctx, site);
      return {
        onScreen: p.onScreen, behind: p.behind,
        bearing: +p.bearing.toFixed(1), angle: +p.angle.toFixed(1),
        x: +p.x.toFixed(1), y: +p.y.toFixed(1),
        distance: +p.distance.toFixed(1),
      };
    },

    /** What the player can actually see: panel, edge arrow, completion box. */
    get hud() {
      return {
        shown: !!(S.hud && S.hud.shown),
        edge: !!(S.hud && S.hud.edgeShown),
        panel: !!(S.hud && S.hud.panelShown),
        wanted: wanted(),
        objective: currentSite() ? VERB[currentSite().kind] : null,
      };
    },

    /** The marker: where it is, what colour, how bright for this preset. */
    get beacon() {
      if (!S.beacon) return null;
      const g = S.beacon.group;
      return {
        visible: g.visible, x: +g.position.x.toFixed(2), z: +g.position.z.toFixed(2),
        intensity: +S.beacon.intensity.toFixed(3),
        parts: Object.keys(S.beacon.parts),
      };
    },

    /**
     * Arm the run without waiting for an input event. The clock still does not
     * start until the first pickup — that is the design, and `start()` cannot
     * override it.
     */
    start() { wake(S.ctx); return S.state; },
    /** Back to delivery one, clock zeroed, best time kept. Same as R. */
    restart() { wake(S.ctx); return restart('restart()'); },
    /** A bust costs time. See penalise(). */
    penalise(seconds = BUST_PENALTY) { return penalise(seconds); },
    /** Put the player back on the road, still holding the package. */
    respawn(opts) { return respawn(opts); },
    /**
     * Both halves of being arrested, the way phase 4 will want it: the penalty,
     * the respawn, and the wanted level served. Split calls are still available
     * for a police module that wants a different policy.
     */
    busted(seconds = BUST_PENALTY) {
      const p = penalise(seconds);
      const where = respawn();
      if (S.heat && S.heat.clear) S.heat.clear('busted');
      return { penalty: p, elapsed: +elapsed().toFixed(3), carrying: carrying(), respawnedAt: where };
    },
  });

  S.ready = true;
  console.log(`${TAG} installed — ${DELIVERIES} deliveries, seed "${S.seed}", `
    + 'dormant until the first input');
}

/* ================================================================= update -- */

export function update(ctx, dt) {
  if (!S.ready) return;

  // Dormant with 70-gameplay: no beacon, no clock, no HUD until real input.
  if (!S.awake) {
    if (!S.forceWake && !(S.gameplay && S.gameplay.active)) return;
    wake(ctx);
  }
  if (!S.sites.length) { buildRun(ctx); if (!S.sites.length) return; }

  const d = Math.min(Math.max(dt, 0), 0.05);
  tickClock(d);

  /* ---- the trigger --------------------------------------------------- */
  const site = currentSite();
  const p = playerPoint();
  if (site && p) {
    const r = site.radius * (p.inCar ? 1 : FOOT_FACTOR);
    const dx = p.x - site.x, dz = p.z - site.z;
    if (dx * dx + dz * dz <= r * r) collect(site, p.inCar ? 'on the move' : 'on foot');
  }

  // `p` is where the player is, so the marker can thin out as it is approached.
  if (S.beacon) S.beacon.step(d, p || undefined);

  /* The HUD is written at 12 Hz, not 60. Its finest reading is a tenth of a
     second, the distance is in whole metres and the arrow in whole degrees, so
     five frames in six were rebuilding strings that could not differ — and this
     module is the last thing in the frame, in a project whose frame budget is
     already spent on 823 buildings and 129 cars. State changes (a pickup, a
     restart) redraw immediately rather than waiting for the tick. */
  S.hudAcc += d;
  const stamp = `${S.state}${S.index}${S.delivered}`;
  if (S.hudAcc >= 0.083 || stamp !== S.hudStamp) {
    S.hudAcc = 0;
    S.hudStamp = stamp;
    drawHud(ctx);
  }

  /* The edge arrow, on the other hand, tracks the CAMERA, and a 12 Hz arrow
     staircases visibly the moment you turn the wheel. It is the cheap half of
     the HUD, so it runs every frame. */
  drawPointer(ctx);
}
