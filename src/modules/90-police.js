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
 *   • the two ends of the chase: the arrest, and getting away from it — with
 *     the HUD that says which just happened (lib/hud.js)
 *
 * THE CHASE HAS TO HAVE BOTH ENDS OR IT HAS NEITHER
 *   An arrest with no escape is a fail state in a game whose only score is a
 *   clock, and an escape with no arrest is a chase animation. So: caught means
 *   +20 s, a respawn nearby, THE PACKAGE KEPT and the run still running — see
 *   arrest() — and getting away means breaking 90 m clear of every unit for six
 *   continuous seconds, which sheds a whole star, and again, until they are
 *   gone. See the EVADE_* block and tickEscape().
 *
 *   The one thing that made the escape reachable rather than theoretical is in
 *   escalate(): a pursuit that has lost you does not get reinforcements. The
 *   spawn band is 60-190 m and the evade radius is 90 m, so a dispatcher that
 *   kept calling units in would drop one INSIDE the radius every 3.5 s and the
 *   timer could never fill.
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
 * AND THE UNIT HAS TO STOP WHEN IT GETS THERE
 *   The gate below is what made heat dispatch anybody at all. It was not the
 *   whole of "the police actually chase you", because a unit that reached the
 *   player drove straight through and took a lap of the block: traced against a
 *   parked target, gap 13.8 m -> 1.7 m -> 15.5 m in two seconds at 15 m/s, and
 *   `police.stats.contact` 0 for the session. The bust needs 1.2 continuous
 *   seconds inside 5.6 m and a car at cruise is inside that ball for 0.75 s, so
 *   the arrest was not rare, it was unreachable. `closeIn` in lib/pursuit.js is
 *   the terminal state — the last twenty metres are driven to the PLAYER'S pace
 *   rather than the lane's — and it is why `stats.standoff` and `busts` exist.
 *
 * DORMANCY, AND THE BUG IT CAUSED
 *   Same contract as every other module here — but the gate used to be
 *   `gameplay.active` ALONE, and that is what made two stars of heat dispatch
 *   nobody. `active` is "has a key or a mouse event reached 70-gameplay yet",
 *   which is the right question for a camera rig and the wrong one for the
 *   police: heat can be raised through the registry by another module or by a
 *   probe, and a wanted level with no input behind it is still a wanted level.
 *   Measured, from a cold boot with `vehicles.takeWheel` called directly and
 *   heat at 2: `police.chasing` 0 for nine seconds, `joins` 0, and `police.stats`
 *   carrying NONE of the pursuit counters — because `S.pursuit` is built one
 *   line below the gate and update() never got there.
 *
 *   So the gate is now `gameplay.active OR heat > 0`. A screenshot run sends no
 *   input AND raises no heat, so it still has exactly one police car in it — the
 *   ambient patrol, doing exactly what it was placed doing. The offence rules
 *   stay on `active`, because those watch a player who has to exist first. The
 *   lightbar animates off `ctx.time.elapsed` and therefore reads in a still; see
 *   the flash-pattern note in lib/cruiser.js.
 */
import * as THREE from 'three';
import { dressAsCruiser } from '../lib/90-police/cruiser.js';
import { createPursuit } from '../lib/90-police/pursuit.js';
import { makePoliceHud, FLASH_SECONDS } from '../lib/90-police/hud.js';

const TAG = '[90-police]';

/* ------------------------------------------------------------------ tuning */

/** Cars in the fleet, ever. The wheel pool has no free list — see vehicles.spawn.
 *  Raised to 10 to carry UNITS_FOR_STARS below. Budget checked: the pool is 640
 *  and the city was using 496, so 144 spare against the 20 extra wheels five more
 *  cruisers need. spawnPursuer recycles a standing-down unit before building a
 *  new one, so the fleet only ever grows to the high-water mark of the pursuit. */
const FLEET_MAX = 10;
/** Units on the player at each whole star of heat. Index is the star count.
 *  Two to start and two more per star: one car is a tail you can watch in the
 *  mirror, a pair is a pursuit — the second unit is what makes cutting you off
 *  possible at all, since one car can only ever be behind you. */
const UNITS_FOR_STARS = [0, 2, 4, 6, 8, 10];
/** Seconds between one unit joining a pursuit and the next. Lower = the pack
 *  builds faster, so heat escalates into a real swarm instead of a trickle. */
const JOIN_INTERVAL = 2.2;
/** The speed a pursuit really makes through this city, m/s — see the leads.
 *  Raised with PURSUIT_LIMIT_SCALE so a cut unit aims where the pack can
 *  actually be, not where a 2x-limit car would have been. */
const CUT_SPEED = 19;
/** ...and the longest a cut unit may extrapolate the player's heading, seconds.
 *  Longer lead = units peel off to cut you off two blocks ahead, not tail. */
const CUT_LEAD_MAX = 11;
/** How much faster than the posted limit a pursuit car drives. The player's car
 *  tops out at 33 m/s; at 2.0 a cruiser capped at 18-27 on this city's 9-13.4
 *  limits could be outrun on every street just by flooring it. At 2.6 they run
 *  you down on the arterials (13.4 x 2.6 = 35) and you shake them on the tight
 *  and slow streets instead — the chase is about the route now, not the pedal. */
