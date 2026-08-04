/**
 * 90-police — the law.
 *
 * WHAT THIS OWNS
 *   • the cruisers themselves: stock 50-vehicles hulls, spawned through that
 *     module's runtime spawn API, dressed as police cars here (lib/cruiser.js)
 *   • one ambient patrol unit that exists from boot, so the city has police in
 *     it whether or not anybody has done anything wrong
 *   • pursuit: units that route to the player's LIVE position every frame and
 *     RUN RED LIGHTS to do it
 *   • escalation off registry 'heat', and the offences that raise it
 *
 * WHY THE UNITS RUN REDS, WHICH IS THE WHOLE DESIGN
 *   Phase 2 measured a pursuer that closed 317 m to 6.6 m on a fleeing player —
 *   and spent 32.3% of its frames below 1 m/s. Doubling its speed cap moved the
 *   mean speed by 0.1 m/s, because it was not slow, it was STOPPED: 2249 frames
 *   at a red light against 444 behind a car, 327 at an occupied junction box and
 *   313 with no room on the far side. With `ignoreSignals` the stopped fraction
 *   fell to 10.0%. That one flag is worth 22 points of duty cycle and there is
 *   nothing else on the table anywhere near it.
 *
 *   It skips the phase clock and NOTHING ELSE. The don't-block-the-box rule, the
 *   room-on-the-far-side rule and the player-is-in-the-junction rule all still
 *   apply to a police car, because those are not traffic law — they are the
 *   invariants that stop the district seizing and stop an AI car T-boning the
 *   player. A police force that ran those over would deadlock the city inside a
 *   minute, which is a worse bug than a slow pursuit.
 *
 * DORMANCY
 *   Same contract as every other module here. Escalation, pursuit and every heat
 *   source are gated on `gameplay.active`, so a screenshot run has exactly one
 *   police car in it — the ambient patrol — doing exactly what it was placed
 *   doing. The lightbar animates off `ctx.time.elapsed` and therefore reads in a
 *   still; see the flash-pattern note in lib/cruiser.js.
 */
import * as THREE from 'three';
import { dressAsCruiser } from '../lib/90-police/cruiser.js';
import { createPursuit } from '../lib/90-police/pursuit.js';

const TAG = '[90-police]';

/* ------------------------------------------------------------------ tuning */

/** Cars in the fleet, ever. The wheel pool has no free list — see vehicles.spawn. */
const FLEET_MAX = 5;
/** Units on the player at each whole star of heat. Index is the star count. */
const UNITS_FOR_STARS = [0, 1, 2, 3, 4, 5];
/** Seconds between one unit joining a pursuit and the next. */
const JOIN_INTERVAL = 3.5;
/** How much faster than the posted limit a pursuit car drives. */
const PURSUIT_LIMIT_SCALE = 2.0;
/** And what an off-duty patrol car drives at. */
const PATROL_LIMIT_SCALE = 1.0;
/** Where a new unit comes from: at least this far from the player, at most this. */
const SPAWN_MIN = 60;
const SPAWN_MAX = 190;

/* ------------------------------------------------------------------- state */

const S = {
  installed: false,
  ctx: null,
  scene: null,
  night: false,
  lightsOn: false,
  vehicles: null,
  navgraph: null,
  heat: null,
  gameplay: null,
  actors: null,
  /** Every cruiser ever built: { v, dress, unit, role, pursuing, joinedAt }. */
  fleet: [],
  pursuit: null,
  sinceJoin: 0,
  /** Diagnostics, published on registry 'police'. */
  stats: {
    spawned: 0, joins: 0, standDowns: 0, replans: 0, loops: 0,
    contact: 0, closest: Infinity, minJoinGap: Infinity,
  },
  offence: null,           // the heat sources — see lib/offences below
};

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

/* ============================================================ the cruisers */

