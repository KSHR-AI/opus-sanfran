/**
 * 70-gameplay — integrator-owned glue. Not a builder piece; it adds no geometry,
 * no materials and no lights. It exists because the six builder modules each
 * solved half of "playing", and nobody owned the seam:
 *
 *   60-actors  walks a character and runs a third-person camera, but only when
 *              `preset.kind` is onfoot/combat, and it has never heard of a car.
 *   50-vehicles drives the hero car and runs a chase camera, but only when
 *              `preset.kind === 'chase'`, and it has never heard of the player.
 *
 * So before this file the game was two disjoint demos selected by URL: in
 * onfoot-day you could walk but never drive, in chase-day you could drive but
 * there was no character in the world at all. This module makes it one game —
 * walk up to a car, press E, drive it, press E again and get out — in every
 * preset, with one control scheme.
 *
 * ANY CAR (added this round)
 *   Until now "a car" meant one designated vehicle: toggleSeat measured your
 *   distance to `vehicles.hero` and refused otherwise, so 122 of the city's 123
 *   cars were scenery. Possession is now a role 50-vehicles hands out —
 *   `vehicles.takeWheel(v)` / `releaseWheel()` — and E takes the NEAREST
 *   drivable car, parked or moving. Taking one that is being driven evicts its
 *   AI driver off the lane graph and raises the wanted level; taking a parked
 *   one is free. Every hero* accessor resolves to whatever you are in, so none
 *   of the driving code below had to change.
 *
 * CONTROLS
 *   W A S D / arrows   walk, or throttle + steer when seated
 *   Shift              sprint / boost
 *   Space              brake (in a vehicle)
 *   E                  enter the nearest vehicle / get out
 *   mouse (click to capture)  look
 *
 * HOW IT AVOIDS FIGHTING THE OTHER TWO
 *   Ordering — modules install and update in filename order, so this file runs
 *   last and its camera write is final.
 *   On foot — it does nothing at all when 60-actors has a rig; that module
 *   already walks the body AND drives its animation off `actor.speed`, and
 *   duplicating it here would double the walk speed. It only takes over foot
 *   locomotion in presets where 60-actors declined to build a rig (chase).
 *   Seated — it sets `registry.get('player').suspended = true`, which stops
 *   60-actors moving the body and touching the camera, and calls
 *   `vehicles.releaseChaseRig()` so 50-vehicles stops integrating the same car.
 *   The car itself is only ever moved through `vehicles.drive()`, because every
 *   tyre in the city lives in one InstancedMesh that 50-vehicles owns.
 *
 * DORMANCY (the screenshot contract)
 *   update() returns immediately until a genuine key or captured-mouse event has
 *   been seen. tools/shot.mjs sends no input, so all four preset screenshots are
 *   byte-identical with and without this file. The on-screen control hint is
 *   created fully transparent and only faded in by that same first input, so it
 *   can never appear in a screenshot either — see makeHud for why it is opacity
 *   and not display, which cost 45-56 ms on the first key press of the session.
 *
 * THE CAMERA (added this round)
 *   Neither third-person rig ever asked whether the camera could BE where it was
 *   put, so standing near a facade put the camera inside the building. This file
 *   now shortens the boom to the first blocker, for both rigs, using the same
 *   collision world the bodies use — see resolveCameraBoom. It is the last thing
 *   in the project that writes ctx.camera, and it is behind the same dormancy
 *   gate as everything else here.
 *
 * COLLISION (added this round — see src/lib/70-gameplay/collision.js)
 *   Before this, nothing in the project consulted a footprint: the player, the
 *   pedestrians and the hero car all walked and drove straight through walls,
 *   parked cars and each other. Collision lives here rather than in 60-actors
 *   or 50-vehicles because it is a seam — it needs building footprints, vehicle
 *   boxes and actor positions at once, and no single builder owns all three.
 *
 *   It is published as `registry.get('collision')`, a service the other pieces
 *   can consume; nothing in 60-actors or 50-vehicles was edited. Instead this
 *   module CORRECTS what they did, on the frame they did it: module update order
 *   is filename order, so by the time this runs 60-actors has already moved the
 *   body and the pedestrians and 50-vehicles has already integrated the traffic.
 *   Correcting after the fact costs one frame of camera lag at sub-decimetre
 *   corrections (and even that is cancelled — see resolvePlayer) and needs no
 *   other builder to change a line.
 *
 *   Like everything else here it is dormant until real input, so the four
 *   preset screenshots are unchanged and the one-time world build costs a
 *   screenshot run nothing.
 */

import { CollisionWorld, MASK_VEHICLE, MASK_ALL } from '../lib/70-gameplay/collision.js';

const TAG = '[70-gameplay]';

const S = {
  ready: false,
  active: false,          // has a real input event happened yet?
  mode: 'foot',           // 'foot' | 'car'
  player: null,           // registry 'player'
  vehicles: null,         // registry 'vehicles'
  groundAt: null,
  keys: new Set(),
  dyaw: 0,
  dpitch: 0,
  ownFoot: false,         // true when 60-actors built no rig and we must walk the body
  foot: { yaw: 0, pitch: 0.06, dist: 4.6 },
  cam: { orbit: 0, pitch: 0.10, pos: null, look: null, seeded: false },
  hud: null,
  THREE: null,

  /* ---- collision ---- */
  world: null,            // CollisionWorld, built lazily on the first live frame
  worldTried: false,
  enabled: true,          // ?nocollide=1 turns the whole thing off for A/B
  buildings: null,
  props: null,            // registry 'street-props' — the furniture footprints
  peds: null,
  pedState: [],           // parallel to peds: home lane + last resolved position
  prev: { x: 0, z: 0, valid: false },
  heroPrev: { x: 0, z: 0, yaw: 0, valid: false },
  out: { x: 0, z: 0, hit: false, depth: 0, nx: 0, nz: 0, push: 0 },
  unstuck: 0,
  turnarounds: 0,        // pedestrians that gave up on a blocked lane and went back

  /* ---- camera boom ---- */
  boom: { k: 1, focus: null, pulled: 0, frames: 0, worst: 1, hidBody: false },

  /* ---- wanted level — see the heat section ---- */
  heat: { level: 0, sinceRaise: 0, clock: 0, reasons: [] },
};

/* Body radii. The character is ~0.45 m across the shoulders, so 0.34 leaves the
   coat clipping a facade by a couple of centimetres rather than stopping the
   player a visible gap short of it — which reads far worse than a light clip. */
const PLAYER_R = 0.34;
const PED_R = 0.28;
/* Per-frame correction budget. A body that starts deep inside a wall walks out
   over a second or so instead of teleporting across the block; nothing in this
   game moves fast enough to legitimately need more than this in one frame. */
const PLAYER_MAX_PUSH = 1.5;

/* Anything bigger than this between frames was a teleport (E, respawn), not
   locomotion, so the swept test is restarted from the new position. */
const TELEPORT = 3.0;

/* Chase camera geometry. Seeded to sit close to the chase preset's hand-tuned
   framing (camera 9.45 m behind the car, 2.6 m up) so engaging from that preset
   is a short glide rather than a jump cut. */
const CAM_DIST = 8.9;
const CAM_HEIGHT = 2.72;
const LOOK_HEIGHT = 1.05;
const LOOK_AHEAD = 6.0;
/* How far from a car's CENTRE you may be and still get in. It was a test
   against one designated car; it is now the radius of a nearest-car search, so
   it has to be read as a reach: 6 m clears a 5.2 m van's own half-length plus a
   door's width, and is short enough that standing on the pavement between two
   parked rows still resolves to the one you are next to. */
const ENTER_RANGE = 6.0;

const WALK = 1.65;
const RUN = 5.1;

/* Camera boom. The camera is a small sphere on a stick from the focus point;
   CAM_R is that sphere and CAM_HALF_H the vertical slab the world is tested
   against at each sample along the stick.

   CAM_MIN is the last-resort floor, and 0.35 m is not a taste call — it is the
   geometry. The body comes to rest 0.42 m off a facade plane (its own radius is
   0.34), so a camera on a boom aimed into that facade has 0.42 m of legal room
   and nothing longer than that can be outside the wall. A larger floor — 0.85 m
   was tried — is the same bug with a shorter stick: measured, camera still
   inside the footprint. At the floor the shot is close over the character's
   shoulder, which is what every third-person game does when you jam yourself
   into a corner, and it only ever happens with a wall within a metre AND the
   camera pointed at it. */
const CAM_R = 0.30;
const CAM_HALF_H = 0.22;
const CAM_MIN = 0.35;
/* ...and below this much boom the character is no longer a subject, it is an
   occluder: measured by photographing it, the back of the coat fills the whole
   1280x720 frame at 0.35 m. Trading "the camera is in a wall" for "the camera
   is in a jacket" is not a fix, so on the short end the body is taken out of
   the frame — the same thing every third-person camera does when it is forced
   in against a surface. The foot contact decals go with it (they are scene-level
   meshes, not children of the body), which is why this reuses setPlayerVisible. */
const BODY_HIDE = 1.20;
/* Ground clearance for the camera, for the SF hills: a boom swung downhill can
   end up under the road even with nothing solid in the way. */