const PURSUIT_LIMIT_SCALE = 2.6;
/** And what an off-duty patrol car drives at. */
const PATROL_LIMIT_SCALE = 1.0;
/**
 * HOW HARD A PURSUIT CAR GETS BACK UP TO SPEED — the other half of the
 * entitlement, and for two rounds the missing half.
 *
 * PURSUIT_MIN_SPEED floors a cruiser's ENTITLEMENT at 30 m/s against a player
 * car that tops out at 24.4. That is a 5.6 m/s advantage on paper and it was
 * worth nothing at all: measured across 227 samples of a driven chase, mean
 * cruise 30.99, mean actual speed 8.63, and the fraction of samples at even
 * 85% of cruise was EXACTLY ZERO. The cop-speed column of a flee trace says
 * why on its own — 4.9, 6.0, 9.3, 12.6, 16.0, 19.3, then 0, then 2.1, 5.4,
 * 8.6, 11.9. That is a clean 3.1 m/s^2 ramp, ACCEL to the decimal, restarted
 * from nothing every six seconds.
 *
 * The arithmetic is the whole bug. At ACCEL = 3.1 a car leaving a corner at
 * 5 m/s needs (30^2 - 5^2) / (2 * 3.1) = 141 m to reach 30. A block in this
 * district is 76 m, which buys sqrt(25 + 2 * 3.1 * 76) = 22.3 m/s at the
 * absolute theoretical best — under the player's 24.4 before a single blocker,
 * junction hold or corner is counted, and 30% of samples had a blocker inside
 * 25 m. Every interruption cost more road than a block provides, so a cruiser
 * sawtoothed between 5 and 16 m/s for ever while the player held 24.3 flat.
 *
 * 2.0 gives 6.2 m/s^2, which needs (900 - 25) / 12.4 = 70.6 m — inside one
 * block, so a unit that is interrupted at a junction is back at its
 * entitlement before the next one. That is the number this is chosen at: not
 * "faster", but "recovers within the length of road it is given".
 *
 * IT IS NOT A LICENCE TO GO FASTER. The cap is still PURSUIT_LIMIT_SCALE and
 * PURSUIT_MIN_SPEED; corners are still governed by the arc's own curvature
 * term, which is deliberately unscaled, so cornering is still how you shake
 * one off. Braking is not scaled either — see the integrator in traffic.js.
 * This only closes the gap between what a pursuit car is allowed to do and
 * what it manages to do.
 *
 * 3.0 GIVES 9.3 m/s^2 AND THAT IS THE NUMBER THIS IS AT NOW, for the two
 * reasons 2.0 did not cover.
 *
 *   The entitlement moved. PURSUIT_MIN_SPEED is 36; (36^2 - 25) / (2 * 6.2) is
 *   102 m and a block is 76, so at 2.0 the raise would have bought nothing on
 *   the only geometry there is. At 3.0 it is 68 m — inside a block, which is
 *   the property this constant is chosen for and not a new one.
 *
 *   AND IT IS THE FIX FOR THE SECOND CLAUSE OF "THEY CATCH YOU IF YOU RUN".
 *   A unit that has caught a STOPPED player is correctly parked at the standoff
 *   at 0 m/s — closeIn drives it to the target's pace and the target's pace is
 *   zero. The moment that player floors it the race is two launches, and the
 *   hero car is a first-order system: v' = 11 - 0.45v, i.e. 11 m/s^2 off the
 *   line, against a cruiser's 6.2. Measured from real contact at 4.1 m, holding
 *   W and nothing else: gap 4.2 -> 10.8 -> 26.7 -> 47.2 -> 66.5 -> 90.3 ->
 *   128.7 in nine seconds, with the unit reading 6.1, 3.13, 3.1, 0.23 m/s. That
 *   whole trace is one integral of 6.2 m/s^2 and no rule at all. 9.3 does not
 *   match 11, and should not — the player's car is the quicker car off the
 *   line, which is a thing a player should feel — but it turns a permanent
 *   escape into a few seconds of daylight that 36 m/s then eats back.
 */
const PURSUIT_ACCEL_SCALE = 3.0;
/**
 * WHERE A NEW UNIT COMES FROM: at least SPAWN_MIN from the player, at most
 * SPAWN_MAX, and by preference about SPAWN_WANT.
 *
 * THE BAND WAS THE OTHER HALF OF "THEY NEVER CATCH YOU", and it is arithmetic
 * rather than tuning. A pursuit closes at (pursuit speed - 24.4) m/s and item 1
 * gives it 30 s, so the gap it can eat is 30 * (V - 24.4) IF it is at its
 * entitlement the whole time, which nothing ever is. At the old 48-190 band a
 * unit answered the call a measured 222 m behind a player already at speed —
 * and 222 m needs V = 31.8 m/s sustained FLAWLESSLY for the full thirty
 * seconds, on a grid whose longest straight is 390 m. The chase was lost at
 * dispatch, before a single junction rule was consulted.
 *
 * 45-120, wanting 70, is the band where an imperfect pursuit still converges:
 * at 36 m/s the arithmetic closes 70 m in 6 s and 120 m in 10.3 s, so the
 * pursuit can spend two thirds of its thirty seconds stopped, cornering or
 * queueing and still arrive. It is still far enough out that nobody watches a
 * cruiser appear: 70 m behind a car doing 24 m/s is off the back of the frame,
 * and the visibility test below is what actually guards that.
 */
const SPAWN_MIN = 45;
const SPAWN_MAX = 120;
const SPAWN_WANT = 70;

/* ------------------------------------------------------------ being caught
 *
 * A pursuit with no end is a chase animation, not a threat: the units close,
 * ride your bumper and nothing happens. This is the end.
 *
 * WHAT COUNTS AS CAUGHT. A unit alongside you, inside BUST_RADIUS, while you
 * are doing less than BUST_SPEED, for BUST_HOLD continuous seconds. All three
 * matter. Radius alone busts you for a unit that clips past in the opposite
 * lane; speed alone busts you at every red light; and without the hold, one
 * frame of a car sliding past at 5.5 m is an arrest.
 *
 * BUST_SPEED is deliberately above walking pace and well below traffic speed:
 * 6 m/s is a car that has been cornered, boxed in or stopped. Outrun them and
 * nothing happens, which is the whole point of running.
 *
 * A FIXED RADIUS BETWEEN TWO CAR CENTRES IS NOT REACHABLE, AND THAT MADE THE
 * ARREST IMPOSSIBLE AGAIN — this time for a unit doing everything right.
 *
 * `coneGap` in traffic.js measures bumper to bumper (`fwd - a.half - o.half`)
 * and `stepAgent` hard-stops at GAP_MIN = 1.6 m. So the closest a unit can ever
 * park behind you, nose to tail, is
 *
 *     its half-length + your half-length + 1.6
 *
 * which for a cruiser (sedan 4.80 / suv 4.92) behind another car is 6.5 m, and
 * behind a van (5.85) is 7.0 m. Against BUST_RADIUS = 5.6 the unit that arrives
 * CORRECTLY is outside the bust radius and can never trigger it. Driven and
 * measured: stopped dead with the package, four units out, unit 1401 settled at
 * 6.51 m with standoff=true and held that exact gap for 41 s; the wanted level
 * then decayed out from under the pursuit and everybody stood down. No arrest.
 *
 * So the threshold is the geometry plus a margin, floored at the old constant.
 * BUST_TOUCH is GAP_MIN plus 0.7 m of slack — enough that "parked on your
 * bumper" is inside it for every pair of car specs in the district, and it
 * scales with the cars instead of guessing a number that only holds for two
 * sedans. The floor keeps the on-foot case exactly where it was: a person's
 * half-length is 0.35, so the geometry term is 5.1 and BUST_RADIUS still wins.
 */
const BUST_RADIUS = 5.6;
const BUST_TOUCH = 2.3;
const BUST_SPEED = 6.0;
const BUST_HOLD = 1.2;
/** After an arrest, nobody may re-arrest inside this many seconds. */
const BUST_COOL = 4.0;
/** What an arrest costs, in seconds on the run clock. Asked for explicitly
 *  rather than left to 80-mission's default, because the banner quotes it. */