/** Build one police car, or null if the world cannot take another vehicle. */
function buildCruiser(x, z, { drive = true, yaw = 0 } = {}) {
  const V = S.vehicles;
  if (!V || typeof V.spawn !== 'function') return null;
  if (S.fleet.length >= FLEET_MAX) return null;
  const unit = S.fleet.length + 1;
  const born = V.spawn(x, z, {
    // A big saloon and an SUV are what a US department actually runs, and the
    // two archetypes read differently enough that a three-car pursuit does not
    // look like one car printed three times.
    key: unit % 3 === 2 ? 'suv' : 'sedan',
    hex: 0xf0f2f4,
    drive, yaw,
    limitScale: PATROL_LIMIT_SCALE,
  });
  if (!born) return null;
  born.v.police = true;
  const dress = dressAsCruiser(THREE, born.v, {
    unit, night: S.night, lightsOn: S.lightsOn,
  });
  const rec = {
    unit, v: born.v, dress,
    role: 'patrol',          // 'patrol' | 'trail' | 'cut'
    pursuing: false,
    lead: 0,                 // seconds of interception lead for a 'cut' unit
    joinedAt: 0,
    committedNext: null,
    hold: 0,
  };
  S.fleet.push(rec);
  S.stats.spawned++;
  return rec;
}

/** The AI driver of a unit, or null if the player has stolen the car. */
const driverOf = (rec) => (S.vehicles ? S.vehicles.driverOf(rec.v) : null);

/* ============================================================== escalation */

/** Where the player is, and how fast, whichever way they are travelling. */
function targetState() {
  const g = S.gameplay;
  const V = S.vehicles;
  if (g && g.mode === 'car' && V && V.hero) {
    const h = V.hero;
    const sp = V.heroSpeed ? V.heroSpeed() : (h.speed || 0);
    const dir = Math.sign(sp) || 1;
    return { x: h.x, z: h.z, yaw: h.yaw, speed: Math.abs(sp), dir, inCar: true };
  }
  const p = S.actors && S.actors.player;
  const pos = p && (p.position || (p.group && p.group.position));
  if (!pos) return null;
  const yaw = p.group ? p.group.rotation.y + Math.PI : 0;
  return { x: pos.x, z: pos.z, yaw, speed: p.speed || 0, dir: 1, inCar: false };
}

/**
 * A place to come from.
 *
 * NOT ON TOP OF THE PLAYER, and not in front of the camera either: a unit that
 * pops into existence in frame is worse than no unit at all. Candidates are
 * intersections of the district's own graph, filtered to a band of distance
 * from the target and biased AWAY from the direction the camera is looking, and
 * the choice is deterministic given the world state — no rng.
 */
function spawnPointFor(t) {
  const g = S.navgraph;
  if (!g || !g.nodes.length) return null;
  const cam = S.ctx.camera;
  const view = new THREE.Vector3();
  cam.getWorldDirection(view);
  let best = null, bestScore = -Infinity;
  for (const n of g.nodes) {
    const d = Math.hypot(n.x - t.x, n.z - t.z);
    if (d < SPAWN_MIN || d > SPAWN_MAX) continue;
    // How far off the camera axis this node is: +1 is dead behind the camera.
    const dx = n.x - cam.position.x, dz = n.z - cam.position.z;
    const len = Math.hypot(dx, dz) || 1;
    const facing = (dx / len) * view.x + (dz / len) * view.z;
    // Prefer: out of view, and roughly in the direction the player is heading,
    // so the unit arrives from ahead rather than trailing hopelessly behind.
    const ahead = ((n.x - t.x) / d) * Math.sin(t.yaw) * t.dir
      + ((n.z - t.z) / d) * Math.cos(t.yaw) * t.dir;
    const score = -facing * 2.0 + ahead * 1.2 - Math.abs(d - 140) / 200;
    if (score > bestScore) { bestScore = score; best = n; }
  }
  if (!best) return null;
  // On a lane at the node, not in the middle of the box.
  const e = best.out[0] || best.in[0];
  if (!e) return { x: best.x, z: best.z };
  const p = g.pointOn(e, Math.min(e.length * 0.5, 16));
  return { x: p.x, z: p.z };
}

/**
 * PUBLIC: put a pursuit unit on the road at (x, z) and send it after the player.
 *
 * This is the runtime spawn the phase 2 probe asked for. It recycles first: a
 * cruiser that has already been built and stood down is somewhere in the
 * district driving as ordinary traffic, and re-recruiting it costs nothing,
 * while a fresh car costs four slots of a wheel pool that cannot be freed.
 */