const CAM_GROUND = 0.40;
/* Asymmetric, and that asymmetry is the whole trick. Coming IN has to be nearly
   instant or the camera is briefly inside the wall every time you back up to
   one; going back OUT has to be slow, or every pole, meter and street tree that
   crosses the boom for two frames fires the camera at your head and back. */
const BOOM_IN = 30;
const BOOM_OUT = 4.5;

/* ------------------------------------------------------------------ input -- */

const MOVE_KEYS = [
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'ShiftLeft', 'ShiftRight', 'Space', 'KeyE',
];

function installInput(ctx) {
  const el = ctx.renderer.domElement;

  const wake = () => {
    if (S.active) return;
    S.active = true;
    // Opacity only — see makeHud. Anything that changes layout here is a
    // five-frame stall on the first key of the session.
    if (S.hud) S.hud.style.opacity = '0.82';
    engage(ctx);
  };

  addEventListener('keydown', (e) => {
    if (!MOVE_KEYS.includes(e.code)) return;
    // Space scrolls the page and E is otherwise harmless; both are ours now.
    if (e.code === 'Space') e.preventDefault();
    const fresh = !S.keys.has(e.code);
    S.keys.add(e.code);
    wake();
    if (e.code === 'KeyE' && fresh) toggleSeat(ctx);
  });
  addEventListener('keyup', (e) => S.keys.delete(e.code));
  addEventListener('blur', () => S.keys.clear());

  /* Two modules want the mouse. 60-actors installs its own pointerdown handler
     on this same canvas and also calls requestPointerLock, so a single click
     fired TWO requests, and Chrome does not treat that as idempotent: the
     observed event sequence on one click is `pointerlockchange(unlocked)`
     followed by `pointerlockerror` — the second request aborts the first, and
     whether you end up captured is a coin flip. Collapsing duplicate requests
     within one gesture is the fix, and it belongs here because this file is the
     seam; the alternative would be editing another builder's module.

     (Honest caveat: pointer lock also fails outright under Playwright for
     reasons that are nothing to do with this — the automated window is not the
     OS foreground window — so this removes a real race but its user-visible
     impact is not something the harness can prove.) */
  if (!el.__mirageLockGuard) {
    el.__mirageLockGuard = true;
    const raw = el.requestPointerLock ? el.requestPointerLock.bind(el) : null;
    if (raw) {
      let pending = 0;
      el.requestPointerLock = function guardedRequestPointerLock(...args) {
        const now = (performance && performance.now) ? performance.now() : Date.now();
        if (document.pointerLockElement === el) return undefined;
        if (now - pending < 400) return undefined;   // same gesture, already asked
        pending = now;
        // Returns a promise in current Chrome and rejects outright in headless,
        // where an unhandled rejection would land in window.__ERRORS and fail
        // every shot.
        const r = raw(...args);
        if (r && r.catch) r.catch(() => {});
        return r;
      };
    }
  }

  el.addEventListener('pointerdown', () => {
    if (document.pointerLockElement === el || !el.requestPointerLock) return;
    try { const r = el.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch { /* no capture */ }
  });
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== el) return;
    S.dyaw -= e.movementX * 0.0026;
    S.dpitch -= e.movementY * 0.0021;
    wake();
  });

  /* Drag-to-look fallback.

     Every look path in this project early-returned unless the pointer was
     captured, so when pointer lock is unavailable the camera could not be moved
     at all — the game looked frozen in place. That is not a rare edge: pointer
     lock is refused outright by permissions policy in embedded contexts
     (document.featurePolicy.allowsFeature('pointer-lock') === false, observed in
     a real browser serving this page), it needs a user gesture everywhere, and
     it never works under automation. Capture is the nice path, not the only one.

     Holding the left button and dragging produces the same deltas at the same
     sensitivity, routed exactly the way gameplay.look() routes them, so both the
     car rig and either foot rig respond identically whether or not the pointer
     is captured. */
  const feedLook = (dyaw, dpitch) => {
    if (!S.active) return;
    if (S.mode === 'car' || S.ownFoot) { S.dyaw += dyaw; S.dpitch += dpitch; return; }
    const inp = S.player && S.player.input;
    if (!inp) return;
    inp.dyaw += dyaw;
    inp.dpitch += dpitch;
  };

  let dragging = false;
  let lastX = 0;
  let lastY = 0;

  el.addEventListener('pointerdown', (e) => {
    if (document.pointerLockElement === el) return;   // captured: the other path owns it
    dragging = true;
    lastX = e.clientX;
    lastY = e.clientY;
    el.style.cursor = 'grabbing';
    try { el.setPointerCapture(e.pointerId); } catch { /* not fatal */ }
  });

  const endDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    el.style.cursor = '';
    try { if (e && e.pointerId != null) el.releasePointerCapture(e.pointerId); } catch { /* already gone */ }
  };
  el.addEventListener('pointerup', endDrag);
  el.addEventListener('pointercancel', endDrag);
  addEventListener('blur', () => endDrag(null));

  el.addEventListener('pointermove', (e) => {
    // If lock was granted after the pointerdown, the mousemove handler above is
    // already feeding the same deltas — dragging must not double them.
    if (!dragging || document.pointerLockElement === el) return;
    const dx = e.clientX - lastX;
    const dy = e.clientY - lastY;
    lastX = e.clientX;
    lastY = e.clientY;
    feedLook(-dx * 0.0026, -dy * 0.0021);
    wake();
  });
}

/** First real input: claim whatever the starting mode implies. */
function engage(ctx) {
  if (S.ownFoot && S.mode === 'foot') {
    // Seed the orbit from wherever the preset parked the camera relative to the
    // body, so the first look-input nudges the framing instead of replacing it.
    const g = S.player && S.player.position;
    if (g) S.foot.yaw = Math.atan2(ctx.camera.position.x - g.x, ctx.camera.position.z - g.z);
  }
  if (S.mode === 'car') {
    // The chase preset starts you already at the wheel, so first input is a
    // possession event like any other — it just happens to be of the car the
    // preset framed. Routing it through the same call keeps `vehicles.seated`
    // honest and means there is exactly one path into the driver's seat.
    if (S.vehicles && S.vehicles.takeWheel) S.vehicles.takeWheel(S.vehicles.hero);
    seatPlayer(ctx);
  }
  console.log(`${TAG} engaged in ${S.mode} mode`);
}

/* ------------------------------------------------------------ seat changes -- */

function heroPos() { return S.vehicles.hero.group.position; }

/**
 * Switch this module into car mode.
 *
 * NOT the same thing as `vehicles.takeWheel(v)`, which is possession — which
 * car. This is the mode switch: camera, body, swept-test state. Possession
 * happens first and this follows it, because every reset below reads the car
 * that is now `vehicles.hero`.
 */
function seatPlayer(ctx) {
  S.mode = 'car';
  // Start the chase cam from exactly where the camera is now and let it glide in;
  // snapping to the canonical offset on the frame you press E reads as a cut.
  S.cam.pos = ctx.camera.position.clone();
  S.cam.look = S.cam.seeded
    ? S.cam.look
    : new S.THREE.Vector3().fromArray(ctx.preset.camera.lookAt);
  if (S.cam.seeded) {
    ctx.camera.getWorldDirection(S.cam.look);
    S.cam.look.multiplyScalar(LOOK_AHEAD).add(ctx.camera.position);
  }
  S.cam.orbit = 0;
  S.cam.seeded = true;
  // The body is about to be teleported onto the car; neither swept test may
  // straddle that jump.
  S.prev.valid = false;
  S.heroPrev.valid = false;
  if (S.vehicles.releaseChaseRig) S.vehicles.releaseChaseRig();
  if (S.player) {
    S.player.suspended = true;
    S.player.actor.speed = 0;
    setPlayerVisible(false);
    S.boom.hidBody = false;      // the car owns visibility from here
  }
}

/**
 * The foot contact decals are scene-level meshes positioned in world space, not
 * children of the actor group — hiding the body alone would leave two dark
 * quads lying in the road where the driver used to be standing.
 */
function setPlayerVisible(v) {
  const actor = S.player && S.player.actor;
  if (!actor) return;
  actor.group.visible = v;
  if (actor.contacts) for (const c of actor.contacts) c.mesh.visible = v;
}

/**
 * E — get into the NEAREST car, or get out of the one you are in.
 *
 * This used to measure your distance to one blessed vehicle and refuse
 * otherwise, which is why there was exactly one drivable car in a city of 123.
 * The search is over every vehicle the world holds; `drivableNear` owns what
 * counts as a car (a burnt-out shell on flat tyres does not) and this owns what
 * happens when you take one.
 *
 * A car with somebody in it is still the nearest car if it is the nearest car —
 * you do not have to walk past a moving vehicle to reach a parked one. Boosting
 * it costs you: the eviction flag comes straight back from `takeWheel` and is
 * the only thing that raises heat.
 */