const BUST_SECONDS = 20;
/** Metres of daylight an arrest owes you between the respawn and any unit.
 *  80-mission's own rule is 5 m for any car; a cruiser gets a wider berth. */
const RESPAWN_COP_CLEAR = 9;

/* ------------------------------------------------------------- getting away
 *
 * The other end of the same mechanic. A wanted level that only ever falls on a
 * clock (0.037/s — 27 s a star, whatever you do) makes running pointless: you
 * are not escaping, you are waiting. This is the way out, and it is a thing the
 * player DOES.
 *
 * THREE NUMBERS, AND EACH ONE IS LOAD-BEARING.
 *
 * ACQUIRE. Nothing is an escape until they had you. A unit answers a call from
 * 60-190 m away, so a pursuit spends its first ten or fifteen seconds legally
 * "further than EVADE_DIST" — and without this the player would shed a star for
 * standing still while the first car was still driving to them. The pursuit has
 * to close inside ACQUIRE_DIST once; after that, breaking away is an escape.
 *
 * EVADE_DIST / EVADE_REGAIN. Hysteresis, because the gap to a chasing car is
 * noisy at the metre level and a timer that resets on noise can never fill. Out
 * past 90 m you are losing them; they have to get back inside 72 m to have you
 * again. 90 m is a block and a half of this district — a corner and a straight,
 * i.e. genuinely out of sight, not "a bit ahead".
 *
 * EVADE_HOLD. Six continuous seconds per star. Long enough that a red light in
 * your favour is not an escape, short enough that a real getaway from three
 * stars is eighteen seconds and not a minute of driving away from an empty
 * mirror.
 */
const ACQUIRE_DIST = 45;
const EVADE_DIST = 105;
const EVADE_REGAIN = 85;
const EVADE_HOLD = 7.0;
/**
 * AND THE THING THAT MAKES THE DISTANCE GATE WINNABLE: WHETHER THEY CAN SEE YOU.
 *
 * A gate written purely in metres cannot tell the two halves of the bar apart.
 * Item 1 says flooring it down a straight must not work; item 3 says cornering
 * must. But cornering is SLOW — the critic's three escape attempts averaged
 * 12.0, 4.6 and 7.1 m/s against the car's 24.4 terminal — so any pack fast
 * enough to reel in a straight-line runner is far more than fast enough to reel
 * in someone taking corners, and no choice of EVADE_DIST / EVADE_REGAIN / HOLD
 * separates them. Widening the band to give a 12 m/s driver 7 s of margin needs
 * an 85 m band, which hands the 24.4 m/s straight-line runner the escape twice
 * over. Measured against the r4 flee trace: at EVADE_REGAIN 56 the straight-line
 * run is "losing" for 12 continuous seconds. The band is not the knob.
 *
 * Line of sight is, because it is the one quantity that differs between the two:
 * a player flooring it down the hero street is in plain view the whole way, and
 * a player who has taken two corners is not. So sight is what decides whether a
 * unit is chasing YOU or chasing WHERE YOU WERE — see PURSUIT_SEARCH_SPEED.
 *
 * HOW IT IS TESTED. This district is a grid of straight streets between solid
 * blocks, so "is there a building in the way" is exactly "does the straight line
 * between us leave the carriageway", which `terrain.isRoad` answers directly and
 * cheaply. No raycast, no scene traversal: SIGHT_DIST / SIGHT_STEP samples of a
 * couple of comparisons each, for pursuing units only. Sampling STARTS at the
 * unit and stops short of the target because the target is in a car on a road by
 * construction and the unit is too.
 *
 * SIGHT_NEAR exists so a unit that is on top of you can never be blind — there
 * is no room for a block between two cars 12 m apart, and a false "blind" there
 * would drop a unit to searching speed in the middle of an arrest.
 *
 * WITHOUT TERRAIN there is no occlusion test, and the honest default is that
 * they CAN see you: a missing module must not hand the player a free escape.
 */
const SIGHT_DIST = 150;
const SIGHT_STEP = 5;
const SIGHT_NEAR = 12;
/** Closer than this to the target, a unit stops trying to go round traffic:
 *  the only thing left in front of it is the person it has cornered. */