function spawnPursuer(x, z) {
  /* A RECYCLED UNIT STILL HAS TO COME FROM SOMEWHERE ELSE.
   *
   * Recycling is free and building is not, so this used to take the first
   * stood-down cruiser it could find — wherever it happened to be. A unit that
   * has just stood down is, by construction, right next to the player, so at
   * the next raise it was re-recruited on the spot: playtest measured one
   * answering the call 6 m from the player's bumper, which is not a pursuit
   * arriving, it is a police car appearing out of nothing in the middle of the
   * frame. Candidates are filtered to the same distance band a fresh spawn
   * point is chosen from, and the FARTHEST one wins.
   *
   * If nothing is far enough and no new car can be built, this returns null and
   * escalate() simply tries again on the next JOIN_INTERVAL, by which time the
   * near unit has driven somewhere. No unit is better than a teleported one. */
  const t = targetState();
  const far = (r) => !t || Math.hypot(r.v.x - t.x, r.v.z - t.z) >= SPAWN_MIN;
  const dist = (r) => (t ? Math.hypot(r.v.x - t.x, r.v.z - t.z) : Infinity);
  let rec = S.fleet
    .filter((r) => !r.pursuing && driverOf(r) && far(r))
    .sort((a, b) => dist(b) - dist(a))[0] || null;
  if (!rec) {
    // The standby car at the kerb has no driver — it is furniture until
    // somebody calls it in. `reseat` is the other half of takeWheel's eviction
    // and puts it back on the lane graph where it stands, which is cheaper than
    // a new car and is the only way the kerbside unit ever gets to do anything.
    const parked = S.fleet.find((r) => !r.pursuing && !driverOf(r) && far(r)
      && !(S.vehicles.seated && S.vehicles.hero === r.v));
    if (parked && S.vehicles.reseat && S.vehicles.reseat(parked)) {
      rec = parked;
      console.log(`${TAG} unit ${1400 + rec.unit} pulling off the kerb`);
    }
  }
  if (!rec) {
    rec = buildCruiser(x, z);
    if (!rec) return null;
  }
  joinPursuit(rec);
  return rec;
}

function joinPursuit(rec) {
  const a = driverOf(rec);
  if (!a) return false;
  rec.pursuing = true;
  rec.joinedAt = S.ctx ? S.ctx.time.elapsed : 0;
  // How far away it was when it answered. Published, because "the unit did not
  // appear on top of the player" is the whole contract of the spawn point and
  // it cannot be checked after the car has driven anywhere.
  const t0 = targetState();
  rec.joinGap = t0 ? Math.hypot(rec.v.x - t0.x, rec.v.z - t0.z) : Infinity;
  if (rec.joinGap < S.stats.minJoinGap) S.stats.minJoinGap = rec.joinGap;
  // THE FINDING. Everything else about a pursuit is a rounding error next to it.
  a.ignoreSignals = true;
  a.limitScale = PURSUIT_LIMIT_SCALE;
  a.route = null;
  rec.committedNext = null;
  S.stats.joins++;
  console.log(`${TAG} unit ${1400 + rec.unit} joining the pursuit `
    + `at ${rec.v.x.toFixed(0)}, ${rec.v.z.toFixed(0)}`);
  return true;
}

function standDown(rec, why = 'heat cleared') {
  const a = driverOf(rec);
  if (a) {
    a.ignoreSignals = false;
    a.limitScale = PATROL_LIMIT_SCALE;
    a.route = null;
    // A unit that stands down mid-overtake would ride the wrong side of the
    // road for the rest of the session; traffic.js eases the offset back.
    a.passLat = 0;
  }
  rec.lat = 0; rec.passing = null; rec.passFor = 0; rec.cool = 0;
  if (!rec.pursuing) return;
  rec.pursuing = false;
  rec.role = 'patrol';
  rec.committedNext = null;
  S.stats.standDowns++;
  console.log(`${TAG} unit ${1400 + rec.unit} standing down — ${why}`);
}