function toggleSeat(ctx) {
  if (!S.vehicles || !S.player) return;
  if (S.mode === 'car') { leaveVehicle(ctx); return; }

  const p = S.player.position;
  const near = S.vehicles.drivableNear
    ? S.vehicles.drivableNear(p.x, p.z, ENTER_RANGE)
    : [];
  if (!near.length) {
    // Say how far the closest one was, the way it always has — "nothing here"
    // with no number is indistinguishable from a broken key.
    const all = S.vehicles.drivableNear ? S.vehicles.drivableNear(p.x, p.z, 1e9) : [];
    const d = all.length ? all[0].d : Infinity;
    console.log(`${TAG} nothing to get into — nearest car is ${d.toFixed(1)} m away`);
    return;
  }

  const pick = near[0];
  const got = S.vehicles.takeWheel(pick.v);
  if (!got) { console.log(`${TAG} ${pick.v.key} at ${pick.d.toFixed(1)} m cannot be driven`); return; }
  seatPlayer(ctx);

  if (got.evicted) {
    // Boosting an OCCUPIED car is the crime. Taking a parked one is free — this
    // is the whole of the distinction phase 4's police will act on.
    heatRaise('boost-occupied', 1, `boosted a moving ${pick.v.key} at ${Math.abs(pick.speed).toFixed(1)} m/s`);
  }
  console.log(`${TAG} entered ${pick.v.key} at ${pick.d.toFixed(1)} m `
    + `(${got.evicted ? 'OCCUPIED — driver evicted, wanted level up' : 'parked — free'})`);
}

function leaveVehicle(ctx) {
  S.mode = 'foot';
  // Read the pose BEFORE releasing: releaseWheel zeroes the car's speed, and
  // the driver's door is measured off the car you are still notionally in.
  const yaw = S.vehicles.heroYaw();
  const h = heroPos();
  const size = S.vehicles.heroSize();
  /* Hand possession back. The car keeps its pose and its box in the collision
     world — syncDynamic below adds every entry of `vehicles.all` as a solid, so
     an abandoned car is an obstacle for free — and it does NOT get an AI driver
     back, which would drive it out from under the player who just parked it.
     `vehicles.hero` deliberately still points at it for this frame so the
     camera hand-off below is continuous. */
  if (S.vehicles.releaseWheel) S.vehicles.releaseWheel();
  // Driver's side. Forward is (sin yaw, 0, cos yaw), so left is (cos, 0, -sin).
  const off = size.wid * 0.5 + 0.75;
  const x = h.x + Math.cos(yaw) * off;
  const z = h.z - Math.sin(yaw) * off;

  const actor = S.player.actor;
  actor.speed = 0;
  actor.stance = 'stand';
  actor.group.position.set(x, S.groundAt(x, z), z);
  // 60-actors integrates the body as `pos -= (sin r, cos r)`, i.e. its forward is
  // -(sin r, cos r); facing the same way as the car means r = carYaw + PI.
  actor.group.rotation.y = yaw + Math.PI;
  setPlayerVisible(true);
  S.boom.hidBody = false;
  S.player.suspended = false;
  S.prev.x = x; S.prev.z = z; S.prev.valid = true;

  // Hand the camera back where the driver was already looking, so stepping out
  // is a continuation rather than a cut.
  const rig = S.player.rig;
  if (rig) {
    rig.yaw = yaw + Math.PI;
    rig.pitch = Math.max(-0.35, Math.min(0.35, S.cam.pitch));
    // 60-actors banks mouse deltas whenever the pointer is captured but only
    // spends them in the camera block it skips while suspended. Drop the backlog
    // or the whole drive's worth of look input lands on the first frame out.
    const inp = S.player.input;
    if (inp) { inp.dyaw = 0; inp.dpitch = 0; }
  } else {
    S.foot.yaw = yaw + Math.PI;
  }
  console.log(`${TAG} stepped out at ${x.toFixed(1)}, ${z.toFixed(1)}`);
}

/* ------------------------------------------------------------------ heat -- */

/**
 * The wanted level — A SIGNAL, NOT A BEHAVIOUR.
 *
 * There is no police in this phase and this module starts none. What it does is
 * make the one distinction the design turns on — "boosting an OCCUPIED car
 * raises the wanted level, taking a PARKED car is free" — a real, readable
 * number on the frame it happens, so phase 4 wires pursuit to an existing
 * signal instead of retrofitting the signal and the pursuit at once.
 *
 * It is deliberately the shape a police module wants to consume:
 *   level    0 .. HEAT_MAX, fractional. 0 is clean.
 *   raise()  additive, with a reason string, capped.
 *   decay()  time-based, and only after a grace window — heat that starts
 *            falling the instant it is raised can never be acted on, and a
 *            pursuit that has just begun must not be cancelled by its own
 *            first frame.
 *   reasons  the log, newest last. What raised it, when, and by how much.
 *
 * WHY IT LIVES HERE. It is a seam, like collision: the crime is committed by
 * an input this module owns (E), against a vehicle 50-vehicles owns, and it
 * will be acted on by a module that does not exist yet. Nobody else can see all
 * three. It follows the same dormancy rule as everything else in this file —
 * `decay` is only stepped from the gated update, so a screenshot run never
 * moves it.
 */
const HEAT_MAX = 5;
/** Seconds after the last offence before heat starts falling. */
const HEAT_GRACE = 8;
/** Stars per second once it does. ~27 s to shed one star. */
const HEAT_DECAY = 0.037;

function heatRaise(reason, amount = 1, note = '') {
  const h = S.heat;
  const was = h.level;
  h.level = Math.min(HEAT_MAX, h.level + Math.max(0, amount));
  h.sinceRaise = 0;
  h.reasons.push({ reason, amount, note, at: +h.clock.toFixed(2), level: +h.level.toFixed(2) });
  // The log is a diagnostic, not a ledger — a long run must not grow it forever.
  if (h.reasons.length > 64) h.reasons.shift();
  if (Math.floor(h.level) > Math.floor(was)) {
    console.log(`${TAG} WANTED ${Math.floor(h.level)} — ${reason}${note ? `: ${note}` : ''}`);
  }
  return h.level;
}

function heatDecay(dt) {
  const h = S.heat;
  const d = Number.isFinite(dt) ? Math.max(0, dt) : 0;
  h.clock += d;
  if (h.level <= 0) return 0;
  h.sinceRaise += d;
  if (h.sinceRaise < HEAT_GRACE) return h.level;
  h.level = Math.max(0, h.level - HEAT_DECAY * d);
  return h.level;
}

/* -------------------------------------------------------------- collision -- */

/**
 * Assemble the static world. Called once, on the first frame after real input,
 * so a screenshot run never pays for it.
 *
 * TWO PUBLISHERS, AND WHY IT HAS TO BE TWO
 *   `buildings.boxes` — world-space AABB footprints with the facade plane on
 *   the near face, one per mesh the buildings piece emits. They are used
 *   verbatim rather than re-derived from geometry because the walls are a
 *   handful of tall quads with NO vertices in the 0.3-1.3 m band a body
 *   occupies (measured: 264 verts over a 40 m stretch of facade, 190 of them
 *   window trim), so any scheme that rasters rendered geometry would sample the
 *   sills and leave the wall open.
 *
 *   `street-props.solids` — one cylinder or box per pole, tree, meter, hydrant,
 *   bin, news rack, dumpster and shelter, published by the piece that placed
 *   them. Before this existed the entire street furniture layer was scenery you
 *   sprinted through.
 *
 * This module deliberately knows nothing about what either shape IS. A piece
 * that draws something solid publishes its footprint; a piece that does not,
 * does not get collision — and `tools/playtest.mjs` now checks that claim
 * against the rendered meshes rather than against this list, which is the only
 * arrangement in which a missing publisher can fail a test.
 */
function buildWorld() {
  if (S.world || S.worldTried) return S.world;
  S.worldTried = true;
  const t0 = performance.now();
  const w = new CollisionWorld();

  const b = S.buildings;
  if (b && Array.isArray(b.boxes)) {
    for (const box of b.boxes) {
      // min[1]/max[1] are the vertical band the mesh occupies. Honouring them
      // is not a nicety: 210 of these footprints are houses standing on a
      // hillside beside the road, and an infinite column under each one puts
      // an invisible wall across the carriageway.
      const y0 = Number.isFinite(box.min[1]) ? box.min[1] : -Infinity;
      const y1 = Number.isFinite(box.max[1]) ? box.max[1] : Infinity;
      // A footprint that came with an orientation is used as one: min/max is
      // only its bounding box, and for a tower off the grid that box is several
      // metres of solid nothing at each corner.
      if (typeof box.yaw === 'number') w.addStaticOBB(box.cx, box.cz, box.hx, box.hz, box.yaw, y0, y1);
      else w.addStaticBox(box.min[0], box.min[2], box.max[0], box.max[2], y0, y1);
    }
  }

  const sp = S.props;
  if (sp && Array.isArray(sp.solids)) {
    for (const s of sp.solids) {
      const y0 = Number.isFinite(s.y0) ? s.y0 : -Infinity;
      const y1 = Number.isFinite(s.y1) ? s.y1 : Infinity;
      if (s.r > 0) w.addStaticCircle(s.x, s.z, s.r, y0, y1);
      else w.addStaticBox(s.x - s.hx, s.z - s.hz, s.x + s.hx, s.z + s.hz, y0, y1);
    }
  }

  w.buildMs = performance.now() - t0;
  S.world = w;

  seedActors();

  console.log(`${TAG} collision world: ${w.staticCount} static footprints `
    + `(${w.staticCircles} cylinders, ${w.staticOBBs} off the grid) in `
    + `${w.cellCount} grid cells, built in ${w.buildMs.toFixed(2)} ms`
    + (S.unstuck ? `, ${S.unstuck} pedestrians unstuck from walls` : ''));
  return w;
}

