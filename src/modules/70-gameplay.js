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
 * walk up to the hero car, press E, drive it, press E again and get out —
 * in every preset, with one control scheme.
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
 *   created display:none and only revealed by that same first input, so it can
 *   never appear in a screenshot either.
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
  peds: null,
  pedState: [],           // parallel to peds: home lane + last resolved position
  prev: { x: 0, z: 0, valid: false },
  heroPrev: { x: 0, z: 0, yaw: 0, valid: false },
  out: { x: 0, z: 0, hit: false, depth: 0, nx: 0, nz: 0, push: 0 },
  unstuck: 0,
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
const ENTER_RANGE = 6.0;

const WALK = 1.65;
const RUN = 5.1;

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
    if (S.hud) S.hud.style.display = 'block';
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

  el.addEventListener('pointerdown', () => {
    if (document.pointerLockElement === el || !el.requestPointerLock) return;
    // Returns a promise in current Chrome and rejects outright in headless, where
    // an unhandled rejection would land in window.__ERRORS and fail every shot.
    try { const r = el.requestPointerLock(); if (r && r.catch) r.catch(() => {}); } catch { /* no capture */ }
  });
  addEventListener('mousemove', (e) => {
    if (document.pointerLockElement !== el) return;
    S.dyaw -= e.movementX * 0.0026;
    S.dpitch -= e.movementY * 0.0021;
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
  if (S.mode === 'car') takeWheel(ctx);
  console.log(`${TAG} engaged in ${S.mode} mode`);
}

/* ------------------------------------------------------------ seat changes -- */

function heroPos() { return S.vehicles.hero.group.position; }

function takeWheel(ctx) {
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

function toggleSeat(ctx) {
  if (!S.vehicles || !S.player) return;
  if (S.mode === 'car') { leaveVehicle(ctx); return; }

  const p = S.player.position;
  const h = heroPos();
  const d = Math.hypot(p.x - h.x, p.z - h.z);
  if (d > ENTER_RANGE) {
    console.log(`${TAG} nothing to get into — hero car is ${d.toFixed(1)} m away`);
    return;
  }
  takeWheel(ctx);
  console.log(`${TAG} entered the hero car`);
}

function leaveVehicle(ctx) {
  S.mode = 'foot';
  const yaw = S.vehicles.heroYaw();
  const h = heroPos();
  const size = S.vehicles.heroSize();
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

/* -------------------------------------------------------------- collision -- */

/**
 * Assemble the static world. Called once, on the first frame after real input,
 * so a screenshot run never pays for it.
 *
 * The only static source is `buildings.boxes` — 55 world-space AABB footprints,
 * one per main-street building, with the facade plane on the near face. That is
 * exactly the surface a player walks into, which is why they are used verbatim
 * rather than re-derived from geometry: the walls themselves are a handful of
 * tall quads with NO vertices in the 0.3-1.3 m band a body occupies (measured:
 * 264 verts over a 40 m stretch of facade, and 190 of those are window trim),
 * so any scheme that samples rendered geometry would raster the sills and leave
 * the wall open.
 */
function buildWorld() {
  if (S.world || S.worldTried) return S.world;
  S.worldTried = true;
  const t0 = performance.now();
  const w = new CollisionWorld();

  const b = S.buildings;
  if (b && Array.isArray(b.boxes)) {
    for (const box of b.boxes) w.addStaticBox(box.min[0], box.min[2], box.max[0], box.max[2]);
  }

  w.buildMs = performance.now() - t0;
  S.world = w;

  seedActors();

  console.log(`${TAG} collision world: ${w.staticCount} static footprints in `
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
      const dir = ped.x >= 0 ? -1 : 1;
      for (let k = 1; k <= 60; k++) {
        const x = ped.x + dir * 0.15 * k;
        if (Math.abs(x) > 30) break;
        if (!w.overlaps(x, ped.z, PED_R, { dynamic: false })) {
          ped.x = x;
          ped.group.position.x = x;
          S.unstuck++;
          break;
        }
      }
    }
    S.pedState.push({
      hx: ped.x, hz: ped.z, px: ped.x, pz: ped.z, hs: ped.speed,
      stall: 0,
      // Which way to step around a blockage. For a lane walker that is always
      // toward the roadway: the other side is a wall, and a pedestrian that
      // dodges into a facade is still deadlocked, just against masonry.
      side: ped.mode === 'cross' ? (S.pedState.length % 2 ? 1 : -1) : (ped.x >= 0 ? -1 : 1),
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

function resolveBody(fromX, fromZ, toX, toZ, r, self, dynMask) {
  const w = S.world;
  const o = S.out;
  w.moveCircle(fromX, fromZ, toX, toZ, r, o,
    { self, dynamic: false, maxPush: PLAYER_MAX_PUSH });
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
      { self, dynamic: false, maxPush: PLAYER_MAX_PUSH, passes: 2 });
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

  resolveBody(fromX, fromZ, g.position.x, g.position.z, PLAYER_R, S.player, MASK_VEHICLE);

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
    const dodging = st.stall > 0.15;
    let wantX = ped.x, wantZ = ped.z;
    if (ped.mode === 'cross') {
      if (dodging) wantZ += st.side * 0.6 * dt;
      else wantZ += (st.hz - wantZ) * k;
    } else if (dodging) {
      if (Math.abs(wantX + st.side * 0.6 * dt - st.hx) < 1.2) wantX += st.side * 0.6 * dt;
    } else {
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
  w.moveBox(ox, oz, oyaw, hero.x, hero.z, yaw, halfW, halfL, o,
    { self: hero, dynamic: false, maxPush: PLAYER_MAX_PUSH });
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
      { self: hero, dynamic: false, maxPush: PLAYER_MAX_PUSH, passes: 2 });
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
    resolveBody(g.x, g.z, g.x + 0.03, g.z + 0.03, PLAYER_R, S.player, MASK_VEHICLE);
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

function makeHud(ctx) {
  const el = document.createElement('div');
  el.id = 'gameplay-hint';
  el.style.cssText = [
    'position:fixed', 'left:16px', 'bottom:14px', 'z-index:10', 'display:none',
    'pointer-events:none', 'color:#e8eef6', 'text-shadow:0 1px 3px rgba(0,0,0,.85)',
    'font:12px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace', 'letter-spacing:.02em',
    'opacity:.82',
  ].join(';');
  el.innerHTML = 'WASD move &nbsp;·&nbsp; SHIFT sprint &nbsp;·&nbsp; '
    + '<b>E</b> enter / exit vehicle &nbsp;·&nbsp; SPACE brake &nbsp;·&nbsp; click to look';
  (ctx.container || document.body).appendChild(el);
  return el;
}

/* ---------------------------------------------------------------- install -- */

export function install(ctx) {
  S.THREE = ctx.THREE;
  S.tmpA = new ctx.THREE.Vector3();
  S.tmpB = new ctx.THREE.Vector3();

  ctx.registry.on('player', (p) => { S.player = p; });
  ctx.registry.on('vehicles', (v) => { S.vehicles = v; });
  ctx.registry.on('buildings', (b) => { S.buildings = b; S.world = null; S.worldTried = false; });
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
    addStaticBox(x0, z0, x1, z1) {
      const w = gate();
      return w ? w.addStaticBox(x0, z0, x1, z1) : -1;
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
        cells: w.cellCount,
        dynamics: w.dn,
        buildMs: +w.buildMs.toFixed(3),
        queries: w.perf.queries,
        frames: w.perf.frames,
        meanUs: +w.perf.meanUs.toFixed(2),
        maxUs: +w.perf.maxUs.toFixed(2),
        lastUs: +(w.perf.lastUs || 0).toFixed(2),
        pedsUnstuck: S.unstuck,
      };
    },
  });

  // Read-only view of the control state. tools/playtest.mjs asserts against it,
  // which is the only way the "you can actually play it" claim is checkable —
  // a screenshot harness sends no input and can never prove movement.
  ctx.registry.set('gameplay', {
    get mode() { return S.mode; },
    get active() { return S.active; },
    get ownFoot() { return S.ownFoot; },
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

  // Built on the first live frame, never during a screenshot run.
  if (S.enabled) { buildWorld(); if (S.world) { S.world.beginFrame(); syncDynamic(); } }

  // 60-actors already walked the body this frame, so on the path where IT owns
  // foot locomotion the correction happens here; where THIS module owns it, it
  // happens inside tickFoot, ahead of the camera.
  if (S.world && S.mode === 'foot' && !S.ownFoot) resolvePlayer(ctx, d, true);

  if (S.mode === 'car') tickCar(ctx, d);
  else if (S.ownFoot) tickFoot(ctx, d);

  if (S.world) { resolvePeds(d); S.world.endFrame(); }

  // Consumed or not, mouse deltas never accumulate across a mode where nothing
  // reads them — otherwise entering a car would snap the camera by the whole
  // backlog of look input from the walk over to it.
  S.dyaw = 0;
  S.dpitch = 0;
}