/**
 * How many units should be on the player, and what each of them is doing.
 *
 *   1 star   one car, and it trails you. A single unit that tries to cut you
 *            off simply loses you, because there is nobody else on your tail.
 *   2+       the extra units DO NOT trail. Each is given a lead time and routes
 *            to where the player will BE, not to where they are — one unit two
 *            seconds ahead, the next four, the next six. On a grid that is what
 *            "cut you off" reduces to: arrive at a junction the player is about
 *            to cross, from a street they are not on.
 */
function escalate(dt) {
  const heat = S.heat;
  const stars = heat ? clamp(Math.floor(heat.level), 0, UNITS_FOR_STARS.length - 1) : 0;
  const want = UNITS_FOR_STARS[stars];
  const active = S.fleet.filter((r) => r.pursuing);

  if (want === 0) {
    for (const r of active) standDown(r);
    return;
  }

  S.sinceJoin += dt;
  if (active.length < want && S.sinceJoin >= JOIN_INTERVAL) {
    const t = targetState();
    if (t) {
      const p = spawnPointFor(t);
      const rec = spawnPursuer(p ? p.x : t.x, p ? p.z : t.z);
      if (rec) S.sinceJoin = 0;
    }
  } else if (active.length > want) {
    // Shed the newest joiners first — the ones that have invested least.
    active.sort((a, b) => b.joinedAt - a.joinedAt);
    for (let i = 0; i < active.length - want; i++) standDown(active[i], 'wanted level fell');
  }

  // Roles are assigned by seniority: the first car on the call is the tail.
  const on = S.fleet.filter((r) => r.pursuing).sort((a, b) => a.joinedAt - b.joinedAt);
  on.forEach((r, i) => {
    if (i === 0) { r.role = 'trail'; r.lead = 0; } else { r.role = 'cut'; r.lead = 1.6 + i * 1.7; }
  });
}

/* ================================================================== offences
 *
 * WHAT RAISES HEAT, AND THE ONE THING THAT MUST NOT.
 *
 * Boosting an OCCUPIED car already raises it, in 70-gameplay, where the crime
 * happens. These are the three this module adds, and every one of them is a
 * thing the player DOES, not a thing that happens to them:
 *
 *   PEDESTRIAN     driving into a body at more than walking pace.
 *   RAMMING        closing on another vehicle hard enough to be deliberate.
 *   SPEEDING       sustained, and the threshold is measured against a real
 *                  delivery run rather than guessed — see SPEED_* below.
 *
 * A CLEAN DELIVERY RUN MUST DRAW NOTHING. That is a requirement, not a
 * preference: the player has to be able to choose to be careful, and a rule
 * that fires on ordinary fast driving takes the choice away.
 */

/** Metres per second above which sustained travel counts as reckless. */
const SPEED_OVER = 23.2;
/** Continuous seconds over that speed before it is an offence. */
const SPEED_FOR = 15.0;
/** Heat per offence. */
const HEAT_PED = 1.0;
const HEAT_RAM = 0.5;
const HEAT_SPEED = 0.5;
/** Closing speed that makes a touch a ram, m/s. ~32 km/h of difference: a
 *  crash, not a nudge in a queue. */
const RAM_CLOSING = 9.0;

function makeOffences() {
  return {
    /** Seconds of continuous travel above SPEED_OVER, and the worst ever seen. */
    fast: 0, fastPeak: 0, speedTicks: 0,
    /** Per-target cool-downs so one collision is one offence. */
    lastPed: new WeakMap(),
    lastRam: new WeakMap(),
    prevGap: new WeakMap(),
    peds: 0, rams: 0, speeds: 0,
    /** Set true only once the rule has been measured against a clean run. */
    speedingArmed: true,
  };
}