/**
 * Pedestrian lanes were laid out with no knowledge of where the buildings went,
 * and a third of them start up to 2 m INSIDE a facade (measured: 10 of 30 in
 * onfoot-day). Walking them out with the ordinary solver would be wrong — a
 * body 2 m deep in a 23 m box has no meaningful "nearest face" and could be
 * ejected through the back of the block. They only ever walk a fixed lane
 * parallel to the street, so the honest fix is to step them back toward the
 * roadway until they are clear, once, and treat that lane as home from then on.
 */
function seedActors() {
  const w = S.world;
  S.pedState.length = 0;
  if (!S.peds) return;
  for (const ped of S.peds) {
    if (ped.mode !== 'cross' && w.overlaps(ped.x, ped.z, PED_R, { dynamic: false })) {
      // Search BOTH ways for the nearest clear lane, not just toward the road.
      // "Toward the road" was right when the only statics were the facades; the
      // street furniture is at the kerb now, and a walker unstuck out of a wall
      // and straight into a utility pole gets a home lane it can never stand
      // in, which is a permanent oscillation rather than a one-off nudge.
      //
      // Searched on the lane's CROSS axis, and bounded by distance from the
      // lane rather than by |x| < 30. That literal was the hero street's own
      // half-width: with the crowd spread over the district it rejected every
      // candidate for a walker on the x = ±88 streets, so a body stuck there
      // could never be freed at all.
      const ew = ewLane(ped);
      const home = ped.lane ? ped.lane.c : (ew ? ped.z : ped.x);
      let moved = false;
      for (let k = 1; k <= 60 && !moved; k++) {
        for (const dir of [-1, 1]) {
          const v = (ew ? ped.z : ped.x) + dir * 0.15 * k;
          if (Math.abs(v - home) > 9) continue;
          if (w.overlaps(ew ? ped.x : v, ew ? v : ped.z, PED_R, { dynamic: false })) continue;
          if (ew) { ped.z = v; ped.group.position.z = v; } else { ped.x = v; ped.group.position.x = v; }
          S.unstuck++;
          moved = true;
          break;
        }
      }
    }
    S.pedState.push({
      hx: ped.x, hz: ped.z, px: ped.x, pz: ped.z, hs: ped.speed,
      stall: 0,
      // Net-displacement window — see the end of resolvePeds.
      mx: ped.x, mz: ped.z, mt: 0, blocked: 0, force: 0,
      stallSide: 0,           // chosen on the frame a stall starts, see resolvePeds
      // Which way to step around a blockage. Chosen per stall now, in
      // resolvePeds, because both sides of a lane can be solid: a facade on
      // one, a pole or a bin on the other. This is only the seed.
      side: ped.mode === 'cross' ? (S.pedState.length % 2 ? 1 : -1) : (ped.x >= 0 ? 1 : -1),
    });
  }
}

/** Refill the dynamic broad phase: every vehicle as a box, every actor a circle. */
function syncDynamic() {
  const w = S.world;
  w.beginDynamic();

  const all = S.vehicles && S.vehicles.all;
  if (all) {
    for (const v of all) {
      const sp = v.spec;
      if (!sp) continue;
      // spec.len / spec.wid are FULL dimensions — heroSize()'s docstring calls
      // them half-extents and is wrong; leaveVehicle() already halves them.
      w.addDynamicBox(v.x, v.z, sp.wid * 0.5, sp.len * 0.5, v.yaw, v, MASK_VEHICLE);
    }
  }
  if (S.peds) for (const ped of S.peds) w.addDynamicCircle(ped.x, ped.z, PED_R, ped);
  if (S.player && S.mode === 'foot') {
    const g = S.player.position;
    w.addDynamicCircle(g.x, g.z, PLAYER_R, S.player);
  }
}

/**
 * The three-pass body solve, shared by the player, the crowd and the hero car.
 *
 * Pass 1 sweeps against the ARCHITECTURE only, with a full correction budget:
 * a wall is not negotiable and a body must never end a frame inside one.
 *
 * Pass 2 resolves against MOVING BODIES, and this is where the interesting
 * decision is. The traffic in this city is on rails — 50-vehicles rewrites every
 * AI car's position from its lane every frame and cannot see anybody — so a
 * symmetric solve lets a passing van bulldoze the player 15 m down the block
 * (measured, in chase-day, before this clause existed). So the correction from
 * a moving body is clamped to the amount needed to CANCEL THE BODY'S OWN MOTION
 * into it, plus a slow 2 cm/frame relief for resting overlap. Walk into a parked
 * car and you stop dead against it; stand still while an AI car drives through
 * the space you occupy and it passes through you. Solid to anyone who moves into
 * them, ghosts to anyone standing still: the wrong physics and by far the right
 * game, given traffic that will never yield.
 *
 * Pass 3 re-seats against the architecture, so a body squeezed between a car
 * and a facade ends up outside the facade rather than inside it.
 *
 * Writes the resolved point to S.out and returns the total correction length.
 */
const RELIEF = 0.02;

/**
 * The vertical band a standing body occupies, as an offset from the ground it
 * stands on. The 0.6 m below is slack for the ground sample being taken at the
 * body's own position while the wall's base was sampled at the building's.
 */
const BODY_LO = -0.6;
const BODY_HI = 1.85;

function resolveBody(fromX, fromZ, toX, toZ, r, self, dynMask) {
  const w = S.world;
  const o = S.out;
  const gy = S.groundAt(fromX, fromZ);
  const yLo = gy + BODY_LO, yHi = gy + BODY_HI;
  w.moveCircle(fromX, fromZ, toX, toZ, r, o,
    { self, dynamic: false, maxPush: PLAYER_MAX_PUSH, yLo, yHi });
  let px = o.x, pz = o.z;
  const sPush = o.push, sNx = o.nx, sNz = o.nz;
  let dPush = 0, dNx = 0, dNz = 0;

  const bx = px, bz = pz;
  w.moveCircle(px, pz, px, pz, r, o,
    { self, statics: false, mask: dynMask, maxPush: PLAYER_MAX_PUSH, passes: 2 });
  let cx = o.x - bx, cz = o.z - bz;
  let cm = Math.hypot(cx, cz);
  if (cm > 1e-5) {
    const nx = cx / cm, nz = cz / cm;
    const into = -((toX - fromX) * nx + (toZ - fromZ) * nz);   // >0 = moved into it
    const allowed = Math.max(RELIEF, into * 1.05);
    const k = Math.min(1, allowed / cm);
    px = bx + cx * k; pz = bz + cz * k;
    dPush = cm * k; dNx = nx; dNz = nz;
    w.moveCircle(px, pz, px, pz, r, o,
      { self, dynamic: false, maxPush: PLAYER_MAX_PUSH, passes: 2, yLo, yHi });
    px = o.x; pz = o.z;
  }

  o.x = px; o.z = pz;
  o.push = sPush + dPush;
  o.nx = sPush >= dPush ? sNx : dNx;
  o.nz = sPush >= dPush ? sNz : dNz;
  return o.push;
}

/**
 * Correct the body after whoever moved it this frame. `nudgeCam` compensates
 * 60-actors' camera, which was already placed from the uncorrected position:
 * its rig is a rigid offset from the body, so translating it by the same delta
 * removes the one-frame lag exactly.
 */
function resolvePlayer(ctx, dt, nudgeCam) {
  const actor = S.player.actor;
  const g = actor.group;
  const p = S.prev;

  let fromX = p.valid ? p.x : g.position.x;
  let fromZ = p.valid ? p.z : g.position.z;
  if (Math.hypot(g.position.x - fromX, g.position.z - fromZ) > TELEPORT) {
    fromX = g.position.x; fromZ = g.position.z;
  }

  // MASK_ALL, not MASK_VEHICLE: a pedestrian is as solid as a parked car to a
  // player who walks INTO them. The asymmetry that matters is already in
  // resolveBody's clamp — a correction from a moving body is limited to
  // cancelling this body's own motion into it, so you stop against a pedestrian
  // you run at and a pedestrian who walks into you cannot shove you around.
  // Consulting only vehicles here is what let the player snowplough the crowd.
  resolveBody(fromX, fromZ, g.position.x, g.position.z, PLAYER_R, S.player, MASK_ALL);

  if (S.out.push > 1e-5) {
    const cdx = S.out.x - g.position.x;
    const cdz = S.out.z - g.position.z;
    g.position.x = S.out.x;
    g.position.z = S.out.z;
    g.position.y = S.groundAt(S.out.x, S.out.z);
    if (nudgeCam) { ctx.camera.position.x += cdx; ctx.camera.position.z += cdz; }
    // The walk cycle is driven off actor.speed, so a body pinned against a wall
    // would run on the spot at full sprint pace. Clamp it to what actually moved.
    const actual = Math.hypot(S.out.x - fromX, S.out.z - fromZ) / Math.max(dt, 1e-4);
    if (actual < actor.speed) actor.speed = actual;
  }

  p.x = g.position.x; p.z = g.position.z; p.valid = true;
}

