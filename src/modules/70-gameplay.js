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
 */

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
};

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
  ctx.registry.on('actors', (a) => {
    if (a && typeof a.groundAt === 'function') S.groundAt = a.groundAt;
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

  S.hud = makeHud(ctx);
  installInput(ctx);
  S.ready = true;

  // Read-only view of the control state. tools/playtest.mjs asserts against it,
  // which is the only way the "you can actually play it" claim is checkable —
  // a screenshot harness sends no input and can never prove movement.
  ctx.registry.set('gameplay', {
    get mode() { return S.mode; },
    get active() { return S.active; },
    get ownFoot() { return S.ownFoot; },
    get keys() { return [...S.keys]; },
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

  if (S.mode === 'car') tickCar(ctx, d);
  else if (S.ownFoot) tickFoot(ctx, d);

  // Consumed or not, mouse deltas never accumulate across a mode where nothing
  // reads them — otherwise entering a car would snap the camera by the whole
  // backlog of look input from the walk over to it.
  S.dyaw = 0;
  S.dpitch = 0;
}