function tickOffences(dt) {
  const O = S.offence;
  const heat = S.heat;
  const g = S.gameplay;
  if (!O || !heat || !g || g.mode !== 'car') { if (O) O.fast = 0; return; }
  const V = S.vehicles;
  const hero = V && V.hero;
  if (!hero) return;
  const speed = Math.abs(V.heroSpeed ? V.heroSpeed() : hero.speed || 0);
  const now = S.ctx.time.elapsed;

  /* ---- sustained speeding ---------------------------------------------- */
  if (speed > SPEED_OVER) {
    O.fast += dt;
    if (O.fast > O.fastPeak) O.fastPeak = O.fast;
    if (O.fast >= SPEED_FOR) {
      O.fast = 0;
      O.speeds++;
      if (O.speedingArmed) {
        heat.raise('speeding', HEAT_SPEED,
          `${speed.toFixed(0)} m/s held for ${SPEED_FOR.toFixed(0)} s`);
      }
    }
  } else {
    O.fast = 0;
  }

  /* ---- pedestrians ------------------------------------------------------ */
  const peds = S.actors && S.actors.peds;
  if (peds && speed > 3.5) {
    /* THE CAR'S OWN BOX, NOT A CIRCLE AROUND IT. A radius of half the car's
       length is 3.2 m, which is most of the pavement on either side: the first
       version booked the player for running somebody down 0.36 s into a run,
       for driving PAST a pedestrian standing at the kerb. Longitudinal and
       lateral are tested separately against the actual body. */
    const halfL = hero.spec.len * 0.5 + 0.30;
    const halfW = hero.spec.wid * 0.5 + 0.30;
    const sy = Math.sin(hero.yaw), cy = Math.cos(hero.yaw);
    for (const ped of peds) {
      const p = ped.group ? ped.group.position : ped.position;
      if (!p) continue;
      const dx = p.x - hero.x, dz = p.z - hero.z;
      const fwd = dx * sy + dz * cy;
      const lat = dx * cy - dz * sy;
      if (Math.abs(fwd) > halfL || Math.abs(lat) > halfW) continue;
      const last = O.lastPed.get(ped) || -99;
      if (now - last < 4) continue;
      O.lastPed.set(ped, now);
      O.peds++;
      heat.raise('ped-hit', HEAT_PED, `ran a pedestrian down at ${speed.toFixed(0)} m/s`);
      break;                          // one body, one offence, one frame
    }
  }

  /* ---- ramming ----------------------------------------------------------
     There is no impact event to listen to: the collision world pushes the car
     out of whatever it hit and nothing reports the hit. So the contact is
     measured geometrically and the closing speed differentiated — which is also
     what separates a deliberate ram from rolling into a bumper in a queue.

     TWO THINGS THIS HAS TO GET RIGHT, AND THE FIRST VERSION GOT BOTH WRONG.

     A CAR IS NOT A CIRCLE. Modelling both bodies as discs of 0.42 x length
     makes any vehicle within about 4 m a "contact" — which includes the whole
     of the adjacent lane, so overtaking anything at speed booked the player for
     ramming it. Measured on a 400 s drive: 70 offences. The test is now the
     hero's own box against the other car's extent projected onto the hero's
     axes, which is what "I hit it" actually means.

     AND BEING HIT IS NOT RAMMING. An AI car running into the back of a player
     stopped at a light shuts the gap exactly as fast as a player driving into
     one. The offence is driving INTO something, so it has to be in front of us
     and the player's own velocity has to account for most of the closing. */
  if (V.all && speed > 4) {
    const halfL = hero.spec.len * 0.5;
    const halfW = hero.spec.wid * 0.5;
    const sy = Math.sin(hero.yaw), cy = Math.cos(hero.yaw);
    for (const o of V.all) {
      if (o === hero || !o.spec) continue;
      const dx = o.x - hero.x, dz = o.z - hero.z;
      if (dx * dx + dz * dz > 196) continue;                  // 14 m
      const fwd = dx * sy + dz * cy;
      const lat = dx * cy - dz * sy;
      // The other car's half-extent along each of OUR axes.
      const c = Math.abs(Math.cos(o.yaw - hero.yaw)), sn = Math.abs(Math.sin(o.yaw - hero.yaw));
      const eF = 0.5 * (o.spec.len * c + o.spec.wid * sn);
      const eL = 0.5 * (o.spec.len * sn + o.spec.wid * c);
      const gap = Math.abs(fwd) - halfL - eF;
      const prev = O.prevGap.get(o);
      O.prevGap.set(o, { gap, at: now });
      if (fwd < 0) continue;                                  // behind us: not our doing
      if (gap > 0.35 || Math.abs(lat) > halfW + eL + 0.25) continue;
      /* The previous gap has to be from the PREVIOUS FRAME. A car that left the
         14 m window and came back leaves a stale reading behind it, and the
         difference over that hole is not a closing speed: an early version
         booked the player for "ramming a coupe at 175 m/s". */
      if (!prev || now - prev.at > 0.1) continue;
      const closing = (prev.gap - gap) / Math.max(dt, 1e-3);
      if (closing < RAM_CLOSING) continue;
      const d = Math.hypot(dx, dz) || 1;
      const dirS = Math.sign(hero.speed || 1);
      const byHero = (sy * (dx / d) + cy * (dz / d)) * speed * dirS;
      if (byHero < closing * 0.6) continue;
      const last = O.lastRam.get(o) || -99;
      if (now - last < 3) continue;
      O.lastRam.set(o, now);
      O.rams++;
      heat.raise('ram-vehicle', HEAT_RAM,
        `rammed a ${o.key} at ${closing.toFixed(0)} m/s closing`);
      break;
    }
  }
}