/**
 * Does this pedestrian walk an EAST-WEST street? 60-actors publishes each
 * walker's lane as `{ axis, c, dir, from, to }`; `axis` is the axis the body
 * travels ALONG, so an 'x' lane means the lane spring and the sidestep are both
 * in z. Anything without a lane (or from an older publisher) reads as the
 * north-south case, which is what this file assumed unconditionally before.
 */
const ewLane = (ped) => !!(ped.lane && ped.lane.axis === 'x');

/** Same treatment for the crowd, plus a weak spring back to the lane. */
function resolvePeds(dt) {
  const w = S.world;
  const peds = S.peds;
  if (!peds) return;
  // 60-actors can publish its crowd after the world was assembled.
  if (S.pedState.length !== peds.length) seedActors();
  const k = Math.min(1, dt * 1.2);
  for (let i = 0; i < peds.length; i++) {
    const ped = peds[i];
    const st = S.pedState[i];
    if (!st) continue;

    // Fold the lane spring into the DESIRED position rather than applying it
    // afterwards, so the solver arbitrates between the two. Without it a
    // lifetime of sideways deflections walks the crowd into the roadway.
    //
    // The `dodge` branch is the fix for a deadlock the crowd finds on its own:
    // pedestrians share a lane and differ in pace, so a faster one catches a
    // slower one, and two circles queued along a lane push each other along
    // that lane EXACTLY — the contact normal has no lateral component at all,
    // so neither can ever step around and the rear one is parked for good.
    // (Measured: 1 of 30 in onfoot-day.) After a fifth of a second held up,
    // step aside instead, always toward the roadway because the other way is a
    // facade, and hold the lane spring off while doing it or it just pulls you
    // back into the queue. Bounded, so nobody dodges into the traffic lanes.
    // `force` is the escape hatch below asserting itself over the ordinary
    // stall counter, which drains at 2/s the moment the body twitches and so
    // can only ever buy a third of a second of sidestep at a time — measured,
    // that walks a pinned pedestrian sideways at 0.06 m/s, which is stuck.
    if (st.force > 0) st.force = Math.max(0, st.force - dt);
    const dodging = st.stall > 0.15 || st.force > 0;
    let wantX = ped.x, wantZ = ped.z;
    if (ped.mode === 'cross') {
      if (dodging) wantZ += st.side * 0.6 * dt;
      else wantZ += (st.hz - wantZ) * k;
    } else if (ewLane(ped)) {
      /* An EAST-WEST street's walker travels in x, so its lane spring and its
       * sidestep are both in z. Before the crowd was spread over the whole
       * district every walker travelled in z and this was safe to assume; a
       * walker seeded on the z = -318 sidewalk with the old code was sprung
       * back toward its seeded x at 1.2/s against a 1.3 m/s walk and came to
       * rest about a metre from where it started, permanently. */
      if (dodging) {
        if (st.stallSide === 0) {
          const probe = (d) => !w.overlaps(ped.x + (ped.dir || 1) * 0.5, ped.z + d * 0.7, PED_R, { dynamic: false });
          const wall = ped.z >= ped.lane.c ? 1 : -1;
          st.stallSide = probe(wall) ? wall : (probe(-wall) ? -wall : wall);
        }
        const step = st.stallSide * 0.6 * dt;
        if (Math.abs(wantZ + step - st.hz) < 1.2) wantZ += step;
      } else {
        st.stallSide = 0;
        wantZ += (st.hz - wantZ) * k;
      }
    } else if (dodging) {
      // Pick the side to step out to at the moment of the stall, by asking the
      // world which one is actually open 0.7 m away. The old rule — always
      // toward the roadway — was correct when the only solids were the
      // facades; now the kerb carries poles, meters, trees and bins, and a
      // walker that always steps kerbward just leans on a pole forever.
      if (st.stallSide === 0) {
        const probe = (d) => !w.overlaps(ped.x + d * 0.7, ped.z + (ped.dir || 1) * 0.5, PED_R, { dynamic: false });
        const wall = ped.x >= 0 ? 1 : -1;             // toward the building line
        st.stallSide = probe(wall) ? wall : (probe(-wall) ? -wall : wall);
      }
      const step = st.stallSide * 0.6 * dt;
      if (Math.abs(wantX + step - st.hx) < 1.2) wantX += step;
    } else {
      st.stallSide = 0;
      wantX += (st.hx - wantX) * k;
    }

    let fromX = st.px, fromZ = st.pz;
    if (Math.hypot(wantX - fromX, wantZ - fromZ) > TELEPORT) { fromX = wantX; fromZ = wantZ; }

    // Same three passes as the player, and the crowd needs the traffic clamp
    // just as badly: a pedestrian waiting at a kerb must not be launched down
    // the street by a bus that was never going to stop.
    resolveBody(fromX, fromZ, wantX, wantZ, PED_R, ped, MASK_ALL);

    ped.x = S.out.x;
    ped.z = S.out.z;
    ped.group.position.set(S.out.x, S.groundAt(S.out.x, S.out.z), S.out.z);
    st.px = S.out.x; st.pz = S.out.z;

    // The walk cycle runs off ped.speed, so a pedestrian held up by the crowd
    // would moonwalk on the spot. Damp it to what actually moved — but never
    // below a third of nominal, because 60-actors advances the body by this
    // same number next frame: a pedestrian damped to zero could never try
    // again, and would stay frozen long after whatever blocked them left.
    const actual = Math.hypot(S.out.x - fromX, S.out.z - fromZ) / Math.max(dt, 1e-4);
    ped.speed = Math.min(st.hs, Math.max(st.hs * 0.3, actual));

    // Held up, or moving again? Charges slowly and drains twice as fast, so a
    // momentary brush never triggers a sidestep and a real queue always does.
    const held = st.hs > 0.05 && actual < st.hs * 0.35;
    st.stall = held ? Math.min(st.stall + dt, 1.5) : Math.max(0, st.stall - dt * 2);

    // LAST RESORT: turn around.
    //
    // The sidestep above assumes the way past a blockage is to the SIDE, and
    // for a queue on a pavement it is. It is not when the thing in the way is
    // the end of the walkable world. Measured: a crosswalk walker whose lane
    // runs in x from the roadway to the building line arrives at x=8.4 — the
    // facade at 8.9 less a body radius — and never leaves. It can never reach
    // the x it wraps at, and stepping sideways moves it ALONG the wall.
    //
    // The `stall` counter above cannot see this, and that is the interesting
    // part: it charges on instantaneous SPEED, and a walker sidestepping into a
    // wall and being pushed back out is moving at 0.6 m/s the whole time. It
    // reads as busy. So the escape hatch is measured on NET DISPLACEMENT over a
    // one-second window instead — the only quantity that tells a queue shuffling
    // forward apart from a body vibrating in place. Two consecutive windows
    // under a third of a second's worth of travel, and the pedestrian gives up
    // and walks back the way they came, which terminates and is what a person
    // does. (1 of 120 walkers over four presets before this; 0 after.)
    st.mt += dt;
    if (st.mt >= 1.0) {
      const net = Math.hypot(ped.x - st.mx, ped.z - st.mz);
      if (st.hs > 0.05 && net < st.hs * 0.35) {
        st.blocked++;
        // Escalate. Two seconds pinned buys a forced sidestep to the other
        // side, because the common cause is a prop the walker is trying to pass
        // on the wrong side and the ordinary dodge never armed (see above).
        // Four buys turning round, which is the only move that always exists.
        if (st.blocked === 2 || st.blocked === 3) {
          st.side = -st.side || 1;
          st.stallSide = -st.stallSide || 1;
          st.force = 2.5;                    // two and a half seconds of real sidestep
        } else if (st.blocked >= 4) {
          st.blocked = 0;
          ped.dir = -(ped.dir || 1);
          ped.group.rotation.y = (ped.mode === 'cross' || ewLane(ped))
            ? (ped.dir > 0 ? -Math.PI / 2 : Math.PI / 2)
            : (ped.dir > 0 ? Math.PI : 0);
          st.stall = 0;
          st.stallSide = 0;
          S.turnarounds++;
        }
      } else st.blocked = 0;
      st.mx = ped.x; st.mz = ped.z; st.mt = 0;
    }
  }
}

/**
 * Keep the hero car out of the architecture. The car is solved as a real
 * oriented box by separating axis — not as a row of circles down its spine,
 * which leaves each corner 0.40 m outside the swept shape and buries that much
 * of the bodywork in a wall on a corner-first hit. It slides along a facade
 * instead of stopping dead, same as the player.
 *
 * Only ever run while the player is actually driving: a parked hero belongs to
 * 50-vehicles and shoving it around from here would fight that module — and the
 * AI traffic that drives straight through it would do the shoving.
 */