const OVERTAKE_UNTIL = 8.0;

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
  mission: null,
  /** Every cruiser ever built: { v, dress, unit, role, pursuing, joinedAt }. */
  fleet: [],
  pursuit: null,
  sinceJoin: 0,
  /** The star count the DISPATCHER is working to — see wantedStars(). */
  wanted: 0,
  /** Seconds of continuous contact, and the cool-down after an arrest. */
  bustFor: 0,
  bustCool: 0,
  lastBust: null,
  /** The escape: have they had you, and how long have you been clear. */
  acquired: false,
  losing: false,
  evade: 0,
  lostAt: null,
  /** Set for a moment when a star is shed, so the HUD can say so. */
  flash: null,
  /** Metres to the nearest pursuing unit, as of the last frame. */
  gapNow: Infinity,
  hud: null,
  /* Diagnostics, published on registry 'police' — merged with the pursuit's
     own counters, which is where `plans`, `commits` and `loops` come from.
     `replans` USED TO BE HERE AND WAS NEVER INCREMENTED BY ANYTHING. A counter
     that can only ever read 0 is worse than no counter: the bug report that
     started this work cited "replans:0 and commits:0" as its proof the per-unit
     update never ran, and only half of that was evidence. `loops` was here too
     and was silently shadowed by the pursuit's real one. Both are gone; if you
     want to know whether units are being driven, read `plans` and `commits`. */
  stats: {
    spawned: 0, joins: 0, standDowns: 0,
    contact: 0, busts: 0, closest: Infinity, minJoinGap: Infinity,
    /** Stars shed by getting away, and complete escapes (heat all the way to 0). */
    shed: 0, escapes: 0, joinsHeldOff: 0,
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

/**
 * A UNIT DOES NOT WAIT ITS TURN AT A JUNCTION.
 *
 * `ignoreSignals` buys the phase clock and nothing else, and once the reds were
 * running they were no longer what stopped the car. Measured over a 30 s chase
 * against a player driving at 10-17 m/s, the 1,297 frames three pursuers spent
 * below 1 m/s broke down as: boxBusy 637, coneOrSensor 240, noRoom 182,
 * yieldLeft 152, mid-corner 86. Not one frame of red.
 *
 * `boxBusy` and `yieldLeft` are the two courtesy rules — wait for the car
 * crossing the junction, yield the unprotected left — and traffic.js already
 * treats them as courtesies rather than invariants: BOTH are time-limited on
 * `a.held` (7 s and 6 s) precisely so that nothing is stranded by them, which
 * the don't-block-the-box and hero-in-the-junction rules deliberately are NOT.
 * `held` is the seconds-stopped clock those two limits read, and nothing else
 * in traffic.js reads it. Holding it above both thresholds is the same kind of
 * handle as `ignoreSignals`: this unit has done its waiting.
 *
 * WHAT IS STILL ENFORCED, and no flag here touches any of it:
 *   noRoom   nothing enters a box it cannot clear. This is the rule that stops
 *            the district seizing, and it has no timeout for anybody.
 *   hero     nothing enters a box the player is in or bearing down on. This is
 *            what stops a unit T-boning the person it is chasing.
 *   the cone the forward brake, which is what actually keeps cars apart.
 * Measured with this on: the city ran at the same fraction of cars moving as
 * without it, and the stalled fraction fell from 22.6% to the number in the
 * commit message.
 */
function clearToProceed(a) {
  if (a.held < 8) a.held = 8;
}

/* ============================================================== escalation */

/** Where the player is, and how fast, whichever way they are travelling. */
function targetState() {
  const g = S.gameplay;
  const V = S.vehicles;
  if (g && g.mode === 'car' && V && V.hero) {
    const h = V.hero;
    const sp = V.heroSpeed ? V.heroSpeed() : (h.speed || 0);
    const dir = Math.sign(sp) || 1;
    /* `half` is what the bust threshold is built out of — see BUST_TOUCH. It is
       the same half-length traffic.js measures gaps with, so the two agree on
       what "parked on your bumper" means. */
    const half = h.spec ? h.spec.len * 0.5 : 2.2;
    return { x: h.x, z: h.z, yaw: h.yaw, speed: Math.abs(sp), dir, inCar: true, half };
  }
  const p = S.actors && S.actors.player;
  const pos = p && (p.position || (p.group && p.group.position));
  if (!pos) return null;
  const yaw = p.group ? p.group.rotation.y + Math.PI : 0;
  return { x: pos.x, z: pos.z, yaw, speed: p.speed || 0, dir: 1, inCar: false, half: 0.35 };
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
    // How far off the camera axis this node is: +1 is straight down the view.
    const dx = n.x - cam.position.x, dz = n.z - cam.position.z;
    const len = Math.hypot(dx, dz) || 1;
    const facing = (dx / len) * view.x + (dz / len) * view.z;
    /* NOT "OUT OF VIEW", "NOT WATCHED APPEARING".
     *
     * The old term was `-facing * 2.0`, a flat preference for anywhere the
     * camera is not pointing — and the camera points where the player is
     * going, so the strongest thing in the scoring function was a preference
     * for spawning BEHIND a car that is driving away from you. Combined with a
     * 190 m ceiling that is how a dispatch lands 222 m back.
     *
     * What actually has to be avoided is a cruiser materialising in frame,
     * which needs both: inside the view cone AND near enough to read. Off the
     * axis, or far enough that it is two pixels of roof, being in front of the
     * player is free — and being in front is exactly where a unit that intends
     * to catch somebody should come from. */
    const seen = facing > 0.7 && d < 110 ? 1 : 0;
    const ahead = ((n.x - t.x) / d) * Math.sin(t.yaw) * t.dir
      + ((n.z - t.z) / d) * Math.cos(t.yaw) * t.dir;
    const score = ahead * 1.4 - seen * 4.0 - Math.abs(d - SPAWN_WANT) / 60;
    if (score > bestScore) { bestScore = score; best = n; }
  }
  if (!best) return null;
  /* On a lane at the node, not in the middle of the box — and on the lane that
     walks AWAY from the target. Taking `out[0]` blindly threw away up to 16 m of
     the distance band the node was chosen for: measured, a unit answering a call
     from a node 60 m out arrived on the graph 52.9 m from the player. */
  let spot = { x: best.x, z: best.z }, spotD = -1;
  for (const e of [...best.out, ...best.in]) {
    const p = g.pointOn(e, Math.min(e.length * 0.5, 16));
    const d = Math.hypot(p.x - t.x, p.z - t.z);
    if (d > spotD) { spotD = d; spot = { x: p.x, z: p.z }; }
  }
  return spot;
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
    /* `reseat` TAKES A VEHICLE, NOT ONE OF OUR RECORDS. It used to be handed
       `parked` — the record — which made `driverOf(rec)` null, `addDriver(rec,
       undefined, undefined)` fall straight out of `graph.nearestEdge(undefined)`
       and the whole call return null WITHOUT THROWING. So the branch existed,
       ran, and could never once succeed: the standby cruiser at the kerb was
       unrecruitable for the life of the session and every call built a new car
       out of a wheel pool that has no free list. Verified in the page:
       `reseat(rec)` returns null, `reseat(rec.v)` returns a driver. */
    const parked = S.fleet.find((r) => !r.pursuing && !driverOf(r) && far(r)
      && !(S.vehicles.seated && S.vehicles.hero === r.v));
    if (parked && S.vehicles.reseat
      && S.vehicles.reseat(parked.v, { limitScale: PURSUIT_LIMIT_SCALE })) {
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
  /* AND THIS CAR IS NOW A POLICE CAR TO TRAFFIC.JS, which is a different claim
     from `ignoreSignals` and buys two different things there: it does not yield
     a junction to the person it is chasing, and it closes on the car in front
     at the braking rate every agent already has rather than at the comfortable
     one. Both are documented at the site. Default-undefined, so no civilian
     agent is touched; put back in standDown with everything else. */
  a.pursuit = true;
  /* THE SCALE THIS UNIT PURSUES AT, which from here on is NOT the same thing as
     `a.limitScale`. closeIn() rewrites limitScale every frame of the last
     twenty metres to hold the unit at the standoff, so the live value is a
     speed command, not a statement about what kind of driver this is. Both are
     kept: `chaseScale` is what the pursuit is entitled to, `pursuitScale` is the
     same number where a probe reading the DRIVER can see it. */
  rec.chaseScale = PURSUIT_LIMIT_SCALE;
  a.pursuitScale = PURSUIT_LIMIT_SCALE;
  a.limitScale = PURSUIT_LIMIT_SCALE;
  /* And the entitlement is worth having. traffic.js honours `accelScale` at the
     integrator; without it `limitScale` is a number no unit ever reaches on a
     76 m grid. See PURSUIT_ACCEL_SCALE. */
  a.accelScale = PURSUIT_ACCEL_SCALE;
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
    a.pursuit = false;
    a.limitScale = PATROL_LIMIT_SCALE;
    /* AND IT DRIVES LIKE A CAR AGAIN. Same class of leak as `passLat` and
       `held` below: a flag the pursuit set is the pursuit's to put back, and a
       stood-down cruiser that keeps 6.2 m/s^2 is a civilian agent pulling away
       from every light like nothing else in the district for the rest of the
       session. */
    a.accelScale = 1;
    a.pursuitScale = null;
    a.route = null;
    // A unit that stands down mid-overtake would ride the wrong side of the
    // road for the rest of the session; traffic.js eases the offset back.
    a.passLat = 0;
    /* AND IT WAITS ITS TURN AGAIN. `clearToProceed` holds this above the two
       courtesy thresholds every frame it is pursuing; a unit that stands down
       while STOPPED would keep the exemption until it moved once, and take one
       more junction out of turn as an ordinary car. stepAgent zeroes it on the
       first frame of motion anyway, so this is one junction of blast radius —
       but a flag set by the pursuit is the pursuit's to put back. */
    a.held = 0;
  }
  rec.lat = 0; rec.passing = null; rec.passFor = 0; rec.cool = 0;
  rec.standoff = false; rec.chaseScale = 0;
  /* What it knew goes with the call. A unit that stands down blind and is later
     re-dispatched must not start the new pursuit driving to a corner it
     remembers from the old one. */
  rec.losing = false; rec.blind = false; rec.lastSeen = null;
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
/**
 * THE STAR COUNT THE DISPATCH WORKS TO, WHICH IS NOT `Math.floor(heat.level)`.
 *
 * Heat is a continuous number that decays at 0.037/s, and every offence raises
 * it by a round amount — so a two-star wanted level is the single instant the
 * level passes through exactly 2.0. Floor it and the second unit is called in,
 * drives 40 m, and is stood down again the moment the decay reaches 1.994:
 * measured, a unit that joined at t = 8.7 s was sent home at t = 9.8 s, having
 * accomplished nothing but a lightbar.
 *
 * So the dispatched level RATCHETS. It goes up the instant heat crosses a star,
 * and it only comes down once heat has fallen a WHOLE star below it — which is
 * the ~27 s per star 70-gameplay's decay is documented as giving you. Clearing
 * the heat outright still drops it to zero on the same frame, because a served
 * bust and a restarted run must call every unit off at once.
 */
function wantedStars(level) {
  const max = UNITS_FOR_STARS.length - 1;
  if (!(level > 0)) { S.wanted = 0; return 0; }
  const raw = clamp(Math.floor(level), 0, max);
  if (raw > S.wanted) S.wanted = raw;
  else if (level <= S.wanted - 1 + 1e-6) S.wanted = raw;
  return S.wanted;
}

function escalate(dt) {
  const heat = S.heat;
  const stars = wantedStars(heat ? heat.level : 0);
  const want = UNITS_FOR_STARS[stars];
  const active = S.fleet.filter((r) => r.pursuing);

  if (want === 0) {
    for (const r of active) standDown(r);
    resetEscape();
    return;
  }

  S.sinceJoin += dt;
  /* NOBODY GETS REINFORCEMENTS FOR A CAR THEY HAVE LOST.
   *
   * This is the gate that makes the escape reachable at all, and without it the
   * mechanic is dead at exactly the wanted levels where it matters. Dispatch
   * calls units in from SPAWN_MIN 60 m to SPAWN_MAX 190 m — a band that
   * STRADDLES EVADE_DIST — and at two stars or more it keeps calling every
   * JOIN_INTERVAL until the roster is full. So a player who has broken 90 m
   * clear of the one car on them would have a fresh one materialise at 60 m,
   * inside the evade radius, and the timer would go back to zero every 3.5 s
   * for ever. Same shape as the arrest that was unreachable rather than rare.
   *
   * While the evade window is open the call is HELD, not cancelled: get seen
   * again and the very next frame is eligible to dispatch. */
  if (S.losing && active.length < want) S.stats.joinsHeldOff++;
  else if (active.length < want && S.sinceJoin >= JOIN_INTERVAL) {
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

  /* Roles are assigned by seniority: the first car on the call is the tail.
   *
   * AND A CUT UNIT'S LEAD IS ITS OWN ETA, NOT A CONSTANT. It used to be
   * 1.6 + 1.7i seconds, which against a player doing 11 m/s aims 36 m up the
   * road — a third of a block, i.e. behind them by the time anyone arrives. The
   * question a cutting unit is actually asking is "where will they be when I
   * could get there", so the lead is the time it would take to cover the gap at
   * the speed a pursuit really makes through this city (CUT_SPEED, measured:
   * mean 9.4 m/s over a 30 s chase, and that is WITH the stops). Units are then
   * staggered so that three cars do not all pick the same junction.
   *
   * Capped at CUT_LEAD_MAX because the extrapolation is a straight line down
   * the player's heading, and a straight line eight seconds long is already
   * asking a lot of a grid with corners in it. */
  const t = targetState();
  const on = S.fleet.filter((r) => r.pursuing).sort((a, b) => a.joinedAt - b.joinedAt);
  on.forEach((r, i) => {
    if (i === 0) { r.role = 'trail'; r.lead = 0; return; }
    r.role = 'cut';
    const gap = t ? Math.hypot(r.v.x - t.x, r.v.z - t.z) : 60;
    const eta = clamp(gap / CUT_SPEED, 1.5, CUT_LEAD_MAX);
    r.lead = eta * (0.8 + 0.3 * (i - 1));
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

/* ================================================================== arrest
 *
 * WHAT HAPPENS WHEN THEY ACTUALLY CATCH YOU.
 *
 * Without this the pursuit has no terminal state: units close to a metre, sit
 * on the player's door and the game says nothing, so the only thing a chase can
 * cost you is the time you spend driving away from it. 80-mission already owns
 * the consequence and published the hook before any police existed —
 * `busted(seconds)` is the penalty, the respawn and the served wanted level in
 * one call, and it deliberately KEEPS the package you are carrying.
 *
 * This module's only job is to decide when. See BUST_* above for why it takes
 * all three of proximity, slowness and time.
 */
function arrest(gap) {
  const m = S.mission;
  S.stats.busts++;
  S.bustFor = 0;
  S.bustCool = BUST_COOL;
  S.wanted = 0;
  /* THE CHARGE IS TWENTY SECONDS AND THE BANNER HAS TO SAY THE TRUE NUMBER.
     `busted()` returns the penalty BANK, not what this arrest cost — a second
     bust in a run returns 40 — and `penalise()` correctly refuses to charge a
     COMPLETE run at all. So the seconds are asked for explicitly and the amount
     actually charged is the difference, which is what the HUD is shown. */
  const bank0 = m && Number.isFinite(m.penalty) ? m.penalty : 0;
  const out = m && m.busted ? m.busted(BUST_SECONDS) : null;
  const charged = m && Number.isFinite(m.penalty) ? m.penalty - bank0 : 0;
  // If 80-mission is not in this build, the wanted level still has to be served
  // — otherwise the same units re-arrest the same player every frame.
  if (!out && S.heat && S.heat.clear) S.heat.clear('busted');
  /* WHERE THEY PUT YOU BACK, AND WHY IT IS CHECKED FROM HERE.
   *
   * The respawn walks BACK down the lane you were on — which is, by
   * construction, the direction the unit that just caught you came from.
   * 80-mission's own `occupied()` rejects a spot within 5 m of any car, which
   * is enough to keep the player out of a parked van but is a car's length
   * between bumpers, and it does not know a police car from a sedan. Measured
   * in playtest: five arrests put the nearest unit 24.9 / 25.0 / 25.1 / 25.3 /
   * 26.6 m away, and the sixth put it at 5.89 m — the whole distribution, from
   * "down the block" to "close enough to read the door number".
   *
   * So this reads the result and asks for another one, through the same public
   * `respawn()` 80-mission published, rather than reaching into another
   * builder's clearance rule. A second call re-walks from the position the
   * first one produced, so the unit that was 5.9 m away is 30 m behind the
   * candidate and the retry lands clear. Twice at most: the cost of a retry is
   * another 24 m of setback and being 6 m from a cruiser that has already been
   * stood down is not a failure worth paying that repeatedly for. */
  const nearestCop = (p) => {
    let best = Infinity;
    if (!p) return best;
    for (const r of S.fleet) {
      const d = Math.hypot(r.v.x - p.x, r.v.z - p.z);
      if (d < best) best = d;
    }
    return best;
  };
  let where = out && out.respawnedAt;
  let copGap = nearestCop(where);
  for (let i = 0; i < 2 && where && copGap < RESPAWN_COP_CLEAR && m && m.respawn; i++) {
    const again = m.respawn();
    if (!again) break;
    console.log(`${TAG} respawn was ${copGap.toFixed(1)} m off a unit — asked for another`);
    where = again;
    copGap = nearestCop(where);
  }
  for (const r of S.fleet) standDown(r, 'suspect in custody');
  resetEscape();
  S.lastBust = {
    at: S.ctx ? +S.ctx.time.elapsed.toFixed(2) : 0,
    gap: +gap.toFixed(2),
    penalty: out ? out.penalty : null,
    charged: out ? +charged.toFixed(2) : null,
    carrying: out ? out.carrying : null,
    respawnedAt: where || null,
    copGap: Number.isFinite(copGap) ? +copGap.toFixed(2) : null,
  };
  S.flash = {
    kind: 'busted', at: S.lastBust.at, stars: 0,
    penalty: charged, carrying: out ? !!out.carrying : null,
  };
  console.log(`${TAG} BUSTED at ${gap.toFixed(1)} m`
    + (out ? ` — +${charged.toFixed(0)} s (bank ${(out.penalty || 0).toFixed(0)} s), respawned`
      + `${out.carrying ? ' still carrying the package' : ''}`
      + `${Number.isFinite(copGap) ? `, nearest unit ${copGap.toFixed(1)} m` : ''}`
      : ' — no mission to charge'));
}

function tickArrest(dt, t) {
  if (S.bustCool > 0) { S.bustCool -= dt; S.bustFor = 0; return; }
  if (!t) { S.bustFor = 0; return; }
  /* The nearest unit measured against ITS OWN reach — an suv parks further from
     your centre than a sedan does for the same bumper gap, so the threshold is
     per unit and the closest one is the one whose reach it is nearest to
     entering. See BUST_TOUCH for why a single constant could not be met. */
  let gap = Infinity, reach = BUST_RADIUS, best = Infinity;
  for (const r of S.fleet) {
    if (!r.pursuing) continue;
    const d = Math.hypot(r.v.x - t.x, r.v.z - t.z);
    const half = r.v.spec ? r.v.spec.len * 0.5 : 2.4;
    const at = Math.max(BUST_RADIUS, half + (t.half || 0) + BUST_TOUCH);
    if (d - at < best) { best = d - at; gap = d; reach = at; }
  }
  // Getting away is not being arrested, and neither is a unit two lanes over.
  if (gap > reach || t.speed > BUST_SPEED) {
    // Bleed rather than reset: a car that bumps you, drops back a metre for a
    // frame and closes again is one arrest, not the start of a new one.
    S.bustFor = Math.max(0, S.bustFor - dt * 2);
    return;
  }
  S.bustFor += dt;
  if (S.bustFor >= BUST_HOLD) arrest(gap);
}

/* ================================================================== escape
 *
 * WHAT HAPPENS WHEN YOU ACTUALLY GET AWAY.
 *
 * The consequence needs an opposite or the pursuit is a tax: something that
 * happens to you, that you serve, that ends when the clock says so. Losing them
 * is the skill the chase is asking for, so it has to be a thing the player DOES
 * and it has to pay out visibly. See the EVADE_* block for the three numbers.
 *
 * HOW THE LEVEL COMES DOWN, WHICH IS THE ONE AWKWARD PART. `heat` is published
 * by 70-gameplay with `level` as a GETTER — there is no setter, `raise()` clamps
 * its amount to zero at the bottom and `clear()` is all-or-nothing. The only
 * handle that moves the level down by a chosen amount is `decay(dt)`, whose own
 * docstring says it is "exposed so a test can hurry it", so hurrying it is what
 * this does: it spends decay seconds until the level is under the star below.
 *
 * The side effect is that `heat.clock` — the timestamp base for the reasons log
 * — runs ahead of `time.elapsed` by the seconds spent. Nothing reads that clock
 * for behaviour (grepped: it stamps `reasons[].at` and nothing else), which is
 * why this is a documented cost rather than a bug. The loop is bounded anyway.
 *
 * WHY IT DOES NOT DROP TO A WHOLE STAR. Landing exactly on 1.000 puts the level
 * one frame of ordinary decay below the boundary, so a two-star escape would
 * read as zero stars a second later and the pursuit would evaporate instead of
 * halving. It lands just under the top of the star below, with a full star's
 * worth of ordinary cooling still in front of it.
 */
function resetEscape() {
  S.acquired = false;
  S.losing = false;
  S.evade = 0;
}

/** Drop the wanted level by one whole star, or clear it if that reaches zero. */
function shedStar(gap) {
  const H = S.heat;
  if (!H) return;
  const from = H.level;
  const below = Math.floor(from) - 1;
  S.evade = 0;
  S.stats.shed++;
  /* ONE STAR SHEDS TO NOTHING, NOT TO 0.9 OF A STAR.
     Measured on the first run of this: an escape from a level that had decayed
     to 1.60 landed at 0.86, which is zero stars — the meter empties, dispatch
     wants nobody and every unit stands down — with the strip announcing
     "WANTED DOWN — 0 STARS" and 23 s of dead heat still on the clock behind it.
     That is a complete escape wearing the wrong label, and a level that reads
     zero everywhere but in `heat.level` is a trap for whatever reads it next. */
  if (below < 1 || !H.decay) {
    // Nothing left to shed: they have lost you outright.
    S.stats.escapes++;
    S.lostAt = S.ctx ? +S.ctx.time.elapsed.toFixed(2) : 0;
    S.wanted = 0;
    if (H.clear) H.clear('shook them off');
    /* STAND THEM DOWN HERE, not on the next frame's escalate(). update() is
       gated on `heat > 0 || gameplay.active`, so a heat-0 frame with no live
       input would never reach the dispatcher and would leave units flagged
       pursuing with `ignoreSignals` still set. */
    for (const r of S.fleet) standDown(r, 'lost the suspect');
    resetEscape();
    S.flash = { kind: 'lost', at: S.lostAt, stars: 0 };
    console.log(`${TAG} LOST THEM — wanted level clear at ${gap.toFixed(0)} m`);
    return;
  }
  const want = below + 0.9;
  let spent = 0;
  for (let i = 0; i < 400 && H.level > want + 1e-3; i++) { H.decay(2); spent += 2; }
  /* AND THE DISPATCHER LETS GO OF ITS RATCHET. `wantedStars` deliberately holds
     the dispatched level up until heat has fallen a WHOLE star, so that decay
     noise around a boundary cannot call a unit home 40 m into its drive. An
     escape is not noise — it is a discrete event with a player behind it — so
     it sets the dispatched level outright. */
  S.wanted = Math.floor(H.level);
  S.flash = { kind: 'shed', at: S.ctx ? +S.ctx.time.elapsed.toFixed(2) : 0, stars: S.wanted };
  console.log(`${TAG} you are losing them — WANTED ${S.wanted} `
    + `(${from.toFixed(2)} -> ${H.level.toFixed(2)}, ${spent} s of cooling spent) at ${gap.toFixed(0)} m`);
}

/**
 * Can this unit see the target? See SIGHT_DIST — grid-city occlusion, done by
 * asking whether the straight line between the two ever leaves the road.
 */
function hasSight(r, t) {
  const dx = t.x - r.v.x, dz = t.z - r.v.z;
  const d = Math.hypot(dx, dz);
  if (d > SIGHT_DIST) return false;
  if (d <= SIGHT_NEAR) return true;
  if (!S.onRoad) return true;
  const n = Math.ceil(d / SIGHT_STEP);
  for (let i = 1; i < n; i++) {
    const u = i / n;
    if (!S.onRoad(r.v.x + dx * u, r.v.z + dz * u)) return false;
  }
  return true;
}

/**
 * What this unit is driving at: the player, or the last place it saw them.
 *
 * A blind unit is NOT given the live target with a smaller number attached to
 * it — that would still be perfect knowledge, just slower, and a pursuit that
 * homes exactly on a player it cannot see closes the 20 m between EVADE_DIST
 * and EVADE_REGAIN in a couple of seconds no matter what speed it is capped at.
 * It is given the corner it last saw them take, which is the whole mechanic:
 * turn twice and the pack commits to the first turn.
 *
 * `speed: 0` on the stale target matters as much as the point does — plan()
 * extrapolates a cut unit's lead off the target's velocity, and extrapolating a
 * remembered velocity forward for eleven seconds is how a blind unit would
 * accidentally guess right.
 */
function aimFor(r, t, sees, elapsed) {
  if (sees) {
    r.sawAt = elapsed;
    r.lastSeen = { x: t.x, z: t.z, yaw: t.yaw, dir: t.dir || 1, speed: 0 };
    return t;
  }
  if (!r.blind || !r.lastSeen) return t;
  return r.lastSeen;
}

/**
 * The evade window. Returns the gap the HUD reads.
 *
 * The gap is over PURSUING units only: a cruiser that has already stood down is
 * an ordinary car with police paint on it, and passing one at 20 m is not being
 * caught again.
 */
function tickEscape(dt, t) {
  const H = S.heat;
  if (!H || !(H.level > 0) || !t) { S.evade = 0; S.gapNow = Infinity; return Infinity; }
  let gap = Infinity;
  let on = 0;
  for (const r of S.fleet) {
    if (!r.pursuing) continue;
    on++;
    const d = Math.hypot(r.v.x - t.x, r.v.z - t.z);
    if (d < gap) gap = d;
  }
  S.gapNow = gap;
  // You cannot lose somebody who has not found you. See ACQUIRE_DIST.
  if (!on) { S.losing = false; S.evade = 0; return gap; }
  if (gap <= ACQUIRE_DIST) S.acquired = true;
  if (!S.acquired) { S.losing = false; S.evade = 0; return gap; }
  /* THE STATE AND THE TIMER ARE TWO DIFFERENT THINGS, and conflating them cost
     the dispatch gate a unit. `losing` is "you are outrunning them RIGHT NOW";
     `evade` is how long that has been true, and shedding a star necessarily
     zeroes the timer — it has just been spent. When the gate was written
     against the timer, the frame a star was shed read as "not losing them" for
     one frame, escalate() found `sinceJoin` long past JOIN_INTERVAL and called
     a unit in through the gap. Measured in playtest: 424 frames correctly
     refused and exactly one join, at the instant of the shed. */
  if (gap <= (S.losing ? EVADE_REGAIN : EVADE_DIST)) {
    if (S.losing) console.log(`${TAG} they have you again at ${gap.toFixed(0)} m`);
    S.losing = false;
    S.evade = 0;
    return gap;
  }
  S.losing = true;
  S.evade += dt;
  if (S.evade >= EVADE_HOLD) shedStar(gap);
  return gap;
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
  // The consequence of being caught. 80-mission owns it; this module only says
  // when. Optional — a build without it still gets a pursuit that stands down.
  registry.on('mission', (m) => { S.mission = m; });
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
        /** True while the unit is holding station on the target — see closeIn. */
        standoff: !!r.standoff,
        /** What it knows: whether the pursuit has lost you, and whether THIS
         *  unit can see you. `blind` is the pair of them — see SIGHT_DIST. */
        losing: !!r.losing,
        blind: !!r.blind,
      }));
    },
    /** How many are actually on the player right now. */
    get chasing() { return S.fleet.filter((r) => r.pursuing).length; },
    get fleet() { return S.fleet.length; },
    /** The star count being dispatched to, which ratchets — see wantedStars. */
    get wanted() { return S.wanted; },
    /** Seconds of continuous contact so far, out of the BUST_HOLD it takes. */
    get closing() { return { held: +S.bustFor.toFixed(2), needs: BUST_HOLD, cool: +S.bustCool.toFixed(2) }; },
    /** The last arrest: { at, gap, penalty, charged, carrying, respawnedAt,
     *  copGap } — or null. `copGap` is how close the nearest unit was to the
     *  spot they put you back on, measured on the frame of the arrest. */
    get lastBust() { return S.lastBust; },
    /**
     * THE WAY OUT, where a probe can see it.
     *
     *   losing    are you currently clear of every unit
     *   held      seconds of that, out of `needs`
     *   acquired  has anybody been within `acquire` m of you this pursuit —
     *             until they have, there is nothing to escape from
     *   shed      stars dropped by getting away, this session
     *   escapes   times the level went all the way to zero that way
     */
    get escape() {
      return {
        losing: S.losing, held: +S.evade.toFixed(2), needs: EVADE_HOLD,
        acquired: S.acquired, at: EVADE_DIST, regain: EVADE_REGAIN,
        acquire: ACQUIRE_DIST, shed: S.stats.shed, escapes: S.stats.escapes,
        lostAt: S.lostAt,
      };
    },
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
    /** What the police HUD is saying, for a probe that cannot read pixels. */
    get hud() {
      return S.hud ? {
        strip: S.hud.stripShown, banner: S.hud.bannerShown,
        stripText: S.hud.stripText, bannerText: S.hud.bannerText,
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

  /* Laid out and layerised now, at zero opacity, so that the frame an arrest
     happens on is an opacity write and not a compositor relayout over the
     canvas. A transparent element contributes no pixels: the screenshot
     contract is unchanged. */
  try { S.hud = makePoliceHud(ctx.container); } catch (e) {
    console.warn(`${TAG} no HUD in this environment — ${e && e.message}`);
  }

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

  /* AND THE HUD IS DRAWN OUTSIDE THE GATE TOO, for a reason that is not
     cosmetic. An arrest CLEARS the heat, so the frame after a bust is a frame
     with no heat on it — and in a session driven by a probe rather than by a
     keyboard, `gameplay.active` is false as well. Drawing the banner from
     inside the gate would put it up and then never take it down again. It costs
     a handful of comparisons in a screenshot run and writes nothing, because
     nothing has flashed and nobody is losing anybody. */
  if (S.hud) {
    S.hud.set({
      losing: S.losing, held: S.evade, needs: EVADE_HOLD,
      gap: S.gapNow, flash: S.flash, elapsed: ctx.time.elapsed,
    });
    if (S.flash && ctx.time.elapsed - S.flash.at
      > (FLASH_SECONDS[S.flash.kind] || 2) + 0.5) S.flash = null;
  }

  /* THE GATE THAT WAS THE BUG. `gameplay.active` alone means the police cannot
     react to a wanted level raised by anything other than a keypress that this
     module happened to be watching for — and heat is a published service any
     module or probe may raise. A screenshot run raises none, so the dormancy
     contract is unchanged: no input and no heat is still exactly one parked
     cruiser. See the header. */
  const g = S.gameplay;
  const hot = !!(S.heat && S.heat.level > 0);
  if (!hot && !(g && g.active)) return;

  if (!S.pursuit && S.navgraph) S.pursuit = createPursuit(S.navgraph);

  // The offence rules watch a live player, so they stay on the input gate.
  if (g && g.active) tickOffences(d);

  const target = targetState();
  /* THE WAY OUT, stepped BEFORE the dispatcher, so the hold on reinforcements
     is decided by this frame's gap and not by last frame's. It runs whether or
     not a pursuit object exists — losing them is a fact about distance, not
     about the planner. */
  tickEscape(d, target);
  escalate(d);

  if (S.pursuit) {
    const t = target;
    if (t) {
      for (const r of S.fleet) {
        if (!r.pursuing) continue;
        const a = driverOf(r);
        // The player stole this cruiser, or it was otherwise unseated: it is not
        // a unit any more.
        if (!a) { standDown(r, 'lost its driver'); continue; }
        /* WHAT THIS UNIT KNOWS, decided before anything is planned with it.
           `losing` is a fact about the whole pursuit and comes straight off
           tickEscape — it is true only when the NEAREST unit is past
           EVADE_REGAIN, so nothing near the player is ever slowed by it. Sight
           is per unit. Both are read by closeIn(); see PURSUIT_LOST_SPEED. */
        const sees = hasSight(r, t);
        r.losing = S.losing;
        r.blind = S.losing && !sees;
        const aim = aimFor(r, t, sees, S.ctx.time.elapsed);
        S.pursuit.plan(r, a, aim, d);
        /* ...drive the last twenty metres to the PLAYER'S pace rather than the
           lane's, so a unit that catches somebody stops on them instead of
           sailing through at cruise and taking a lap of the block. This is what
           makes an arrest reachable at all — see closeIn() in lib/pursuit.js. */
        const gapNow = Math.hypot(r.v.x - t.x, r.v.z - t.z);
        S.pursuit.closeIn(r, a, t, gapNow);
        /* ...get it out from behind whatever it is queuing behind — but not
           round the person it has just cornered.
           THE THRESHOLD IS THE STANDOFF, NOT THE CLOSE-IN BAND. Gating the
           overtake on "is closeIn holding this car" gated it for the whole last
           24 m, and that stranded a unit permanently: measured against a player
           parked 6 m short of the z = -90 crossing, the pursuer sat 15.4 m out
           at 0 m/s for 25 s, `blockedBy` a sedan 6.4 m in front of it that was
           itself frozen by the hero-in-the-box rule, which has no timeout. Its
           own stop line was 12.8 m ahead and 3 m from the player — it had to go
           round one car to make the arrest and was forbidden to try. */
        const arrived = gapNow <= OVERTAKE_UNTIL;
        if (!arrived) S.pursuit.overtake(r, a, d, S.vehicles.all, S.onRoad);
        else if (r.passing) {
          // An overtake in flight when the unit arrives has to be put away, or
          // the car sits at the standoff 2.55 m off its own lane for ever.
          r.passing = null; r.passFor = 0; r.lat = 0; a.passLat = 0;
        }
        // ...and stop it queueing for its turn at the junction. See above.
        clearToProceed(a);
      }
      const gap = S.fleet.reduce((m, r) => (r.pursuing
        ? Math.min(m, Math.hypot(r.v.x - t.x, r.v.z - t.z)) : m), Infinity);
      if (gap < S.stats.closest) S.stats.closest = gap;
      if (gap < 6) S.stats.contact++;
    }
    tickArrest(d, t);
  }
}