/* =================================================================== frame */

/**
 * WHICH BARS ARE LIT.
 *
 *   pursuing            yes — that is what a pursuit looks like.
 *   parked at the kerb  yes. A stopped cruiser with its bar on is a unit on a
 *                       call, which is what the standby car is, and it is also
 *                       what puts a working lightbar in every screenshot.
 *   back in traffic     NO. A unit that has stood down is an ordinary car with
 *                       police livery; leaving its bar strobing would make the
 *                       city look like a permanent emergency.
 *   stolen by the player NO.
 */
function tickLightbars(elapsed) {
  for (const r of S.fleet) {
    const stolen = S.vehicles && S.vehicles.seated && S.vehicles.hero === r.v;
    const lit = !stolen && (r.pursuing || !driverOf(r));
    r.dress.flash(elapsed, lit);
  }
}

export function install(ctx) {
  const { registry, preset } = ctx;
  S.ctx = ctx;
  S.scene = ctx.scene;
  S.rng = ctx.rng.fork('90-police');
  S.lightsOn = !!preset.streetlights || preset.overcast > 0.75 || preset.sunElevation < 9;
  S.night = !!preset.streetlights || preset.sunElevation < 0;
  S.offence = makeOffences();

  registry.on('navgraph', (g) => { S.navgraph = g; });
  registry.on('terrain', (t) => {
    // Only for the overtake's "is there tarmac where I am about to be" test.
    S.onRoad = t && typeof t.isRoad === 'function'
      ? (x, z) => { try { return !!t.isRoad(x, z); } catch { return false; } } : null;
  });
  registry.on('heat', (h) => { S.heat = h; });
  registry.on('gameplay', (g) => { S.gameplay = g; });
  registry.on('actors', (a) => { S.actors = a; });
  registry.on('vehicles', (v) => {
    S.vehicles = v;
    if (!S.installed) seedPatrol();
  });

  registry.set('police', {
    /** Every cruiser in the world: { unit, pursuing, role, x, z, speed }. */
    get units() {
      return S.fleet.map((r) => ({
        unit: 1400 + r.unit, pursuing: r.pursuing, role: r.role,
        x: +r.v.x.toFixed(2), z: +r.v.z.toFixed(2), speed: +(r.v.speed || 0).toFixed(2),
        hasDriver: !!driverOf(r),
      }));
    },
    /** How many are actually on the player right now. */
    get chasing() { return S.fleet.filter((r) => r.pursuing).length; },
    get fleet() { return S.fleet.length; },
    get stats() { return { ...S.stats, ...(S.pursuit ? S.pursuit.stats : {}) }; },
    /** The offence counters, including the speeding window that never fired. */
    get offences() {
      const O = S.offence;
      return O ? {
        peds: O.peds, rams: O.rams, speeds: O.speeds,
        speedingFor: +O.fast.toFixed(2), longestSpeedingWindow: +O.fastPeak.toFixed(2),
        threshold: SPEED_OVER, needs: SPEED_FOR, armed: O.speedingArmed,
      } : null;
    },
    /** Put a unit on the road at (x, z) and send it after the player. */
    spawnPursuer(x, z) { return spawnPursuer(x, z) ? true : false; },
    /** Every unit gives up and goes back to being traffic. */
    standDown() { for (const r of S.fleet) standDown(r, 'asked to'); },
    /** Distance from the player to the nearest pursuing unit, or Infinity. */
    get gap() {
      const t = targetState();
      if (!t) return Infinity;
      let best = Infinity;
      for (const r of S.fleet) {
        if (!r.pursuing) continue;
        const d = Math.hypot(r.v.x - t.x, r.v.z - t.z);
        if (d < best) best = d;
      }
      return best;
    },
  });

  S.installed = true;
  console.log(`${TAG} installed — night=${S.night}, lights=${S.lightsOn}`);
}