function resolveHero() {
  const w = S.world;
  const o = S.out;
  const hero = S.vehicles.hero;
  const size = S.vehicles.heroSize();          // FULL length / width, see syncDynamic
  const halfL = size.len * 0.5;
  const halfW = size.wid * 0.5;
  const yaw = hero.yaw;
  const s = Math.sin(yaw), c = Math.cos(yaw);

  const pv = S.heroPrev;
  const valid = pv.valid && Math.hypot(hero.x - pv.x, hero.z - pv.z) < 12;
  const ox = valid ? pv.x : hero.x;
  const oz = valid ? pv.z : hero.z;
  const oyaw = valid ? pv.yaw : yaw;

  // Exactly the three passes resolveBody runs for a circle, including the clamp
  // that stops on-rails AI traffic from pushing the hero around: without it the
  // car placed in the middle of chase-day's road was carried 16 m by the traffic
  // stream before it ever reached the wall it was aimed at.
  const gy = S.groundAt(ox, oz);
  const yLo = gy + BODY_LO, yHi = gy + 1.6;
  w.moveBox(ox, oz, oyaw, hero.x, hero.z, yaw, halfW, halfL, o,
    { self: hero, dynamic: false, maxPush: PLAYER_MAX_PUSH, yLo, yHi });
  let bx = o.x - hero.x, bz = o.z - hero.z;
  const sPush = o.push, sNx = o.nx, sNz = o.nz;
  let dPush = 0, dNx = 0, dNz = 0;

  const gx = o.x, gz = o.z;
  w.moveBox(gx, gz, yaw, gx, gz, yaw, halfW, halfL, o,
    { self: hero, statics: false, mask: MASK_VEHICLE, maxPush: PLAYER_MAX_PUSH, passes: 2 });
  const cx = o.x - gx, cz = o.z - gz;
  const cm = Math.hypot(cx, cz);
  if (cm > 1e-5) {
    dNx = cx / cm; dNz = cz / cm;
    const into = -((hero.x - ox) * dNx + (hero.z - oz) * dNz);
    const k = Math.min(1, Math.max(RELIEF, into * 1.05) / cm);
    dPush = cm * k;
    w.moveBox(gx + cx * k, gz + cz * k, yaw, gx + cx * k, gz + cz * k, yaw, halfW, halfL, o,
      { self: hero, dynamic: false, maxPush: PLAYER_MAX_PUSH, passes: 2, yLo, yHi });
    bx = o.x - hero.x; bz = o.z - hero.z;
  }
  const best = Math.hypot(bx, bz);

  if (best > 1e-4) {
    // place() re-conforms the body to the ground AND flushes the shared wheel
    // InstancedMesh, so it is only called on an actual contact.
    S.vehicles.place(hero.x + bx, hero.z + bz, yaw);
    // Kill only the normal share of the velocity. Head-on stops the car; a
    // glancing hit barely slows it and the car keeps sliding down the wall.
    // Walls take almost all of it; another car takes a third, because brushing
    // past a car you were never going to avoid must not park you.
    const bite = (nx, nz, k) => {
      const fdot = s * nx + c * nz;                   // forward . surface normal
      const into = hero.speed >= 0 ? -fdot : fdot;    // >0 = driving into it
      if (into > 0) hero.speed *= Math.max(0.04, 1 - into * k);
    };
    if (sPush > 1e-5) bite(sNx, sNz, 0.92);
    if (dPush > 1e-5) bite(dNx, dNz, 0.34);
  }

  pv.x = hero.x; pv.z = hero.z; pv.yaw = yaw; pv.valid = true;
}

/* ------------------------------------------------------------ camera boom -- */

/**
 * Keep the camera out of the architecture.
 *
 * THE BUG THIS FIXES
 *   Nothing in this project ever asked whether the camera could BE where it was
 *   put. Both third-person rigs — 60-actors' on foot and tickCar's chase — place
 *   the camera at a rigid offset from the body and write it straight to
 *   ctx.camera. Stand with your back a metre from a shopfront and the camera,
 *   4.6 m behind you, is inside the shop: the frame fills with the inside of the
 *   wall and a slab of floor, and the character you are controlling is behind
 *   geometry. Measured directly (camera point tested against `buildings.boxes`)
 *   and photographed before this existed.
 *
 * WHY IT LIVES HERE AND NOT IN EITHER RIG
 *   It needs the collision world, which is this file's, and it has to be correct
 *   for BOTH rigs, which belong to two different builders. Module update order
 *   is filename order, so this runs after both and its write is final — the same
 *   arrangement the body correction already uses. Neither builder's file changes.
 *
 * WHAT IT DOES NOT DO
 *   It does not consult dynamic bodies. A camera that lunged at the back of the
 *   player's head every time a pedestrian walked behind them would be a worse
 *   game than one that occasionally sees through a bus.
 */
function resolveCameraBoom(ctx, dt, fx, fy, fz) {
  const cam = ctx.camera;
  const w = S.world;
  if (!w) return;

  let dx = cam.position.x - fx, dy = cam.position.y - fy, dz = cam.position.z - fz;
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-3) return;
  dx /= len; dy /= len; dz /= len;

  // The aim point, captured BEFORE the camera moves. Shortening the boom without
  // re-aiming would slide the subject off centre by the amount pulled in; this
  // keeps the rig pointed at exactly what its owner pointed it at.
  cam.getWorldDirection(S.camFwd);
  const along = (fx - cam.position.x) * S.camFwd.x + (fy - cam.position.y) * S.camFwd.y
    + (fz - cam.position.z) * S.camFwd.z;
  S.camAim.set(
    cam.position.x + S.camFwd.x * along,
    cam.position.y + S.camFwd.y * along,
    cam.position.z + S.camFwd.z * along,
  );

  const clear = w.castRay3(fx, fy, fz, dx, dy, dz, len, CAM_R, CAM_HALF_H, {});
  const floor = Math.min(1, CAM_MIN / len);
  const want = Math.max(floor, clear);

  const rate = want < S.boom.k ? BOOM_IN : BOOM_OUT;
  S.boom.k += (want - S.boom.k) * (1 - Math.exp(-rate * Math.max(dt, 1e-4)));
  const k = Math.min(1, Math.max(floor, S.boom.k));

  S.boom.frames++;
  if (want < 0.999) S.boom.pulled++;
  if (want < S.boom.worst) S.boom.worst = want;

  let cx = cam.position.x, cy = cam.position.y, cz = cam.position.z;
  if (k < 0.999) {
    cx = fx + dx * len * k; cy = fy + dy * len * k; cz = fz + dz * len * k;
  }
  // Terrain is not in the collision world (it is a heightfield, not a
  // footprint), so the one case the boom cast cannot see is a camera swung into
  // a hillside. One clamp covers it.
  const gy = S.groundAt(cx, cz) + CAM_GROUND;
  if (cy < gy) cy = gy;

  // On the short end the body is the thing in the way. Never in car mode: the
  // body is already hidden there and the focus is the roof of the car.
  if (S.mode === 'foot') {
    const hide = len * k < BODY_HIDE;
    if (hide !== S.boom.hidBody) { S.boom.hidBody = hide; setPlayerVisible(!hide); }
  }

  if (cx !== cam.position.x || cy !== cam.position.y || cz !== cam.position.z) {
    cam.position.set(cx, cy, cz);
    cam.lookAt(S.camAim);
  }
}

/** Where the live rig is orbiting, so the boom knows which end is the near end. */
function cameraFocus(out) {
  if (S.mode === 'car' && S.vehicles) {
    const h = heroPos();
    out.set(h.x, h.y + LOOK_HEIGHT, h.z);
    return true;
  }
  const g = S.player && S.player.actor && S.player.actor.group;
  if (!g) return false;
  const rig = S.player.rig;
  const fh = rig && Number.isFinite(rig.focusHeight) ? rig.focusHeight : 1.42;
  out.set(g.position.x, g.position.y + fh, g.position.z);
  return true;
}

/**
 * Run the exact per-frame collision workload `iters` times and return the mean
 * cost in microseconds. This exists because the browser's clock is quantised far
 * too coarsely (to 100 µs here) to time a single frame's worth of it — the live
 * `stats.meanUs` is quantisation noise, this is the real number. resolveBody
 * only writes to S.out, so nothing in the world moves while it runs.
 */
function benchFrame(iters) {
  const w = buildWorld();
  if (!w || !S.player || !S.vehicles) return null;
  const g = S.player.position;
  const hero = S.vehicles.hero;
  const hw = hero.spec.wid * 0.5;
  const t0 = performance.now();
  for (let i = 0; i < iters; i++) {
    syncDynamic();
    resolveBody(g.x, g.z, g.x + 0.03, g.z + 0.03, PLAYER_R, S.player, MASK_ALL);
    const hl = hero.spec.len * 0.5;
    w.moveBox(hero.x, hero.z, hero.yaw, hero.x + 0.12, hero.z + 0.12, hero.yaw, hw, hl, S.out,
      { self: hero, dynamic: false, maxPush: PLAYER_MAX_PUSH });
    w.moveBox(hero.x, hero.z, hero.yaw, hero.x, hero.z, hero.yaw, hw, hl, S.out,
      { self: hero, statics: false, mask: MASK_VEHICLE, maxPush: PLAYER_MAX_PUSH, passes: 2 });
    if (S.peds) {
      for (const ped of S.peds) {
        resolveBody(ped.x, ped.z, ped.x + 0.02, ped.z + 0.02, PED_R, ped, MASK_ALL);
      }
    }
  }
  return (performance.now() - t0) * 1000 / iters;
}

/* --------------------------------------------------------------- foot mode -- */

/**
 * Only used when 60-actors built no rig for this preset (kind 'chase'). It sets
 * `actor.speed`, which is what that module's own driveActor() reads to run the
 * walk cycle and seat the foot decals, so the animation still belongs to it.
 */
function tickFoot(ctx, dt) {
  const actor = S.player.actor;
  const g = actor.group;
  const k = S.keys;
  const ix = (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0) - (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0);
  const iz = (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0) - (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0);
  const mag = Math.hypot(ix, iz);
  const run = k.has('ShiftLeft') || k.has('ShiftRight');

  S.foot.yaw += S.dyaw;
  S.foot.pitch = Math.max(-0.75, Math.min(0.55, S.foot.pitch + S.dpitch));

  const target = mag > 0 ? (run ? RUN : WALK) : 0;
  actor.speed += (target - actor.speed) * Math.min(1, dt * 7);
  if (mag > 0) {
    const want = S.foot.yaw + Math.atan2(ix, iz) + Math.PI;
    let d = want - g.rotation.y;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    g.rotation.y += d * Math.min(1, dt * 9);
    g.position.x -= Math.sin(g.rotation.y) * actor.speed * dt;
    g.position.z -= Math.cos(g.rotation.y) * actor.speed * dt;
    g.position.y = S.groundAt(g.position.x, g.position.z);
  }
  // Resolve BEFORE the camera block below, so this path has no lag at all.
  if (S.world) resolvePlayer(ctx, dt, false);

  const cp = Math.cos(S.foot.pitch);
  const fx = g.position.x, fy = g.position.y + 1.42, fz = g.position.z;
  ctx.camera.position.set(
    fx + Math.sin(S.foot.yaw) * cp * S.foot.dist,
    fy + Math.sin(S.foot.pitch) * S.foot.dist,
    fz + Math.cos(S.foot.yaw) * cp * S.foot.dist,
  );
  ctx.camera.lookAt(fx - Math.sin(S.foot.yaw) * 0.35, fy - 0.10, fz - Math.cos(S.foot.yaw) * 0.35);
}

/* ---------------------------------------------------------------- car mode -- */

function tickCar(ctx, dt) {
  const k = S.keys;
  S.vehicles.drive({
    throttle: (k.has('KeyW') || k.has('ArrowUp') ? 1 : 0) - (k.has('KeyS') || k.has('ArrowDown') ? 1 : 0),
    steer: (k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0) - (k.has('KeyD') || k.has('ArrowRight') ? 1 : 0),
    brake: k.has('Space') ? 1 : 0,
    boost: k.has('ShiftLeft') || k.has('ShiftRight'),
  }, dt);
  // Between drive() and the camera, so the chase rig frames where the car
  // actually ended up rather than where it tried to go.
  if (S.world) resolveHero();

  const speed = Math.abs(S.vehicles.heroSpeed());
  const yaw = S.vehicles.heroYaw();
  const h = heroPos();

  // Mouse can swing the camera round the car; above walking pace it recentres
  // itself, which is what makes a chase cam readable while actually driving.
  S.cam.orbit += S.dyaw;
  S.cam.pitch = Math.max(-0.25, Math.min(0.55, S.cam.pitch + S.dpitch));
  if (speed > 3) S.cam.orbit *= Math.exp(-2.2 * dt);

  const cy = yaw + S.cam.orbit;
  const cp = Math.cos(S.cam.pitch);
  const fwd = { x: Math.sin(cy), z: Math.cos(cy) };
  const want = S.tmpA.set(
    h.x - fwd.x * CAM_DIST * cp,
    h.y + CAM_HEIGHT + Math.sin(S.cam.pitch) * CAM_DIST,
    h.z - fwd.z * CAM_DIST * cp,
  );
  const wantLook = S.tmpB.set(
    h.x + fwd.x * LOOK_AHEAD,
    h.y + LOOK_HEIGHT,
    h.z + fwd.z * LOOK_AHEAD,
  );

  S.cam.pos.lerp(want, 1 - Math.exp(-6.5 * dt));
  S.cam.look.lerp(wantLook, 1 - Math.exp(-9 * dt));
  ctx.camera.position.copy(S.cam.pos);
  ctx.camera.lookAt(S.cam.look);

  // Keep the (hidden) body with the car so stepping out never teleports.
  const actor = S.player && S.player.actor;
  if (actor) {
    actor.speed = 0;
    actor.group.position.set(h.x, h.y, h.z);
    actor.group.rotation.y = yaw + Math.PI;
  }
}

/* -------------------------------------------------------------------- hud -- */

/**
 * The control hint — and the reason it is `opacity:0` rather than `display:none`.
 *
 * MEASURED: flipping this element from display:none to display:block on the
 * first key press cost 45-56 ms in a single frame — five to seven dropped
 * frames at 120 Hz, on the very first input of the session, which is the worst
 * possible moment for the game to stop. It is not the collision world (0.7 ms,
 * and pre-building it changes nothing) and it is not shader compilation
 * (renderer.info.programs never grows); it is the compositor, which has to lay
 * out a new box and promote a fresh layer over a full-screen WebGL canvas while
 * that canvas is mid-frame. A/B: reveal this element BEFORE the timed press and
 * the worst frame in the same window drops from 56 ms to 10.5 ms.
 *
 * So the element is laid out and layerised at install time, at zero opacity,
 * and the first input only animates opacity — a compositor-only property that
 * never touches layout. `will-change` and the identity 3D transform are what
 * pin it to its own layer up front instead of at reveal time.
 *
 * The screenshot contract is unchanged and slightly stronger: a fully
 * transparent element contributes no pixels, and unlike display:none it cannot
 * cause a relayout mid-shot either. Verified against tools/grain.mjs --diff.
 */
function makeHud(ctx) {
  const el = document.createElement('div');
  el.id = 'gameplay-hint';
  el.style.cssText = [
    'position:fixed', 'left:16px', 'bottom:14px', 'z-index:10',
    'opacity:0', 'will-change:opacity', 'transform:translateZ(0)',
    'transition:opacity 220ms ease-out',
    'pointer-events:none', 'color:#e8eef6', 'text-shadow:0 1px 3px rgba(0,0,0,.85)',
    'font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace', 'letter-spacing:.02em',
  ].join(';');
  // "click to look" was a lie wherever pointer lock is refused — and it is refused
  // by permissions policy in embedded contexts. Drag always works, so lead with it.
  // R is last and emphasised: it resets the whole world, and it is the one control
  // a player will not guess at.
  el.innerHTML = 'WASD move &nbsp;·&nbsp; SHIFT sprint &nbsp;·&nbsp; '
    + '<b>E</b> enter / exit vehicle &nbsp;·&nbsp; SPACE brake &nbsp;·&nbsp; drag to look'
    + ' &nbsp;·&nbsp; <b style="color:#ffd479">R</b> reset world';
  (ctx.container || document.body).appendChild(el);
  return el;
}

/* ---------------------------------------------------------------- install -- */