/**
 * The one police car that exists before anybody does anything wrong.
 *
 * It is an ordinary AI car on the lane graph with a lit bar, seeded on the hero
 * street heading toward the camera. Two jobs: the city has police in it at
 * rest, and the lightbar is in a screenshot — including the dusk frame, which
 * is the only preset dark enough to prove the bar reads as a light source
 * rather than as a red-painted box.
 */
function seedPatrol() {
  /* WHERE IT SITS, AND WHY IT IS PARKED RATHER THAN DRIVING.
   *
   * The first version put it in the oncoming lane. Two things were wrong with
   * that. It starts from rest on the lane graph and `traffic.add` backs a new
   * agent out of the intersection box it lands in, so "spawn it at z = -14"
   * actually produced a car at z = -24.4 — 31 m out, directly behind the
   * player's shoulder in the dusk framing, four blue pixels wide. And a
   * stationary car in a travel lane in front of the camera is the exact
   * PASS_STILL obstacle that jams a block.
   *
   * So it is parked, on the east kerb, in the gap the parked rows leave north
   * of the z = -14 crossing (`inIntersection` keeps that stretch clear, which is
   * why there is a free slot 13 m from the camera at all). Nose out into the
   * road at a few degrees, the way a unit stops when it has pulled somebody
   * over. Bar lit — that is what makes the dusk frame able to prove the
   * lightbar reads as a light source rather than as a red-painted box.
   */
  const rec = buildCruiser(6.25, -4.4, { drive: false, yaw: Math.PI - 0.13 });
  if (!rec) { console.warn(`${TAG} could not seed the ambient patrol unit`); return; }
  console.log(`${TAG} standby unit ${1400 + rec.unit} at the kerb `
    + `${rec.v.x.toFixed(1)}, ${rec.v.z.toFixed(1)} — parked, bar lit`);
}

export function update(ctx, dt) {
  if (!S.installed) return;
  const d = Math.min(dt, 0.05);

  // The bar animates in every preset, awake or not: it is a light on a car, not
  // a piece of gameplay, and a screenshot has to be able to see it.
  tickLightbars(ctx.time.elapsed);

  const g = S.gameplay;
  if (!g || !g.active) return;          // dormant until the first real input

  if (!S.pursuit && S.navgraph) S.pursuit = createPursuit(S.navgraph);

  tickOffences(d);
  escalate(d);

  if (S.pursuit) {
    const t = targetState();
    if (t) {
      for (const r of S.fleet) {
        if (!r.pursuing) continue;
        const a = driverOf(r);
        // The player stole this cruiser, or it was otherwise unseated: it is not
        // a unit any more.
        if (!a) { standDown(r, 'lost its driver'); continue; }
        S.pursuit.plan(r, a, t, d);
        // ...and get it out from behind whatever it is queuing behind.
        S.pursuit.overtake(r, a, d, S.vehicles.all, S.onRoad);
      }
      const gap = S.fleet.reduce((m, r) => (r.pursuing
        ? Math.min(m, Math.hypot(r.v.x - t.x, r.v.z - t.z)) : m), Infinity);
      if (gap < S.stats.closest) S.stats.closest = gap;
      if (gap < 6) S.stats.contact++;
    }
  }
}