export function install(ctx) {
  S.THREE = ctx.THREE;
  S.tmpA = new ctx.THREE.Vector3();
  S.tmpB = new ctx.THREE.Vector3();
  S.camFwd = new ctx.THREE.Vector3();
  S.camAim = new ctx.THREE.Vector3();
  S.boom.focus = new ctx.THREE.Vector3();

  ctx.registry.on('player', (p) => { S.player = p; });
  ctx.registry.on('vehicles', (v) => { S.vehicles = v; });
  ctx.registry.on('buildings', (b) => { S.buildings = b; S.world = null; S.worldTried = false; });
  ctx.registry.on('street-props', (p) => { S.props = p; S.world = null; S.worldTried = false; });
  ctx.registry.on('actors', (a) => {
    if (a && typeof a.groundAt === 'function') S.groundAt = a.groundAt;
    if (a && Array.isArray(a.peds)) S.peds = a.peds;
  });
  ctx.registry.on('terrain', (t) => {
    if (S.groundAt) return;
    if (t && typeof t.surfaceAt === 'function') {
      S.groundAt = (x, z) => { const s = t.surfaceAt(x, z); return s && Number.isFinite(s.y) ? s.y : 0; };
    } else if (t && typeof t.heightAt === 'function') {
      S.groundAt = (x, z) => { const y = t.heightAt(x, z); return Number.isFinite(y) ? y : 0; };
    }
  });
  if (!S.groundAt) S.groundAt = () => 0;

  // The chase preset frames a car with no character on screen, so that is where
  // the player starts: already at the wheel. Everything else starts on foot.
  S.mode = ctx.preset.kind === 'chase' ? 'car' : 'foot';
  // 60-actors only builds a rig for onfoot/combat. Where it did not, this module
  // has to walk the body itself or getting out of the car would strand you.
  S.ownFoot = ctx.preset.kind !== 'onfoot' && ctx.preset.kind !== 'combat';

  S.enabled = !(ctx.params && ctx.params.get('nocollide') === '1');

  S.hud = makeHud(ctx);
  installInput(ctx);
  S.ready = true;

  /* The collision service. Published here because collision is a seam between
     three builder modules and belongs to none of them; anything that wants to
     ask "can a body stand here?" can now do so without importing anybody. */
  // ?nocollide=1 has to switch the whole thing off, including for callers that
  // come in through the service — otherwise the first external query builds the
  // world behind the flag's back and the A/B is not an A/B.
  const gate = () => (S.enabled ? buildWorld() : null);

  ctx.registry.set('collision', {
    /** Build the static world now instead of waiting for the first live frame. */
    ensure() { return !!gate(); },
    get ready() { return !!S.world; },
    get enabled() { return S.enabled; },
    /** Sweep a circle and slide it. out = {x,z,hit,depth,nx,nz,push}. */
    moveCircle(x0, z0, x1, z1, r, out, opts) {
      const w = gate();
      return w ? w.moveCircle(x0, z0, x1, z1, r, out || {}, opts || {}) : null;
    },
    /** Yes/no overlap test — statics only unless opts says otherwise. */
    overlaps(x, z, r, opts) {
      const w = gate();
      return w ? w.overlaps(x, z, r, opts || { dynamic: false }) : false;
    },
    /** Register another solid footprint (world-space AABB on XZ). */
    addStaticBox(x0, z0, x1, z1, y0, y1) {
      const w = gate();
      return w ? w.addStaticBox(x0, z0, x1, z1, y0, y1) : -1;
    },
    /** Register another upright cylinder — a post, a trunk, a bollard. */
    addStaticCircle(x, z, r, y0, y1) {
      const w = gate();
      return w ? w.addStaticCircle(x, z, r, y0, y1) : -1;
    },
    radii: { player: PLAYER_R, ped: PED_R },
    /** Mean microseconds for one frame's worth of collision work. */
    bench(iters = 2000) { return benchFrame(iters); },
    get stats() {
      const w = S.world;
      if (!w) return { ready: false };
      return {
        ready: true,
        statics: w.staticCount,
        props: w.staticCircles,
        oriented: w.staticOBBs,
        buildings: (S.buildings && S.buildings.boxes && S.buildings.boxes.length) || 0,
        cells: w.cellCount,
        dynamics: w.dn,
        buildMs: +w.buildMs.toFixed(3),
        queries: w.perf.queries,
        frames: w.perf.frames,
        meanUs: +w.perf.meanUs.toFixed(2),
        maxUs: +w.perf.maxUs.toFixed(2),
        lastUs: +(w.perf.lastUs || 0).toFixed(2),
        pedsUnstuck: S.unstuck,
        pedsTurnedAround: S.turnarounds,
      };
    },
  });

  /* The wanted level. Stubbed on purpose — see the heat section: it is the
     signal, correctly raised, with no police behaviour behind it yet. */
  ctx.registry.set('heat', {
    /** 0 .. 5, fractional. 0 is clean. */
    get level() { return +S.heat.level.toFixed(3); },
    /** Whole stars, which is what a HUD and a pursuit threshold actually read. */
    get stars() { return Math.floor(S.heat.level); },
    /** Seconds since the last offence. Pursuit wants this; so does decay. */
    get sinceRaise() { return +S.heat.sinceRaise.toFixed(2); },
    /** What raised it, newest last: { reason, amount, note, at, level }. */
    get reasons() { return S.heat.reasons.slice(); },
    /** Add to the level with a reason. Returns the new level. */
    raise(reason, amount = 1, note = '') { return heatRaise(reason || 'unknown', amount, note); },
    /** Step the cool-down. Called from update(); exposed so a test can hurry it. */
    decay(dt) { return heatDecay(dt); },
    /** Wipe it — a bust is served, a run is restarted. */
    clear(why = 'cleared') {
      S.heat.level = 0; S.heat.sinceRaise = 0;
      S.heat.reasons.push({ reason: why, amount: 0, note: '', at: +S.heat.clock.toFixed(2), level: 0 });
      return 0;
    },
    max: HEAT_MAX,
    grace: HEAT_GRACE,
  });

  // Read-only view of the control state. tools/playtest.mjs asserts against it,
  // which is the only way the "you can actually play it" claim is checkable —
  // a screenshot harness sends no input and can never prove movement.
  ctx.registry.set('gameplay', {
    get mode() { return S.mode; },
    get active() { return S.active; },
    get ownFoot() { return S.ownFoot; },
    /** The vehicle being driven right now, or null on foot. Any car can be it. */
    get vehicle() { return S.mode === 'car' && S.vehicles ? S.vehicles.hero : null; },
    get keys() { return [...S.keys]; },
    /**
     * Point the character at a heading, whichever of the two foot rigs is live
     * in this preset. tools/playtest.mjs needs it to walk a body at a KNOWN wall:
     * "press D" is not "+x" here — the walk direction is rig-relative, so a
     * collision test that pressed keys and hoped would be testing nothing.
     */
    aim(yaw) {
      if (!S.player) return false;
      if (S.ownFoot) S.foot.yaw = yaw;
      else if (S.player.rig) S.player.rig.yaw = yaw;
      else return false;
      S.player.actor.group.rotation.y = yaw;
      return true;
    },

    /**
     * Put the player back on foot, exactly as pressing E in a car would.
     *
     * THIS MODULE OWNS `mode` AND THE CAMERA RIG, and nothing else can hand them
     * back. `vehicles.releaseWheel()` drops the car and zeroes its speed, but it
     * cannot switch the mode — so a caller that used it alone left the game
     * still in car mode, still framing the abandoned car, with the body
     * teleported somewhere else entirely. That is precisely what a world reset
     * looked like from the driving seat: nothing appeared to happen.
     *
     * Returns false when already on foot, so it is safe to call unconditionally.
     */
    exitVehicle() {
      if (S.mode !== 'car') return false;
      leaveVehicle(ctx);
      return true;
    },

    /**
     * Feed look input WITHOUT the mouse. Exactly the deltas the captured-pointer
     * mousemove handler produces, delivered to whichever rig is live.
     *
     * This exists because pointer lock cannot be obtained in an automated
     * browser — the window is never the OS foreground window — so every claim
     * about how the camera behaves under look input was, until now,
     * unfalsifiable. tools/playtest.mjs uses it to assert that the chase camera
     * actually swings and actually recentres, and tools/perf.mjs uses it to
     * measure the frame while the camera is turning.
     */
    look(dyaw, dpitch = 0) {
      if (!S.active) return false;
      if (S.mode === 'car' || S.ownFoot) { S.dyaw += dyaw; S.dpitch += dpitch; return true; }
      const inp = S.player && S.player.input;
      if (!inp) return false;
      inp.dyaw += dyaw;
      inp.dpitch += dpitch;
      return true;
    },

    /** Camera-boom telemetry: how often the camera had to be pulled off a wall. */
    get camera() {
      return {
        boomK: +S.boom.k.toFixed(3),
        bodyHidden: S.boom.hidBody,
        frames: S.boom.frames,
        framesPulledIn: S.boom.pulled,
        shortestFraction: +S.boom.worst.toFixed(3),
      };
    },
  });

  console.log(`${TAG} installed — start mode=${S.mode}, `
    + `foot locomotion owned by ${S.ownFoot ? 'this module' : '60-actors'}`);
}

/* ----------------------------------------------------------------- update -- */

export function update(ctx, dt) {
  // Hard no-op until a genuine input event. Screenshots never send one, so every
  // preset renders exactly the framing its builder tuned.
  if (!S.ready || !S.active) return;
  if (!S.player || !S.vehicles) return;
  const d = Math.min(dt, 0.05);

  // Behind the dormancy gate with everything else, so a screenshot run never
  // moves the wanted level.
  heatDecay(d);

  // Built on the first live frame, never during a screenshot run.
  if (S.enabled) { buildWorld(); if (S.world) { S.world.beginFrame(); syncDynamic(); } }

  // 60-actors already walked the body this frame, so on the path where IT owns
  // foot locomotion the correction happens here; where THIS module owns it, it
  // happens inside tickFoot, ahead of the camera.
  if (S.world && S.mode === 'foot' && !S.ownFoot) resolvePlayer(ctx, d, true);

  if (S.mode === 'car') tickCar(ctx, d);
  else if (S.ownFoot) tickFoot(ctx, d);

  // LAST thing that touches ctx.camera, in either mode and for either rig.
  if (S.world && cameraFocus(S.boom.focus)) {
    resolveCameraBoom(ctx, d, S.boom.focus.x, S.boom.focus.y, S.boom.focus.z);
  }

  if (S.world) { resolvePeds(d); S.world.endFrame(); }

  // Consumed or not, mouse deltas never accumulate across a mode where nothing
  // reads them — otherwise entering a car would snap the camera by the whole
  // backlog of look input from the walk over to it.
  S.dyaw = 0;
  S.dpitch = 0;
}
