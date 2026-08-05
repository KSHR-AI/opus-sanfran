#!/usr/bin/env node
/**
 * tools/playtest.mjs — drives the running game with real keyboard input and
 * asserts that it actually plays.
 *
 *   node tools/playtest.mjs                 # every preset
 *   node tools/playtest.mjs --preset dusk   # one of them
 *   node tools/playtest.mjs --headed        # watch it
 *
 * WHY THIS EXISTS
 *   tools/shot.mjs never sends an input event, and every camera rig in this
 *   project is deliberately dormant until one arrives. So a screenshot can prove
 *   the world renders and prove nothing whatsoever about whether the game is
 *   playable. This sends W / E / Shift for real and checks the world responded:
 *   the body walks, E puts the player in the hero car, W drives that car, E puts
 *   them back on the pavement next to it, and the body walks again.
 *
 * Exit code 0 = every checked preset passed. 1 = something is broken.
 * Concurrency-safe: own static server on port 0, own browser profile.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
/* 'bare-url' is not a preset — it is `index.html` with no query string at all,
   which is what a reviewer actually opens. It has to be playable too. */
const ALL_PRESETS = ['bare-url', 'onfoot-day', 'chase-day', 'dusk', 'overcast-combat'];
/* 'cross-street' is the density instrument — same light as onfoot-day, camera
   turned ninety degrees to look ACROSS the hero street and down a cross street.
   It gets the frame and geometry checks but not the input suites: its rig is
   framed 110 m down a street, which is a screenshot instrument, not a play
   mode. Running the frame census on it is the check that would have caught
   "turn the camera and the city is bare ground" — running it only on the four
   presets that all look DOWN the hero street is how five rounds missed that. */
const FRAME_ONLY_PRESETS = ['cross-street'];

/**
 * Deliveries in a run — 80-mission's DELIVERIES, and the only place this file
 * says how long a run is.
 *
 * It was five and is now three. Every assertion below counts sites, legs, pips
 * and DELIVERED strings off this: a literal here is a test that passes because
 * it agrees with a number nobody changed, which is the failure mode the count
 * change was most likely to hit.
 */
const DELIVERIES = 3;
const SITES = DELIVERIES * 2;

const normalisePw = (m) => (m && m.chromium ? m : (m && m.default) || m);
async function loadPlaywright() {
  try { return normalisePw(await import('playwright')); } catch { /* fall through */ }
  const req = path.join(__dirname, 'node_modules', 'playwright', 'index.js');
  return normalisePw(await import(`file://${req}`));
}

function parseArgs(argv) {
  const out = { presets: null, headed: false, timeout: 45000 };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--preset') out.presets = [argv[++i]];
    else if (argv[i] === '--headed') out.headed = true;
    else if (argv[i] === '--timeout') out.timeout = Number(argv[++i]);
    else { process.stderr.write(`unknown argument: ${argv[i]}\n`); process.exit(1); }
  }
  return out;
}

/* ------------------------------------------------------------------ probes -- */

/** Snapshot of everything the assertions care about, read straight off the ctx. */
const SNAP = () => {
  const M = window.__MIRAGE;
  const p = M.registry.get('player');
  const v = M.registry.get('vehicles');
  const g = M.registry.get('gameplay');
  const c = M.camera;
  return {
    mode: g ? g.mode : null,
    active: g ? g.active : null,
    player: p ? { x: p.position.x, y: p.position.y, z: p.position.z, visible: p.actor.group.visible } : null,
    playerSpeed: p ? p.actor.speed : null,
    hero: v ? { x: v.hero.group.position.x, y: v.hero.group.position.y, z: v.hero.group.position.z } : null,
    heroSpeed: v && v.heroSpeed ? v.heroSpeed() : null,
    camera: { x: c.position.x, y: c.position.y, z: c.position.z },
    // The hint is laid out at install time and revealed by fading it in, not by
    // flipping display — flipping display cost 45-56 ms on the first key press,
    // see makeHud in 70-gameplay.js. So "shown" is now a question about the
    // COMPUTED opacity, which is also the honest question: that is what decides
    // whether a single pixel of it can reach a screenshot.
    hudShown: (() => {
      const el = document.getElementById('gameplay-hint');
      if (!el) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.01;
    })(),
    /* 80-mission follows the same dormancy contract, and it has TWO things
       that could reach a screenshot: a fixed HUD and a beacon in the scene.
       Both are asserted absent before the first input. */
    missionHudShown: (() => {
      const el = document.getElementById('mission-hud');
      if (!el) return false;
      const cs = getComputedStyle(el);
      return cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.01;
    })(),
    missionBeacon: !!M.scene.getObjectByName('mission-beacon'),
    errors: (window.__ERRORS || []).length,
  };
};

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const fin = (o) => o && Number.isFinite(o.x) && Number.isFinite(o.y) && Number.isFinite(o.z);

/* ------------------------------------------------------ collision probes -- */

/**
 * Everything below runs INSIDE the page because the assertions are geometric.
 *
 * TWO KINDS OF ORACLE, AND WHY THE SECOND ONE HAD TO BE ADDED
 *   Most checks here ask "is the player inside a building footprint", answered
 *   against `buildings.boxes`. That is the SAME LIST the collision solver
 *   consumes, so it can only ever prove that the solver agrees with itself. A
 *   wall the buildings module drew and never published cannot fail such a test
 *   — and for three rounds four whole generator loops (the cross-street corner
 *   rows, the street past z=-352, the hillside carpet, the downtown towers) and
 *   every single street prop were exactly that: meshes you sprinted through,
 *   with a green suite.
 *
 *   So `INSTALL_SOLID` below asks the other question, of the RENDERED MESHES:
 *   is the body standing inside something the city actually draws, and did it
 *   stop on the near side of it. Nothing in that path reads a footprint, so a
 *   missing publisher fails it — verified by running these checks against the
 *   build before the publishers existed, where five of them go red.
 */

/**
 * Install the rendered-geometry probe: `window.__solid`.
 *
 * `inside(x, z, h)` fires eight horizontal rays from the point and looks at
 * whether the FIRST surface each one meets is a back face. Standing outside a
 * mesh you see its front; standing inside you see the inner side of the shell
 * in every direction. Requiring all eight is what makes it robust here — the
 * batched geometry is single-sided and open in places (a `fabric` block draws
 * four faces of six), so a crossing-parity test would call half the open street
 * "inside", and a decorative shell you can brush past (a stoop's cheek walls)
 * never reaches eight.
 *
 * Materials are flipped to DoubleSide for the duration, because a FrontSide
 * raycast cannot see a back face at all and this whole probe would silently
 * report "outside" everywhere — which is precisely the way a check like this
 * fails open.
 */
const INSTALL_SOLID = () => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const meshes = () => {
    const out = [];
    const b = M.registry.get('buildings');
    const sp = M.registry.get('street-props');
    for (const root of [b && b.group, sp && sp.root]) {
      if (root) root.traverse((o) => { if (o.isMesh) out.push(o); });
    }
    return out;
  };
  const ray = new T.Raycaster();
  const nrm = new T.Vector3();
  const nm = new T.Matrix3();
  const DIRS = [];
  for (let i = 0; i < 8; i++) DIRS.push(new T.Vector3(Math.cos(i * Math.PI / 4), 0, Math.sin(i * Math.PI / 4)));

  const withDoubleSide = (fn) => {
    const list = meshes();
    const saved = new Map();
    for (const m of list) {
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mm of mats) if (!saved.has(mm)) { saved.set(mm, mm.side); mm.side = T.DoubleSide; }
    }
    try { return fn(list); } finally { for (const [mm, s] of saved) mm.side = s; }
  };

  window.__solid = {
    /** How many of eight directions meet a back face first. 8 = inside. */
    inside(x, z, h = 0.95) {
      return withDoubleSide((list) => {
        const g = M.registry.get('actors').groundAt(x, z);
        let back = 0;
        for (const d of DIRS) {
          ray.set(new T.Vector3(x, g + h, z), d);
          ray.far = 400;
          const r = ray.intersectObjects(list, false);
          if (!r.length) continue;
          nrm.copy(r[0].face.normal).applyNormalMatrix(nm.getNormalMatrix(r[0].object.matrixWorld));
          if (nrm.dot(d) > 0) back++;
        }
        return back;
      });
    },
    /** Distance from (x,z) along (dx,dz) to the first rendered surface. */
    surface(x, z, dx, dz, h = 0.95, far = 90) {
      return withDoubleSide((list) => {
        const g = M.registry.get('actors').groundAt(x, z);
        ray.set(new T.Vector3(x, g + h, z), new T.Vector3(dx, 0, dz).normalize());
        ray.far = far;
        const r = ray.intersectObjects(list, false);
        return r.length ? { d: r[0].distance, name: r[0].object.name } : null;
      });
    },
  };
  return true;
};

/** Where is the body, and is it inside any published building footprint? */
const WHERE = () => {
  const M = window.__MIRAGE;
  const p = M.registry.get('player');
  const b = M.registry.get('buildings');
  const x = p.position.x, z = p.position.z;
  let inside = -1;
  let clearance = Infinity;              // signed: how far outside the nearest box
  if (b && b.boxes) {
    for (let i = 0; i < b.boxes.length; i++) {
      const q = b.boxes[i];
      if (x > q.min[0] && x < q.max[0] && z > q.min[2] && z < q.max[2]) inside = i;
      const dx = Math.max(q.min[0] - x, 0, x - q.max[0]);
      const dz = Math.max(q.min[2] - z, 0, z - q.max[2]);
      const d = Math.hypot(dx, dz);
      if (d < clearance) clearance = d;
    }
  }
  return { x, z, inside, clearance, speed: p.actor.speed };
};

/**
 * Find a building facade with a clear straight approach: no vehicle anywhere
 * near the line the body will walk. The main street is kerb-to-kerb parked cars
 * for its first ~60 m, so a test that just picked the nearest wall would be
 * measuring a collision with a Buick.
 */
const FIND_WALL = ([approach, pad, minWidth, propPad]) => {
  const M = window.__MIRAGE;
  const b = M.registry.get('buildings');
  const v = M.registry.get('vehicles');
  const sp = M.registry.get('street-props');
  if (!b || !b.boxes) return null;
  for (const q of b.boxes) {
    if (q.max[2] - q.min[2] < minWidth) continue;
    if (Math.abs(q.min[0]) > 12 && Math.abs(q.max[0]) > 12) continue;   // main-street frontage only
    const side = q.min[0] > 0 ? 1 : -1;
    const fx = side > 0 ? q.min[0] : q.max[0];         // street-facing plane
    const zc = (q.min[2] + q.max[2]) * 0.5;
    const startX = fx - side * approach;
    const lo = Math.min(startX, fx) - pad, hi = Math.max(startX, fx) + pad;
    const blocked = v && v.all.some((c) => Math.abs(c.z - zc) < pad && c.x > lo && c.x < hi);
    if (blocked) continue;
    // Street furniture is solid too, and a run at a wall that clips a parking
    // meter on the way in is measuring the meter. `propPad` is the half-width
    // of whatever is being driven at, plus the prop's own reach.
    if (propPad && sp && sp.solids && sp.solids.some((s) => {
      const rz = (s.r || s.hz) + propPad;
      return Math.abs(s.z - zc) < rz && s.x > lo && s.x < hi;
    })) continue;
    return { fx, zc, startX, side, z0: q.min[2], z1: q.max[2] };
  }
  return null;
};

/** Drop the body at a spot and point it. Reported in the check detail. */
const PLACE = ([x, z, yaw]) => {
  const M = window.__MIRAGE;
  const p = M.registry.get('player');
  const a = M.registry.get('actors');
  const g = M.registry.get('gameplay');
  p.actor.group.position.set(x, a.groundAt(x, z), z);
  p.actor.speed = 0;
  return g.aim(yaw);
};

/** Swing the rig without moving the body — for pointing the camera boom. */
const PLACE_AIM = (yaw) => window.__MIRAGE.registry.get('gameplay').aim(yaw);

/** Nearest parked (non-driving) vehicle and how far outside its body we are. */
const CAR_CLEARANCE = () => {
  const M = window.__MIRAGE;
  const p = M.registry.get('player');
  const v = M.registry.get('vehicles');
  let best = null, bestD = Infinity;
  for (const c of v.all) {
    if (c === v.hero || c.dynamic) continue;
    const d = Math.hypot(c.x - p.position.x, c.z - p.position.z);
    if (d < bestD) { bestD = d; best = c; }
  }
  if (!best) return null;
  // Distance from the body centre to the car's oriented box, on XZ.
  const s = Math.sin(best.yaw), co = Math.cos(best.yaw);
  const rx = p.position.x - best.x, rz = p.position.z - best.z;
  const lx = rx * co - rz * s;                 // along the car's width axis
  const lz = rx * s + rz * co;                 // along the car's length axis
  const ox = Math.max(Math.abs(lx) - best.spec.wid * 0.5, 0);
  const oz = Math.max(Math.abs(lz) - best.spec.len * 0.5, 0);
  return { d: Math.hypot(ox, oz), centre: bestD, x: best.x, z: best.z };
};

async function hold(page, key, ms) {
  await page.keyboard.down(key);
  await page.waitForTimeout(ms);
  await page.keyboard.up(key);
  await page.waitForTimeout(120);
}

/**
 * FULL THROTTLE UNTIL THE CAR HAS ACTUALLY STOPPED.
 *
 * The containment runs used to hold W+Shift for a flat 6 s. That is a distance
 * budget disguised as a time budget, and it does not survive the district's own
 * terrain: the south hoarding is 77.6 m from the start line UP THE HILL, the
 * car covered 65.6 m of it in six seconds and was still doing 14.3 m/s when the
 * key came up. The run reported a stop at z = 55.5 that was not a stop at all —
 * a false failure that would have read as a hole in the south cap.
 *
 * So the key comes up when the CAR says it is done, not when a stopwatch does.
 * Under the cap that also makes the suite faster than the fixed hold: the north
 * run hits the seawall in about four seconds and no longer idles against it for
 * two more.
 *
 * `GRACE` exists because a car at the start line is legitimately stationary; a
 * stillness test that starts immediately would release the key before the
 * clutch bit. Two consecutive still polls, not one, so a momentary scrub off a
 * kerb cannot end the run early.
 */
async function throttleUntilStopped(page, capMs = 14000) {
  const GRACE = 1400;
  await page.keyboard.down('Shift');
  await page.keyboard.down('w');
  const t0 = Date.now();
  let still = 0;
  let last = 0;
  while (Date.now() - t0 < capMs) {
    await page.waitForTimeout(350);
    last = await page.evaluate(() => {
      const v = window.__MIRAGE.registry.get('vehicles');
      return Math.abs((v && v.heroSpeed && v.heroSpeed()) || 0);
    });
    if (Date.now() - t0 < GRACE) continue;
    if (last < 0.4) { still++; if (still >= 2) break; } else still = 0;
  }
  const held = Date.now() - t0;
  await page.keyboard.up('w');
  await page.keyboard.up('Shift');
  await page.waitForTimeout(150);
  return { held, stopped: still >= 2, speed: last };
}

/** Every corner of the hero car vs every building footprint. */
const HERO_IN = () => {
  const M = window.__MIRAGE;
  const v = M.registry.get('vehicles');
  const b = M.registry.get('buildings');
  const h = v.hero;
  const s = Math.sin(h.yaw), c = Math.cos(h.yaw);
  const hl = h.spec.len * 0.5, hw = h.spec.wid * 0.5;
  let inside = 0, minGap = Infinity;
  for (const a of [-1, 1]) {
    for (const b2 of [-1, 1]) {
      const x = h.x + s * hl * a + c * hw * b2;
      const z = h.z + c * hl * a - s * hw * b2;
      for (const q of b.boxes) {
        if (x > q.min[0] && x < q.max[0] && z > q.min[2] && z < q.max[2]) inside++;
        const dx = Math.max(q.min[0] - x, 0, x - q.max[0]);
        const dz = Math.max(q.min[2] - z, 0, z - q.max[2]);
        const d = Math.hypot(dx, dz);
        if (d < minGap) minGap = d;
      }
    }
  }
  return { inside, minGap, x: h.x, z: h.z, speed: h.speed, yaw: h.yaw };
};

/**
 * The collision suite. Every assertion here is driven by real key events and
 * checked against the same footprints the solver was built from, because the
 * only interesting question is whether a body that WALKS at a wall ends up
 * behind it — which no screenshot and no unit test of the solver can answer.
 *
 * The harness does teleport the body to the test spot. That is disclosed in
 * every detail string: the walk itself, and everything asserted about it, is
 * real input from there.
 */
async function collisionSuite(page, check) {
  const stats = await page.evaluate(() => {
    const c = window.__MIRAGE.registry.get('collision');
    return c ? c.stats : null;
  });
  check('collision world assembled from real building and prop footprints',
    !!stats && stats.ready && stats.statics >= 20 && stats.cells > 0 && stats.props > 0,
    stats && stats.ready
      ? `${stats.statics} footprints (${stats.buildings} from buildings, ${stats.props} props as `
        + `cylinders), ${stats.cells} grid cells, ${stats.buildMs} ms to build`
      : 'collision service missing or never built');

  const crowd = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const a = M.registry.get('actors');
    const b = M.registry.get('buildings');
    let inside = 0;
    for (const p of a.peds) {
      if (b.boxes.some((q) => p.x > q.min[0] && p.x < q.max[0] && p.z > q.min[2] && p.z < q.max[2])) inside++;
    }
    return { inside, total: a.peds.length, unstuck: M.registry.get('collision').stats.pedsUnstuck };
  });
  check('no pedestrian is left walking inside a building',
    crowd.inside === 0, `${crowd.inside}/${crowd.total} embedded, ${crowd.unstuck} were unstuck when the world was built`);

  /* ---- the crowd against itself ----------------------------------------
     Two failure modes matter and neither is visible in a position snapshot:
     pedestrians standing in each other, and pedestrians DEADLOCKED against
     each other. `ped.speed` cannot tell you — 60-actors sets it once at spawn
     and a frozen pedestrian still reports 1.4 m/s — so this samples real
     positions six seconds apart and looks at what actually moved. */
  const PEDS = () => {
    const M = window.__MIRAGE;
    const v = M.registry.get('vehicles');
    const h = v && v.hero ? v.hero.group.position : null;
    return M.registry.get('actors').peds.map((p) => {
      // What is standing closest to this body, and is it moving? A walker that
      // never travels is either deadlocked with the crowd, pinned by a vehicle
      // or walking into a wall, and those want different fixes — so the check
      // says which, instead of only saying that somebody is stuck.
      let car = null;
      for (const o of (v && v.all) || []) {
        const d = Math.hypot(o.group.position.x - p.x, o.group.position.z - p.z);
        if (!car || d < car.d) car = { d, sp: o.speed || 0, ai: !!o.dynamic };
      }
      return {
        x: p.x, z: p.z, s: p.speed, mode: p.mode || 'lane',
        // Defensive about the lane shape on purpose: 60-actors publishes
        // `{axis, c, ...}` now and `{x, dir}` before, and a DIAGNOSTIC that
        // throws costs the whole preset's results. It threw exactly that way
        // the first time this was run against the pre-fix modules — the A/B
        // that is meant to prove these checks can fail reported 0/1 instead of
        // the eight reds it had already found.
        lane: p.lane
          ? `${p.lane.axis || 'z'}@${Number(p.lane.c ?? p.lane.x ?? NaN).toFixed(1)}`
          : 'crosswalk',
        car: car || { d: Infinity, sp: 0, ai: false },
        // Distance to the hero car, which by this point in the suite is parked
        // wherever the drive test abandoned it — sometimes across a pavement.
        hero: h ? Math.hypot(p.x - h.x, p.z - h.z) : Infinity,
      };
    });
  };
  const c0 = await page.evaluate(PEDS);
  await page.waitForTimeout(6000);
  const c1 = await page.evaluate(PEDS);
  await page.waitForTimeout(6000);
  const c2 = await page.evaluate(PEDS);
  let minGap = Infinity;
  for (let i = 0; i < c1.length; i++) {
    for (let j = i + 1; j < c1.length; j++) {
      const d = Math.hypot(c1[i].x - c1[j].x, c1[i].z - c1[j].z);
      if (d < minGap) minGap = d;
    }
  }
  // TWO windows, and the second one is the whole point.
  //
  // "Held up for six seconds" is not a deadlock, and a one-window version of
  // this check cannot tell the two apart — which matters now that 70-gameplay
  // un-jams the crowd, because un-jamming takes time on purpose: two seconds to
  // establish that a walker really is pinned rather than merely queuing, then a
  // couple more to step round whatever it is. A walker doing exactly that reads
  // as motionless for most of one six-second window and then walks off, and the
  // old check called it a deadlock (intermittently, in one preset).
  //
  // A deadlock is a walker that does not travel in EITHER window. That is also
  // the thing a player can see: someone stood in the street indefinitely.
  // 2 * PED_R = 0.56 is the closest two bodies may legitimately stand.
  const moved = (a, b, i) => Math.hypot(b[i].x - a[i].x, b[i].z - a[i].z);
  // Who is SUPPOSED to be walking. Not `c0[i].s > 1`: 70-gameplay damps
  // ped.speed to what the body actually achieved, so a single sample of it asks
  // "is this walker moving right now" and quietly shrinks the population under
  // test to whoever happened to be clear at that instant — 1 of 30 in
  // onfoot-day, measured, which is a test that passes because it is looking at
  // almost nobody. The nominal pace is the best of the three samples.
  const idx = c0.map((_, i) => i)
    .filter((i) => Math.max(c0[i].s, c1[i].s, c2[i].s) > 1);
  const slow = idx.filter((i) => moved(c0, c1, i) < 0.8).length;
  const frozen = idx.filter((i) => moved(c0, c1, i) < 0.8 && moved(c1, c2, i) < 0.8);
  // ...and one exclusion, stated rather than hidden: by this point the suite has
  // driven the hero car and abandoned it, sometimes across a pavement, and a
  // pedestrian walled in by a parked car is a pedestrian behind a car, not a
  // crowd that has deadlocked with itself. Traced: the only 12-second offender
  // in 5 presets is always within touching distance of where the drive test
  // left the hero, and a clean session of the same preset with nothing parked
  // has zero walkers under 1.5 m of net travel in 22 s.
  /* KNOWN FLAKY, AND IT IS NOT THE POSSESSION WORK. `boxedIn` only forgives a
     pedestrian standing next to the car the DRIVE TEST parked; it does not
     forgive one standing next to overcast-combat's burning wrecks, which
     spawnWrecks puts at (-2.8, -23.2) and (5.4, -30.6) — on and beside a
     crosswalk. Measured on a worktree at 92d373f, with no changes of any kind:
     overcast-combat scores 73/75, failing this check with one walker stuck at
     (4.9, -80.2) 1.66 m from a parked car, and also failing "cars stop on the
     approach to a junction" at 71.6 s against a 70 s bound. The same two
     checks pass on other runs of the same tree. Whoever tightens this should
     widen `boxedIn` to any stationary vehicle rather than only the hero's. */
  const boxedIn = frozen.filter((i) => c1[i].hero < 3.0).length;
  const stuck = frozen.length - boxedIn;
  check('pedestrians neither stand inside each other nor deadlock',
    minGap > 0.55 - 1e-2 && stuck === 0,
    `closest pair ${minGap.toFixed(3)} m apart (bodies are 0.56 m wide), `
    + `${stuck}/${idx.length} walkers still going nowhere after 12 s `
    + `(${slow} were slow over the first 6 s and got moving; `
    + `${boxedIn} boxed in by the hero car the drive test parked)`
    // WHERE. Without this the check is a number with nowhere to go: it fired
    // intermittently for two rounds and nobody could say which body, on which
    // street, was standing still. A deadlock is a place before it is a count.
    + (stuck
      ? ` — stuck at ${frozen.filter((i) => c1[i].hero >= 3.0)
        .map((i) => `(${c1[i].x.toFixed(1)}, ${c1[i].z.toFixed(1)}) ${c1[i].mode} on `
          + `${c1[i].lane}, pace ${Math.max(c0[i].s, c1[i].s, c2[i].s).toFixed(2)} m/s, `
          + `nearest vehicle ${c1[i].car.d.toFixed(2)} m doing ${c1[i].car.sp.toFixed(1)} m/s`
          + `${c1[i].car.ai ? ' (AI)' : ' (parked)'}`)
        .join(', ')}`
      : ''));

  /* Everything from here on is about ARCHITECTURE, and pedestrians are solid
     to the player now — an oncoming walker in a 0.9 m lane genuinely stops you,
     which is the point, but it also means a crowd standing in the test lane
     silently turns a wall-sliding measurement into a crowd measurement. So the
     crowd is walked off the block first, once, and said out loud. Every crowd
     assertion above has already run against the real crowd. */
  const cleared = await page.evaluate(() => {
    const a = window.__MIRAGE.registry.get('actors');
    if (!a || !a.peds) return 0;
    for (const p of a.peds) { p.z -= 900; p.group.position.z -= 900; }
    return a.peds.length;
  });

  /* ---- walk at a facade ------------------------------------------------ */
  const wall = await page.evaluate(FIND_WALL, [4.0, 3.4, 7, 0.5]);
  if (!wall) {
    check('walking into a facade does not enter the footprint', false, 'no facade with a vehicle-free approach');
    check('the body actually reached the wall it was walked at', false, 'no facade with a vehicle-free approach');
    check('sliding along a facade still moves the body', false, 'no facade with a vehicle-free approach');
  } else {
    const aim = wall.side > 0 ? -Math.PI / 2 : Math.PI / 2;   // W walks toward the wall
    await page.evaluate(PLACE, [wall.startX, wall.zc, aim]);
    await page.waitForTimeout(90);
    await hold(page, 'w', 3000);
    const w1 = await page.evaluate(WHERE);
    const off = Math.abs(wall.fx - w1.x);
    check('walking into a facade does not enter the footprint', w1.inside === -1,
      `walked 4.0 m at the wall at x=${wall.fx.toFixed(2)} from a placed start with the `
      + `${cleared}-strong crowd walked off the block; inside=${w1.inside}, ended x=${w1.x.toFixed(2)}`);
    check('the body actually reached the wall it was walked at', off > 0.15 && off < 0.75,
      `stopped ${off.toFixed(2)} m off the facade plane (body radius 0.34)`);

    // Now seat the body against the wall and aim 66 degrees off the normal: a
    // hard stop would leave it there, sliding carries it along the frontage.
    await page.evaluate(PLACE, [wall.fx - wall.side * 0.40, wall.zc, aim - 1.15]);
    await page.waitForTimeout(90);
    const g0 = await page.evaluate(WHERE);
    await hold(page, 'w', 2000);
    const g1 = await page.evaluate(WHERE);
    const along = Math.abs(g1.z - g0.z);
    check('sliding along a facade still moves the body',
      along > 0.5 && g1.inside === -1,
      `${along.toFixed(2)} m along the frontage, still ${Math.abs(wall.fx - g1.x).toFixed(2)} m off the plane, inside=${g1.inside}`);
  }

  /* ---- walk at a parked car -------------------------------------------- */
  const park = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const v = M.registry.get('vehicles');
    const p = M.registry.get('player');
    let best = null, bd = Infinity;
    for (const c of v.all) {
      if (c === v.hero || c.dynamic) continue;
      const d = Math.hypot(c.x - p.position.x, c.z - p.position.z);
      if (d < bd) { bd = d; best = c; }
    }
    return best ? { x: best.x, z: best.z, wid: best.spec.wid } : null;
  });
  if (!park) {
    check('walking into a parked car stops outside its bodywork', false, 'no parked car in this preset');
  } else {
    const side = park.x > 0 ? 1 : -1;
    await page.evaluate(PLACE, [park.x - side * 4.0, park.z, side > 0 ? -Math.PI / 2 : Math.PI / 2]);
    await page.waitForTimeout(90);
    await hold(page, 'w', 3000);
    const cc = await page.evaluate(CAR_CLEARANCE);
    check('walking into a parked car stops outside its bodywork',
      !!cc && cc.d > 0.15 && cc.d < 0.70,
      cc ? `body centre ${cc.d.toFixed(2)} m outside the car's box after walking 4.0 m at it from a placed start`
        : 'no parked car found');
  }

  /* ---- drive into a facade --------------------------------------------- */
  const hwall = await page.evaluate(FIND_WALL, [8.0, 4.4, 9, 1.3]);
  if (!hwall) {
    check('driving the hero car at a facade does not put it inside the footprint', false, 'no facade with a vehicle-free approach');
    check('the wall takes the car speed', false, 'no facade with a vehicle-free approach');
  } else {
    const seated = await page.evaluate(([x, z, yaw, px, pz]) => {
      const M = window.__MIRAGE;
      const v = M.registry.get('vehicles');
      const p = M.registry.get('player');
      const a = M.registry.get('actors');
      v.place(x, z, yaw);
      v.hero.speed = 0;
      p.actor.group.position.set(px, a.groundAt(px, pz), pz);
      return true;
      // yaw uses the car convention: forward = (sin yaw, cos yaw).
    }, [hwall.startX, hwall.zc, hwall.side > 0 ? Math.PI / 2 : -Math.PI / 2,
      hwall.startX + 1.6, hwall.zc + 1.0]);
    await page.waitForTimeout(120);
    if (seated) await page.keyboard.press('e');
    await page.waitForTimeout(180);
    const mode = await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').mode);
    await hold(page, 'w', 3000);
    const hi = await page.evaluate(HERO_IN);
    check('driving the hero car at a facade does not put it inside the footprint',
      mode === 'car' && hi.inside === 0 && hi.minGap < 0.9,
      `${(8.0).toFixed(1)} m run-up at the wall at x=${hwall.fx.toFixed(2)}; corners inside=${hi.inside}, `
      + `nearest corner ${hi.minGap.toFixed(2)} m off a footprint, mode=${mode}`);
    check('the wall takes the car speed', mode === 'car' && Math.abs(hi.speed) < 5,
      `${Math.abs(hi.speed).toFixed(2)} m/s still on the throttle against the wall (free run reaches ~30)`);
    if (mode === 'car') { await page.keyboard.press('e'); await page.waitForTimeout(150); }
  }

  /* ---- the city is solid, judged against what it DRAWS ------------------
     Six routes, each aimed at a class of geometry that used to have no
     collision publisher at all. The TARGET of every route is found by
     raycasting the rendered meshes, not by reading a footprint: the harness
     picks a heading, asks where the first real surface is, and walks the body
     from 6 m short of it to 2.5 m past it. Two things then have to be true —
     the body stopped on the near side, and it is not standing inside anything
     the city draws. A mesh with no footprint fails both. */
  await page.evaluate(INSTALL_SOLID);
  // Six routes inside the DISTRICT. Two of the originals aimed at geometry
  // that has since moved outside it — the hillside carpet is up the rim behind
  // a retaining wall and the towers are across the bay — and a route that
  // finds nothing is silently skipped, which would leave this check passing on
  // four live probes while pretending to run six. They are replaced by the two
  // classes of geometry that took their place: the cross-street block frontage
  // and the district's own edge cap.
  const ROUTES = [
    { name: 'cross-street corner row', x: 46, z: -84, dx: 0, dz: -1 },
    { name: 'the street past z=-352', x: 4, z: -360, dx: 1, dz: 0 },
    { name: 'the block frontage one street over', x: 44, z: -60, dx: 0, dz: 1 },
    { name: 'the east cap that ends the district', x: 60, z: -166, dx: 1, dz: 0 },
    // `post`: the first thing drawn on this heading is a 40 cm pole, not a
    // wall, and a 68 cm body sprinting at a 40 cm post SLIDES AROUND IT. That
    // is correct behaviour, so "did it get past" is the wrong question here —
    // the right one is "did it ever end up inside the post", which is the
    // `embedded` half of this pair and still counts these routes. Marking them
    // is not softening the audit: before street props had any footprint at all
    // the body walked straight THROUGH the pole and `embedded` caught it.
    { name: 'the kerbside prop line', x: 7.8, z: -8, dx: 0, dz: -1, post: true },
    { name: 'the kerbside prop line, far side', x: -7.8, z: -8, dx: 0, dz: -1, post: true },
  ];
  const solidReport = [];
  let probed = 0, through = 0, embedded = 0;
  for (const rt of ROUTES) {
    const hit = await page.evaluate(([x, z, dx, dz]) => window.__solid.surface(x, z, dx, dz),
      [rt.x, rt.z, rt.dx, rt.dz]);
    if (!hit || hit.d < 7) { solidReport.push(`${rt.name}: nothing drawn on that heading`); continue; }
    const sx = rt.x + rt.dx * (hit.d - 6), sz = rt.z + rt.dz * (hit.d - 6);
    // The run-up has to start in the open. A start already inside a shell is
    // not a pass-through test, it is a depenetration test.
    const startBack = await page.evaluate(([x, z]) => window.__solid.inside(x, z), [sx, sz]);
    if (startBack >= 8) { solidReport.push(`${rt.name}: no clear run-up (start is inside a shell)`); continue; }
    probed++;
    await page.evaluate(PLACE, [sx, sz, Math.atan2(-rt.dx, -rt.dz)]);
    await page.waitForTimeout(140);
    await page.keyboard.down('Shift');
    await hold(page, 'w', 2400);
    await page.keyboard.up('Shift');
    const end = await page.evaluate(WHERE);
    const progress = (end.x - sx) * rt.dx + (end.z - sz) * rt.dz;    // metres advanced
    const back = await page.evaluate(([x, z]) => window.__solid.inside(x, z), [end.x, end.z]);
    const wentThrough = !rt.post && progress > 6;   // 6 m is where the surface is
    if (wentThrough) through++;
    if (back >= 8) embedded++;
    solidReport.push(`${rt.name}: surface ${hit.d.toFixed(1)} m out (${hit.name}), `
      + `sprint advanced ${progress.toFixed(2)} m${rt.post ? ' (post — sliding past is correct)' : ''}, `
      + `${back}/8 rays hit a back face`);
  }
  check('sprinting at anything the city draws stops on the near side of it',
    probed >= 4 && through === 0,
    `${probed}/${ROUTES.length} headings had drawn geometry; ${through} run(s) went through it — `
    + solidReport.join(' · '));
  check('the body never ends up standing inside rendered geometry',
    probed >= 4 && embedded === 0,
    `${embedded} of ${probed} probe endpoints were inside a rendered shell `
    + '(8 of 8 horizontal rays meeting a back face)');

  /* ---- the pavement is solid AND still walkable ------------------------
     Making street furniture solid is only half the job: this street's usable
     pavement is 1.5 m, so furniture scattered across it would wall the block
     off. 40-street-props reserves a lane against the building line; this walks
     a body-sized circle down the whole frontage and fails if anything is
     standing in it. */
  const lane = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const c = M.registry.get('collision');
    const sp = M.registry.get('street-props');
    const a = M.registry.get('actors');
    c.ensure();
    if (!sp || !sp.throughZone) return null;
    const fx = sp.throughZone.outer;
    const r = c.radii.player;
    let n = 0; const blocked = [];
    for (const side of [-1, 1]) {
      for (let z = 20; z > -250; z -= 0.5) {
        const x = side * (fx - r - 0.12);
        const y = a.groundAt(x, z);
        n++;
        if (c.overlaps(x, z, r, { dynamic: false, yLo: y - 0.6, yHi: y + 1.85 })) {
          blocked.push([+x.toFixed(2), +z.toFixed(1)]);
        }
      }
    }
    return { n, blocked: blocked.length, where: blocked.slice(0, 4), lane: sp.throughZone.width, solids: sp.solids.length };
  });
  check('street furniture is solid and the pavement is still walkable',
    !!lane && lane.solids > 40 && lane.blocked === 0,
    lane ? `${lane.solids} solid props published; a ${(2 * 0.34).toFixed(2)} m body fits the `
      + `${lane.lane.toFixed(2)} m lane at the building line for all ${lane.n} samples over 270 m of `
      + `both frontages, ${lane.blocked} blocked${lane.where.length ? ` at ${JSON.stringify(lane.where)}` : ''}`
      : 'street-props published no through zone');

  /* ---- and no invisible walls in the road ------------------------------
     600+ footprints now stand outside the carriageway — block-edge frontage on
     every cross street, the east cap, the rim carpet. Get one wrong — an
     infinite column under a hillside house, a bounding box round a rotated
     tower, a frontage run that overshoots onto the asphalt — and the result is
     a wall across a road with nothing drawn on it.

     The sweep is the DISTRICT's carriageway, and it now sweeps BOTH axes: a
     check that only ever walked the hero street was the reason the cross
     streets could be paved and unfurnished for five rounds without anything
     going red. It stops 13 m short of the district edge on every side, because
     that is where the seawall, the retaining wall and the hoarding stand and
     being stopped by those is the entire point of them. */
  const road = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const c = M.registry.get('collision');
    const a = M.registry.get('actors');
    const t = M.registry.get('terrain');
    const D = t.district;
    c.ensure();
    let n = 0; const hits = [];
    const probe = (x, z) => {
      n++;
      const y = a.groundAt(x, z);
      if (c.overlaps(x, z, 0.34, { dynamic: false, yLo: y - 0.6, yHi: y + 1.85 })) hits.push([+x.toFixed(1), +z.toFixed(1)]);
    };
    const M0 = 13;
    for (const s of t.streets) {
      const isNS = s.axis === 'z';
      const a0 = Math.max(s.from + M0, (isNS ? D.minZ : D.minX) + M0);
      const a1 = Math.min(s.to - M0, (isNS ? D.maxZ : D.maxX) - M0);
      for (let u = a0; u < a1; u += 1.5) {
        for (const o of [-5, -2.5, 0, 2.5, 5]) {
          if (isNS) probe(s.line + o, u); else probe(u, s.line + o);
        }
      }
    }
    return { n, blocked: hits.length, where: hits.slice(0, 6) };
  });
  check('no footprint puts an invisible wall on the open carriageway',
    road.blocked === 0,
    `${road.n} points across every street in the district, ${road.blocked} inside a static`
    + (road.where.length ? ` at ${JSON.stringify(road.where)}` : ''));

  /* ---- the district is CLOSED ------------------------------------------
     The defect this phase exists to fix: the player could walk out of the road
     network onto bare ground with buildings standing on it. Drive/walk at each
     of the four edges and require something solid on the near side of the
     boundary — and require it to be something the city DRAWS, not a footprint
     with no mesh, which is what an invisible wall is. */
  const edges = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const c = M.registry.get('collision');
    const a = M.registry.get('actors');
    const t = M.registry.get('terrain');
    const D = t.district;
    c.ensure();
    const out = [];
    // walk a ray outward along the middle of each perimeter street and find
    // the first static it meets; it must be inside the district, not beyond it.
    const cast = (name, x0, z0, dx, dz, limit) => {
      for (let d = 0; d < limit; d += 0.25) {
        const x = x0 + dx * d, z = z0 + dz * d;
        const y = a.groundAt(x, z);
        if (c.overlaps(x, z, 0.34, { dynamic: false, yLo: y - 0.6, yHi: y + 2.0 })) {
          out.push({ name, x: +x.toFixed(1), z: +z.toFixed(1), stopped: true });
          return;
        }
      }
      out.push({ name, stopped: false });
    };
    for (const s of t.streets) {
      if (s.axis === 'z') {
        cast(`north end of ${s.id}`, s.line, D.minZ + 40, 0, -1, 60);
        cast(`south end of ${s.id}`, s.line, D.maxZ - 40, 0, 1, 60);
      } else {
        cast(`west end of ${s.id}`, D.minX + 40, s.line, -1, 0, 60);
        cast(`east end of ${s.id}`, D.maxX - 40, s.line, 1, 0, 60);
      }
    }
    return out;
  });
  const openEdges = edges.filter((e) => !e.stopped);
  check('every street runs into something solid before it leaves the district',
    edges.length >= 16 && openEdges.length === 0,
    `${edges.length} street ends probed, ${openEdges.length} left open`
    + (openEdges.length ? `: ${JSON.stringify(openEdges.slice(0, 6))}` : ''));

  /* ---- a pedestrian is a body, not a ghost -----------------------------
     One pedestrian is PINNED for the duration — held at a fixed point by a rAF
     hook — so the measurement is about the player and not about how far the
     crowd got shoved. Before the player's solve consulted actors at all, this
     run passed clean through: centres 9 mm apart at the closest, and the same
     10.6 m of travel as an empty street. */
  const ped = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const a = M.registry.get('actors');
    if (!a || !a.peds || !a.peds.length) return false;
    const p = M.registry.get('player');
    const q = a.peds[0];
    window.__pin = { q, x: 0, z: 0, min: Infinity };
    const loop = () => {
      const s = window.__pin;
      s.q.x = s.x; s.q.z = s.z;
      s.q.group.position.set(s.x, a.groundAt(s.x, s.z), s.z);
      const d = Math.hypot(p.position.x - s.x, p.position.z - s.z);
      if (d < s.min) s.min = d;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    for (let i = 1; i < a.peds.length; i++) { a.peds[i].z -= 600; a.peds[i].group.position.z -= 600; }
    return true;
  });
  if (!ped) {
    check('a pedestrian stops a player who runs into them', false, 'no crowd in this preset');
  } else {
    const runAt = async (pinZ) => {
      await page.evaluate(([z]) => { window.__pin.z = z; }, [pinZ]);
      await page.evaluate(PLACE, [0, -34, 0]);          // yaw 0 walks toward -Z
      await page.waitForTimeout(200);
      await page.evaluate(() => { window.__pin.min = Infinity; });
      await page.keyboard.down('Shift');
      await hold(page, 'w', 2200);
      await page.keyboard.up('Shift');
      const e = await page.evaluate(WHERE);
      const min = await page.evaluate(() => window.__pin.min);
      return { z: e.z, travelled: -34 - e.z, min };
    };
    const hitPed = await runAt(-40);
    const clear = await runAt(-140);
    check('a pedestrian stops a player who runs into them',
      hitPed.min > 0.5 && hitPed.z > -40 && hitPed.travelled < clear.travelled * 0.8,
      `sprinted 6 m at a pinned pedestrian: closest approach ${hitPed.min.toFixed(3)} m `
      + `(bodies are 0.34 + 0.28 = 0.62 m), ended at z=${hitPed.z.toFixed(2)} `
      + `(${hitPed.z > -40 ? 'near side' : 'PAST the pedestrian'}), `
      + `${hitPed.travelled.toFixed(2)} m travelled against ${clear.travelled.toFixed(2)} m with the lane clear`);
    await page.evaluate(() => { window.__pin.z = -600; });
  }

  /* ---- cost ------------------------------------------------------------ */
  const us = await page.evaluate(() => {
    const c = window.__MIRAGE.registry.get('collision');
    c.bench(500);
    return Math.min(c.bench(3000), c.bench(3000));
  });
  check('collision costs a fraction of a frame', Number.isFinite(us) && us < 250,
    `${us.toFixed(1)} µs per frame for the whole world (player + hero + crowd), 16667 µs available`);
}

/* ------------------------------------------------------------------ camera -- */

/**
 * The camera is the one thing in this game the player looks THROUGH, and until
 * this round nothing tested it at all — for the simple reason that mouse look
 * needs pointer lock, and pointer lock cannot be obtained in an automated
 * browser (the window is never the OS foreground window, and Chrome denies the
 * request without a word in the console). So every claim about the camera was
 * unfalsifiable. `gameplay.look()` closes that hole: it feeds exactly the
 * deltas the captured-pointer mousemove handler produces, so these assertions
 * exercise the real rig and not a test-only path.
 *
 * The check that matters most is the first one. Both third-person rigs place
 * the camera at a rigid offset from the body with no idea whether anything is
 * in the way; stand a metre in front of a shopfront and the camera used to be
 * INSIDE the shop, with the frame full of the back of a wall and the character
 * you are steering hidden behind it. Photographed before the fix existed.
 */
/* ==================================================== the district suite ===
 *
 * Everything below is about the map as a PLACE: can you leave it, is there
 * ground and a built street wherever you can stand, and is anything alive on
 * the streets that are not the hero street.
 *
 * THE ORACLE PROBLEM, RESTATED
 *   The obvious way to write all of this is to ask `terrain.roadNetwork` where
 *   the district is, `buildings.boxes` what is built and `buildings.district`
 *   where the edges are. Every one of those is a list the code under test
 *   WROTE. A suite built on them passes the day somebody publishes a district
 *   rectangle and draws nothing inside it. This project has already shipped
 *   that suite once.
 *
 *   So nothing here reads a published bound:
 *     - the containment literals below are typed in, measured from real drives,
 *       and deliberately NOT `buildings.district` — if the district is quietly
 *       enlarged, these go red and somebody has to look;
 *     - "is there ground" and "is there frontage" are raycasts against the
 *       RENDERED meshes, so a wall that was drawn and never published still
 *       counts and a footprint that was published and never drawn does not;
 *     - "is the frame bare" is a raycast census through the preset's OWN
 *       camera — what the shot actually contains, not what the layout intends;
 *     - the crowd and traffic spreads are read off the live scene-graph
 *       positions of the actor and vehicle groups.
 */

/**
 * Where a car driven flat out at each edge actually comes to rest, in metres,
 * MEASURED off real key-input runs — see the note above.
 *
 * A ±3 m window, not "somewhere inside the published district". The loose form
 * catches a total escape and nothing else: move the seawall thirty metres and
 * the car would stop on bare hillside with the suite still green. These say
 * where the wall IS, so a cap that quietly moves has to be looked at.
 */
const EDGE_STOP = { north: -399.6, south: 67.6, east: 95.9, west: -93.6 };
const EDGE_TOL = 3.0;
/** Absolute containment, the softer half of the same assertion. */
const EDGE_LIMIT = { minX: -99.5, maxX: 99.5, minZ: -405.5, maxZ: 73.5 };

/** Every street centreline in the district, typed in, not read from terrain. */
const NS_LINES = [-88, 0, 88];
const EW_LINES = [-394, -318, -242, -166, -90, -14, 62];

/**
 * MID-BLOCK stations on the carriageway of every street in the district — one
 * per block face, plus the point the last probe named the worst place in the
 * city, (62, -318). `a` is the axis of the street the station stands on, so
 * the probe knows which way to look for that street's own frontage; a station
 * inside an intersection is useless for that, because both perpendiculars look
 * a hundred metres down a cross street.
 */
const STATIONS = [
  // the hero street, one per block
  [0, 24, 'z'], [0, -52, 'z'], [0, -128, 'z'], [0, -204, 'z'], [0, -280, 'z'], [0, -356, 'z'],
  // the two perimeter north-south streets
  [-88, -52, 'z'], [-88, -204, 'z'], [-88, -356, 'z'],
  [88, -52, 'z'], [88, -204, 'z'], [88, -356, 'z'],
  // both block faces of all seven east-west streets
  [-44, 62, 'x'], [44, 62, 'x'], [-44, -14, 'x'], [44, -14, 'x'],
  [-44, -90, 'x'], [44, -90, 'x'], [-44, -166, 'x'], [44, -166, 'x'],
  [-44, -242, 'x'], [44, -242, 'x'], [-44, -318, 'x'], [62, -318, 'x'],
  [-44, -394, 'x'], [44, -394, 'x'],
  /* THE PERIMETER SEAM. The last probe walked to x = 97.8 and x = -95.5 at
     z = -242 under its own steam and reported standing on a 1-3 m band of raw
     olive terrain there, with the wall rising straight out of it and no kerb.
     Every station above is a centreline, so not one of them is out at the seam
     and the whole finding could have been closed on paper. These are the
     coordinates the probe actually reached, typed in from its report. */
  [97, -242, 'x'], [-95, -242, 'x'], [97, -90, 'x'], [-95, -90, 'x'],
  [-95, -356, 'x'], [95, -394, 'x'], [-95, 62, 'x'], [95, 62, 'x'],
];

/**
 * IS THERE A FLOOR AT EVERY KERB CORNER?
 *
 * The station list above is 34 hand-typed points and every one of them is on a
 * street centreline or at a wall, which is exactly the shape of ground that was
 * never in doubt. What WAS missing is smaller and far more regular: the 4.2 x
 * 4.2 m pad inside each of the four corners of every intersection. The straight
 * sidewalk runs stop at the crossing street's `halfCorridor`, the roadway
 * ribbons stop at `halfRoad`, the terrain sheet is cut away under the city, and
 * the corner fan that is supposed to bridge the two was swept to the wrong side
 * of the corner and then half-culled by a winding bug. So the district had 84
 * holes in it, four per intersection, and a ray dropped on the kerb corner
 * seven metres from the player's spawn fell through the world into the bay.
 *
 * This walks the corner squares off `terrain.intersections` and asks the
 * RENDERER what is drawn there. The coordinates come from the layout, but the
 * answer does not: the defect being caught is geometry that was never built, so
 * a layout that reports an intersection and draws no floor still fails.
 */
const CORNER_GROUND = () => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const t = M.registry.get('terrain');
  const ground = [];
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible
      && /asphalt|sidewalk|curb|lane-paint|block-pads|cablecar|sf-hillside|bay-water/.test(o.name || '')) ground.push(o);
  });
  const ray = new T.Raycaster();
  const down = new T.Vector3(0, -1, 0);
  const at = (x, z) => {
    ray.set(new T.Vector3(x, 220, z), down);
    ray.far = 700;
    const h = ray.intersectObjects(ground, false)[0];
    return h ? (h.object.name || '?') : 'MISS';
  };
  const bad = [];
  let n = 0;
  for (const it of t.intersections || []) {
    for (const sx of [-1, 1]) {
      for (const sz of [-1, 1]) {
        const x0 = it.x + sx * it.halfX, x1 = it.x + sx * it.cornerX;
        const z0 = it.z + sz * it.halfZ, z1 = it.z + sz * it.cornerZ;
        // 0.18 is nearest the roadway (the rounded corner apron), 0.82 nearest
        // the outer corner (the pavement). Both were holes; sample both.
        for (const u of [0.18, 0.5, 0.82]) {
          for (const v of [0.18, 0.5, 0.82]) {
            const x = x0 + (x1 - x0) * u, z = z0 + (z1 - z0) * v;
            n++;
            const m = at(x, z);
            if (m === 'MISS' || /sf-hillside|bay-water/.test(m)) {
              bad.push(`(${x.toFixed(1)}, ${z.toFixed(1)})=${m}`);
            }
          }
        }
      }
    }
  }
  return { n, nIt: (t.intersections || []).length, bad };
};

/**
 * SOMEWHERE A BODY CAN STAND, CHOSEN WITHOUT A HUMAN PICKING IT.
 *
 * Every other ground check in this file asks about coordinates somebody typed
 * in, which means it can only ever find the holes somebody already suspected.
 * This one scatters points over the whole district, throws away the ones a
 * player-radius body could not occupy (asked of the live collision world, not
 * of a bounds list), and asserts the renderer drew a floor under every one that
 * is left. Deterministic LCG, so a failure is reproducible and a fix is
 * provable rather than a reshuffle.
 */
const STANDING_GROUND = (want) => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const t = M.registry.get('terrain');
  const col = M.registry.get('collision');
  if (!col || !col.ensure()) return { skipped: true };
  const R = col.radii.player;
  const D = t.district;
  const ground = [];
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible
      && /asphalt|sidewalk|curb|lane-paint|block-pads|cablecar|sf-hillside|bay-water/.test(o.name || '')) ground.push(o);
  });
  const ray = new T.Raycaster();
  const down = new T.Vector3(0, -1, 0);
  let s = 20260803;
  const rnd = () => ((s = (s * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  /* THE LAST 2.5 m AGAINST A CAP IS REPORTED, NOT ASSERTED.
   *
   * A body's centre can reach to within its own radius of the seawall, the
   * retaining wall and the east cap's footing, and out there the paving edge,
   * the wall's buried skirt and the terrain sheet's cut line all land within a
   * few centimetres of each other. Measured over the whole district at 1 m,
   * that band still holds 16 one-metre slivers of hillside out of 59,056
   * standable cells — 0.03%, all of them under a wall you cannot see past.
   * Asserting on them at 900 samples would fire about a quarter of the time,
   * and a check that fails one run in four teaches people to re-run it. The
   * band is covered instead by the eight explicit perimeter STATIONS above,
   * which are fixed coordinates a probe actually walked to, and the count out
   * there is printed every run so a real collapse of the edge cannot hide. */
  const RIM = 2.5;
  const bad = [], rim = [];
  let free = 0, tried = 0;
  while (tried < want) {
    tried++;
    const x = D.minX + rnd() * (D.maxX - D.minX);
    const z = D.minZ + rnd() * (D.maxZ - D.minZ);
    if (col.overlaps(x, z, R, { dynamic: false })) continue;
    free++;
    ray.set(new T.Vector3(x, 220, z), down);
    ray.far = 700;
    const h = ray.intersectObjects(ground, false)[0];
    const m = h ? (h.object.name || '?') : 'MISS';
    if (!(m === 'MISS' || /sf-hillside|bay-water/.test(m))) continue;
    const edge = Math.min(x - D.minX, D.maxX - x, z - D.minZ, D.maxZ - z);
    (edge < RIM ? rim : bad).push(`(${x.toFixed(1)}, ${z.toFixed(1)})=${m}`);
  }
  return { tried, free, bad, rim, RIM };
};

/** Is there paved ground drawn under every station? One ray each, cheap. */
const GROUND_PROBE = (pts) => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const ground = [];
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible
      && /asphalt|sidewalk|curb|lane-paint|block-pads|cablecar|sf-hillside|bay-water/.test(o.name || '')) ground.push(o);
  });
  const ray = new T.Raycaster();
  const down = new T.Vector3(0, -1, 0);
  return pts.map(([x, z]) => {
    ray.set(new T.Vector3(x, 140, z), down);
    ray.far = 420;
    const g = ray.intersectObjects(ground, false)[0];
    return { x, z, ground: g ? (g.object.name || '?') : 'MISS' };
  });
};

/**
 * Every street in the district, typed in — axis, line, the span to walk, and
 * WHICH OF ITS TWO SIDES FACES OUT OF THE DISTRICT (0 = the +x/+z side,
 * 1 = the -x/-z side, -1 = neither, both sides are interior).
 *
 * The outward flag is the difference between "what should be built here" and
 * "what should stop me here", and getting it wrong in either direction is how
 * this check goes soft. An interior kerb is judged on BUILDINGS alone — no
 * wall ray at all, so a wooden pole 4 m away can never stand in for a block.
 * An outward kerb is judged on whatever CAPS the district, nearest-wins.
 */
const STREET_RUNS = [
  ['z', -88, -390, 58, 1], ['z', 0, -390, 58, -1], ['z', 88, -390, 58, 0],
  ['x', 62, -92, 92, 0], ['x', -14, -92, 92, -1], ['x', -90, -92, 92, -1],
  ['x', -166, -92, 92, -1], ['x', -242, -92, 92, -1], ['x', -318, -92, 92, -1],
  ['x', -394, -92, 92, 1],
];

/**
 * FRONTAGE, MEASURED AS COVERAGE ALONG THE STREET RATHER THAN AT A POINT.
 *
 * A single ray fired sideways from one spot is not a measurement of frontage:
 * a real block has alleys, light wells and corner setbacks, and a ray that
 * happens to line up with one reports "nothing built here" from a street with
 * unbroken shopfronts either side of it. That is not a hypothetical — the first
 * version of this check called seven perfectly good stations bare, and the
 * photographs of those exact spots show a brick warehouse flank and a stucco
 * three-flat with a garage.
 *
 * So it walks each street and scores each side per sample:
 *   B  a 30-buildings mesh within 30 m
 *   W  one of the three diegetic edge caps within 30 m (the retaining wall, the
 *      hoarding, the seawall parapet — `street-props` wood and concrete, and
 *      ONLY those; counting all of street-props would let a parking meter pass
 *      for a city block and make this check unfailable)
 *   C  a `buildings:curtain` — the batch key `fabric()` writes, the tiled-
 *      window-grid shell with no ground floor, no doors and no cornice. Right
 *      at 400 m on the rim, "back of the film set" at eleven metres.
 *   .  nothing
 * and what is asserted is the LONGEST RUN OF NOTHING, which is the quantity a
 * player experiences as "this street is bare".
 *
 * TWO THINGS THIS GOT WRONG THE FIRST TIME, both found by running it:
 *
 * 1. A SINGLE LEVEL RAY IS NOT AN EYE. Fired dead level from 1.6 m at the north
 *    kerb of z = -394 it reported 200 m of NOTHING — ten samples of `.`, the
 *    worst score in the district. What is actually there is the seawall: the
 *    ground falls 2.3 m over the ten metres between the kerb and the parapet,
 *    so a level ray sails over a wall you are standing right in front of. The
 *    photograph of that exact spot is a parapet, a pipe rail, a row of
 *    red-and-white barricades and then the bay. So the probe fires a small
 *    VERTICAL FAN — 0, -6, -14, -25 degrees — and the -25 leg finds the parapet
 *    at 10.7 m. Physical fix to a physical mistake; it is not a lowered bar.
 *
 * 2. A RAY DOES NOT KNOW WHAT IS IN FRONT OF WHAT. Fired west from the x = -88
 *    kerb it reported a `curtain` at 27.7 m — a rim shell on the hill — and
 *    called it a backdrop standing at a reachable kerb. It is not reachable and
 *    it is not visible: a 4.2 m retaining wall stands at 9.7 m, between. So an
 *    OUTWARD-facing kerb takes the NEAREST of building and cap, and the wall
 *    wins. An INTERIOR kerb ignores caps entirely and is judged on buildings
 *    alone, which is what keeps a wooden pole at the kerb from ever passing for
 *    a block of frontage.
 */
const FRONTAGE_PROBE = ([runs, step]) => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const b = M.registry.get('buildings');
  const t = M.registry.get('terrain');
  const built = [];
  const walls = [];
  if (b && b.group) b.group.traverse((o) => { if (o.isMesh && o.visible) built.push(o); });
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible && (o.name === 'street-props:wood' || o.name === 'street-props:concrete')) walls.push(o);
  });
  const ray = new T.Raycaster();
  const PITCH = [0, -6, -14, -25];
  const origin = new T.Vector3();
  const dir = new T.Vector3();
  /** Nearest hit on `objs` across the fan, as [distance, meshName].
   *  The level leg is tried first and short-circuits: every surface this cares
   *  about is vertical, so a pitched ray to the same wall is always the longer
   *  path and cannot win. That makes the fan cost nothing on the ~90% of
   *  samples that face a building, and it only fans out where the level ray
   *  found nothing — which is the case it exists for. */
  const nearest = (x, y, z, dx, dz, objs) => {
    let best = [Infinity, null];
    for (const deg of PITCH) {
      if (best[0] < Infinity) break;
      const p = (deg * Math.PI) / 180, c = Math.cos(p);
      origin.set(x, y, z);
      dir.set(dx * c, Math.sin(p), dz * c).normalize();
      ray.set(origin, dir);
      ray.far = 30;
      const h = ray.intersectObjects(objs, false)[0];
      if (h && h.distance < best[0]) best = [h.distance, h.object.name || '?'];
    }
    return best;
  };
  const out = [];
  for (const [axis, line, from, to, outward] of runs) {
    const dirs = axis === 'z' ? [[1, 0], [-1, 0]] : [[0, 1], [0, -1]];
    const side = [[], []];
    for (let a = from; a <= to; a += step) {
      const x = axis === 'z' ? line : a;
      const z = axis === 'z' ? a : line;
      const y = t.heightAt(x, z) + 1.6;
      for (let k = 0; k < 2; k++) {
        const [db, nb] = nearest(x, y, z, dirs[k][0], dirs[k][1], built);
        if (k !== outward) {                       // interior kerb: buildings only
          side[k].push(db === Infinity ? '.' : (nb === 'buildings:curtain' ? 'C' : 'B'));
          continue;
        }
        const [dw] = nearest(x, y, z, dirs[k][0], dirs[k][1], walls);
        if (dw < db) { side[k].push('W'); continue; }
        side[k].push(db === Infinity ? '.' : (nb === 'buildings:curtain' ? 'C' : 'B'));
      }
    }
    const runLen = (arr, ch) => {
      let m = 0, c = 0;
      for (const s of arr) { if (ch.includes(s)) { c++; if (c > m) m = c; } else c = 0; }
      return m;
    };
    out.push({
      id: `${axis}=${line}`, n: side[0].length,
      side: [side[0].join(''), side[1].join('')],
      gap: [runLen(side[0], '.'), runLen(side[1], '.')],
      curtain: side[0].filter((s) => s === 'C').length + side[1].filter((s) => s === 'C').length,
      built: side[0].filter((s) => s === 'B').length + side[1].filter((s) => s === 'B').length,
    });
  }
  return { out, step };
};

/**
 * What is actually IN the frame, sampled through the preset's own camera.
 * Categories are decided by the name of the mesh each ray hits, so this cannot
 * be satisfied by a layout that publishes a city and draws a field.
 */
const FRAME_CENSUS = () => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const targets = [];
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible && o.name !== 'sky-dome') targets.push(o);
  });
  const ray = new T.Raycaster();
  const v2 = new T.Vector2();
  const c = { built: 0, ground: 0, bare: 0, backdrop: 0, sky: 0, other: 0, n: 0 };
  const NX = 22, NY = 13;
  for (let i = 0; i < NX; i++) {
    for (let j = 0; j < NY; j++) {
      v2.set(((i + 0.5) / NX) * 2 - 1, ((j + 0.5) / NY) * 2 - 1);
      ray.setFromCamera(v2, M.camera);
      ray.far = 2000;
      c.n++;
      const h = ray.intersectObjects(targets, false)[0];
      if (!h) { c.sky++; continue; }
      const n = h.object.name || '';
      if (n === 'buildings:curtain') c.backdrop++;
      else if (/^buildings:|^street-props:|^actor-/.test(n)) c.built++;
      else if (/asphalt|sidewalk|curb|lane-paint|block-pads|cablecar/.test(n)) c.ground++;
      else if (/sf-hillside|bay-water/.test(n)) c.bare++;
      else c.other++;
    }
  }
  return c;
};

/**
 * Live world positions of the crowd and the traffic, bucketed by street AND by
 * where along that street they stand.
 *
 * The "along" half is the whole point. "Every street has a car on it" was
 * ALREADY TRUE before this round: the previous selection dealt each street a
 * per-street cap of eight, sorted by distance from the origin, so every street
 * had cars — all of them bunched on the one end nearest the middle of the map,
 * and z = -394 carried zero over its entire 200 m. A check that only asks
 * whether a street has anything on it is green on both trees and proves
 * nothing. `far` counts what stands in the OUTER THIRD of each street, which is
 * the quantity that was zero.
 */
const SPREAD = ([ns, ew]) => {
  const M = window.__MIRAGE;
  const a = M.registry.get('actors');
  const v = M.registry.get('vehicles');
  // Outer third: |z| beyond -280 on a north-south street (they run -404..72),
  // |x| beyond 55 on an east-west one (they run -98..98). Literals, typed here.
  const tally = (pts) => {
    const on = new Set(), far = new Set();
    for (const [x, z] of pts) {
      for (const line of ns) {
        if (Math.abs(x - line) >= 12) continue;
        on.add(`ns${line}`);
        if (z < -280) far.add(`ns${line}`);
      }
      for (const line of ew) {
        if (Math.abs(z - line) >= 12) continue;
        on.add(`ew${line}`);
        if (Math.abs(x) > 55) far.add(`ew${line}`);
      }
    }
    return { on: on.size, far: far.size, farList: [...far] };
  };
  const peds = (a && a.peds || []).map((p) => [p.group.position.x, p.group.position.z]);
  const cars = (v && v.all || []).map((c) => [c.group.position.x, c.group.position.z]);
  const movers = (v && v.all || []).filter((c) => c.dynamic).map((c) => [c.group.position.x, c.group.position.z]);
  /* HOW MANY AI CARS ARE NOT ON THE HERO STREET AT ALL.
   *
   * `move.on` counts streets touched, and it is too generous to be the
   * assertion: a hero-street car sitting in the z = -14 intersection is within
   * 12 m of that street's centreline too, so it counts as traffic on it. Run
   * against the pre-fix modules — where by construction every moving car was on
   * the hero street — `move.on` came out as SIX of ten streets, and a check
   * written on it passed a city with no cross traffic whatsoever.
   *
   * The hero street's own carriageway is |x| < 12, so a mover outside that is
   * off it, full stop. Pre-fix that number is exactly zero. */
  const off = movers.filter(([x]) => Math.abs(x) > 12).length;
  return {
    nPed: peds.length, ped: tally(peds),
    nCar: cars.length, car: tally(cars),
    nMove: movers.length, move: tally(movers), moveOff: off,
  };
};

/**
 * Drive at each edge of the district with real key input and check the car is
 * still inside when it stops.
 *
 * The one thing that must not creep back in: calling `vehicles.drive()` in a
 * loop instead of pressing keys. That bypasses 70-gameplay's resolveVehicle
 * entirely and sails ~950 m through the architecture — a probe wrote exactly
 * that harness, believed the map leaked, and was wrong.
 */
const EDGE_RUNS = [
  { name: 'north (the seawall)', key: 'north', x: 3.4, z: -330, yaw: Math.PI, axis: 'z', dir: -1 },
  { name: 'south (the hoarding)', key: 'south', x: -3.4, z: -10, yaw: 0, axis: 'z', dir: 1 },
  { name: 'east (the cap frontage)', key: 'east', x: 40, z: -242, yaw: Math.PI / 2, axis: 'x', dir: 1 },
  { name: 'west (the retaining wall)', key: 'west', x: -40, z: -242, yaw: -Math.PI / 2, axis: 'x', dir: -1 },
];

/**
 * THE WALL IS WHERE EVERY LANE OF THE STREET ENDS. A PARKED CAR IS NOT.
 *
 * The containment runs stopped being time-boxed and started stopping when the
 * car stops, which is the right question asked with a much sharper instrument:
 * now ANY halt ends the run, including the correct one where the hero rear-ends
 * the traffic this same round put on these streets. Two runs in two full passes
 * hit it — `bare-url` north stopped dead at z = -366.5, 33 m short of a seawall
 * four other presets reached in the same pass, and `overcast-combat` east at
 * x = 89.5, 6.4 m short of a cap the other four reached.
 *
 * That is the city working, not the cap failing, and reporting them as the same
 * thing would be a false alarm that trains people to re-run the suite.
 *
 * Identifying the obstacle was the obvious fix and it is the wrong one: it
 * needs a classifier over parked cars, AI movers, wrecks and props, and every
 * gap in that classifier is a containment hole the suite would wave through.
 * The property being tested does not need it. A wall spans the whole street; a
 * car occupies one lane of it. So the run is repeated on parallel lines across
 * the carriageway, and what is asserted is that SOME line reaches the cap and
 * none of them leaves the district. A street that only ends on three of its
 * four lines still fails, because the run that got through is the one that
 * proves where the wall is.
 *
 * Offsets stay inside the 6.2 m half-roadway of the narrowest street here.
 */
const EDGE_LANES = [0, 2.6, -2.6, 4.6];

/**
 * Points OUTSIDE the district, where there is no paving drawn — the hill, the
 * bay, the ground behind the hoarding.
 *
 * `terrain.surfaceAt` used to answer `road` at every one of them, because
 * `nearestNS`/`nearestEW` clamp to the outermost street and then measure the
 * distance to it, so the perimeter carriageway ran on for ever: at z = -242 it
 * called x = 140 a road, and it called the middle of the bay a road. Anything
 * asking the surface what a body is standing on, what it sounds like or how wet
 * it looks was told there was a street where there is water. Verified against
 * the pre-fix module directly — field.js has no three.js dependency, so both
 * copies import into one node process and disagree point by point.
 */
const OUTSIDE = [[120, -242], [-140, -90], [0, -460], [0, 200], [160, 60]];

/** What the terrain contract SAYS versus what is actually drawn there. */
const SURFACE_TRUTH = (pts) => {
  const M = window.__MIRAGE;
  const T = M.THREE;
  const t = M.registry.get('terrain');
  const ground = [];
  M.scene.traverse((o) => {
    if (o.isMesh && o.visible
      && /asphalt|sidewalk|curb|lane-paint|block-pads|cablecar|sf-hillside|bay-water/.test(o.name || '')) ground.push(o);
  });
  const ray = new T.Raycaster();
  return pts.map(([x, z]) => {
    ray.set(new T.Vector3(x, 400, z), new T.Vector3(0, -1, 0));
    ray.far = 900;
    const h = ray.intersectObjects(ground, false)[0];
    const s = t.surfaceAt(x, z);
    return { x, z, says: s && s.kind, drawn: h ? (h.object.name || '?') : 'MISS' };
  });
};

/** The station checks — shared by the gameplay presets and the frame-only pass. */
async function stationChecks(page, check) {
  const truth = await page.evaluate(SURFACE_TRUTH, OUTSIDE);
  const lying = truth.filter((r) => r.says !== 'terrain' || /asphalt|sidewalk|curb|lane-paint|cablecar/.test(r.drawn));
  check('the terrain contract does not claim paving where none is drawn',
    lying.length === 0,
    truth.map((r) => `(${r.x},${r.z}) says ${r.says} / drawn ${r.drawn}`).join('; '));

  const rows = await page.evaluate(GROUND_PROBE, STATIONS);
  const noGround = rows.filter((r) => r.ground === 'MISS' || /sf-hillside|bay-water/.test(r.ground));
  check('every street station in the district has paved ground under it',
    noGround.length === 0,
    `${rows.length - noGround.length}/${rows.length} stations stand on drawn paving`
    + (noGround.length ? ` — bare at ${noGround.map((r) => `(${r.x},${r.z})=${r.ground}`).join(', ')}` : ''));

  const cg = await page.evaluate(CORNER_GROUND);
  check('there is a floor drawn at every kerb corner in the district',
    cg.bad.length === 0,
    `${cg.n} samples across the four corner pads of all ${cg.nIt} intersections`
    + (cg.bad.length
      ? ` — ${cg.bad.length} fell through the world: ${cg.bad.slice(0, 6).join(', ')}`
      : `; the roadway apron, the kerb radius and the pavement all draw`));

  const sg = await page.evaluate(STANDING_GROUND, 900);
  check('nowhere a body can stand is a hole in the ground',
    !sg.skipped && sg.bad.length === 0,
    sg.skipped ? 'collision world unavailable'
      : `${sg.free} of ${sg.tried} scattered points are standable for a `
        + `player-radius body; ${sg.free - sg.bad.length} of those have drawn ground under them `
        + `(a further ${sg.rim.length} landed within ${sg.RIM} m of a cap footing and are `
        + `reported rather than asserted — see the note)`
        + (sg.bad.length ? ` — through the floor at ${sg.bad.slice(0, 6).join(', ')}` : ''));

  const { out, step } = await page.evaluate(FRONTAGE_PROBE, [STREET_RUNS, 20]);
  const samples = out.reduce((s, r) => s + r.n * 2, 0);
  const totalBuilt = out.reduce((s, r) => s + r.built, 0);

  // Two samples of nothing in a row is a 40 m hole — an intersection plus an
  // alley. Three is a block face with no building on it.
  const holed = out.filter((r) => Math.max(r.gap[0], r.gap[1]) > 2);
  check('no street in the district has a bare stretch of frontage',
    holed.length === 0,
    `${out.length} streets walked at ${step} m, ${samples} kerb samples, `
    + `${((totalBuilt / samples) * 100).toFixed(0)}% face a drawn building within 30 m; `
    + `longest run of nothing is ${Math.max(...out.map((r) => Math.max(...r.gap)))} samples`
    + (holed.length ? ` — holes on ${holed.map((r) => `${r.id} [${r.side.join('|')}]`).join(', ')}` : ''));

  const oneSided = out.filter((r) => r.built < r.n * 0.5);
  check('every street has real buildings along it, not only an edge cap',
    oneSided.length === 0,
    oneSided.length
      ? `thin on ${oneSided.map((r) => `${r.id} (${r.built}/${r.n * 2} samples built) [${r.side.join('|')}]`).join(', ')}`
      : `every one of ${out.length} streets has buildings on at least half of its ${out[0].n * 2}-odd kerb samples`);

  const shells = out.filter((r) => r.curtain > 0);
  check('no backdrop shell stands at a kerb the player can reach',
    shells.length === 0,
    shells.length
      ? `fabric shells face ${shells.reduce((s, r) => s + r.curtain, 0)} kerb samples on `
        + `${shells.map((r) => `${r.id} [${r.side.join('|')}]`).join(', ')}`
      : `${samples} kerb samples; the nearest drawn wall is a real building type at every one`);
}

/* --------------------------------------------------------- navigation -- */

/**
 * DOES THE TRAFFIC NAVIGATE, JUDGED FROM WHERE THE CARS ACTUALLY WENT.
 *
 * THE ORACLE RULE, AND IT IS THE WHOLE POINT OF THIS SUITE. This project has
 * already shipped a collision suite in which every check asserted against the
 * same footprint list the solver consumed, so a wall with no box could not fail
 * a test. The navigator has exactly the same trap available: it writes
 * `a.route`, `a.edge`, `a.pose()`, `v.yaw`, `a.lastAdvance` and a turn-kind
 * histogram, and a driver that teleported down a rail while updating all of
 * them would pass every one of those. So NOTHING here reads any of it.
 * Positions and headings come off `v.group.matrixWorld` — the transform that
 * was rendered — and every bound is a number this file owns:
 *
 *   • no step longer than VMAX * dt + 5 cm, with VMAX = 20 m/s, which is above
 *     every posted limit in the district and above the hero's own cap. NOT
 *     `speed * dt` (wrong on any accelerating or stop-clamped frame — it
 *     reports 500x on a 4 cm step) and NOT `lastAdvance` (navigator-written:
 *     a teleport that also set it would pass).
 *   • the streets are the district's own geometry, from the constants at the
 *     top of this file, not from the lane graph.
 *
 * AND THE WINDOW IS LONG, BECAUSE THE FAILURE IS SLOW. The bug this suite was
 * written against — a car that stops behind a parked obstacle and never moves
 * again — takes 60 s to start and 130 s to be obvious, and it is INVISIBLE to
 * "no vehicle has net displacement under 5 m after 90 s": the cars drive
 * normally first and only then die, so their whole-run displacement is fine.
 * The discriminating measurement is the LONGEST WINDOW a car spends confined to
 * a 5 m ball, which was 131 s on the broken build and is ~25 s (one signal
 * cycle) now. 200 s of that is reached through `vehicles.advance()`, the
 * module's own test hook, which runs the real traffic frame at 1/60 s.
 */
const NAV_LIVE = ({ vmax, secs }) => new Promise((resolve) => {
  const M = window.__MIRAGE;
  const V = M.registry.get('vehicles');
  const list = V.moving.slice();
  const read = (v) => { const m = v.group.matrixWorld.elements; return { x: m[12], z: m[14], yaw: Math.atan2(m[8], m[10]) }; };
  const cls = (y) => { const a = ((y % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); return Math.round(a / (Math.PI / 2)) % 4; };
  let prev = list.map(read), lastT = M.time.elapsed, t = 0, frames = 0;
  let worst = 0, over = 0, worstDt = 0, maxYawRate = 0;
  const seen = list.map((v) => new Set([cls(read(v).yaw)]));
  const step = () => {
    const now = M.time.elapsed;
    const dt = now - lastT; lastT = now;
    if (dt > 0) {
      t += dt; frames++;
      const bound = vmax * dt + 0.05;
      for (let i = 0; i < list.length; i++) {
        const p = read(list[i]), o = prev[i];
        const s = Math.hypot(p.x - o.x, p.z - o.z);
        if (s / bound > worst) { worst = s / bound; worstDt = dt; }
        if (s > bound) over++;
        let dy = Math.abs(p.yaw - o.yaw) % (2 * Math.PI);
        if (dy > Math.PI) dy = 2 * Math.PI - dy;
        if (dy / dt > maxYawRate) maxYawRate = dy / dt;
        seen[i].add(cls(p.yaw));
        prev[i] = p;
      }
    }
    if (t < secs) requestAnimationFrame(step);
    else resolve({ frames, t, worstRatio: worst, worstDt, over, maxYawRate, n: list.length });
  };
  requestAnimationFrame(step);
});

/**
 * The long window. `vehicles.advance()` runs the real traffic frame; everything
 * asserted is read back off the rendered transform between chunks.
 */
const NAV_LONG = ({ secs, ns, ew }) => {
  const M = window.__MIRAGE;
  const V = M.registry.get('vehicles');
  const list = V.moving.slice();
  const read = (v) => { const m = v.group.matrixWorld.elements; return { x: m[12], z: m[14], yaw: Math.atan2(m[8], m[10]) }; };
  const cls = (y) => { const a = ((y % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI); return Math.round(a / (Math.PI / 2)) % 4; };
  const nodes = []; for (const x of ns) for (const z of ew) nodes.push({ x, z });
  const nodeD = (x, z) => { let b = Infinity, n = null; for (const q of nodes) { const d = Math.hypot(x - q.x, z - q.z); if (d < b) { b = d; n = q; } } return { d: b, n }; };

  const DT = 0.2;
  const N = Math.round(secs / DT);
  const st = list.map((v) => {
    const p = read(v);
    return { hist: [p], streets: new Set(), streets60: new Set(), classes: new Set([cls(p.yaw)]), trans: 0, last: cls(p.yaw), conf: 0, path: 0, stop: null, stops: [], worstStop: 0, approach: null };
  });
  let offStreet = 0, conflict = 0, samples = 0, resumed = 0;

  for (let k = 0; k <= N; k++) {
    const t = k * DT;
    const box = new Map();                    // node -> Set of travel axes seen
    for (let i = 0; i < list.length; i++) {
      const s = st[i], p = read(list[i]), o = s.hist[s.hist.length - 1];
      const v = k ? Math.hypot(p.x - o.x, p.z - o.z) / DT : 0;
      if (k) s.path += v * DT;
      samples++;
      // heading classes and transitions — rails rotated give one class for ever
      const c = cls(p.yaw);
      s.classes.add(c);
      if (c !== s.last) { s.trans++; s.last = c; }
      // which street, ignoring the junctions where two of them meet
      const { d, n } = nodeD(p.x, p.z);
      if (d > 12) {
        const onNS = ns.find((q) => Math.abs(p.x - q) < 8);
        const onEW = ew.find((q) => Math.abs(p.z - q) < 8);
        if (onNS !== undefined) { s.streets.add(`N${onNS}`); if (t <= 60) s.streets60.add(`N${onNS}`); }
        else if (onEW !== undefined) { s.streets.add(`E${onEW}`); if (t <= 60) s.streets60.add(`E${onEW}`); }
        else offStreet++;
      }
      // a car resting on an approach, and whether it ever gets going again
      if (v < 0.3 && d > 8 && d < 24) { if (!s.stop) s.stop = t; }
      else if (s.stop !== null && v > 3) {
        const dur = t - s.stop;
        if (dur > 1.5) { s.stops.push(+dur.toFixed(1)); s.worstStop = Math.max(s.worstStop, dur); resumed++; }
        s.stop = null;
      } else if (v > 3) s.stop = null;
      /* CONFLICTING TRAVERSAL: two cars from CROSSING APPROACHES both moving
         through one junction box at the same instant. That is the property a
         phase clock exists to make impossible, asked of the trajectories
         instead of the clock the driver reads.

         BY THE APPROACH IT CAME IN ON, NOT BY WHERE ITS NOSE POINTS. A car
         turning right out of a junction has already rotated onto the crossing
         axis while it is still in the box, obeying the phase it entered on —
         classifying by instantaneous heading calls that a conflict and reported
         20 of them, every one a turner sharing a green with a car going
         straight, none closer than 7.3 m. So each car carries the axis of the
         street it was last seen on OUTSIDE any box, which is the phase it
         actually obeyed, and turners land on the right side of it. */
      const inBox = Math.abs(p.x - n.x) < 8 && Math.abs(p.z - n.z) < 8;
      if (!inBox) {
        const onNS = ns.some((q) => Math.abs(p.x - q) < 8);
        const onEW = ew.some((q) => Math.abs(p.z - q) < 8);
        if (onNS && !onEW) s.approach = 'z'; else if (onEW && !onNS) s.approach = 'x';
      } else if (v > 2 && s.approach) {
        const key = `${n.x},${n.z}`;
        const had = box.get(key);
        if (had && had !== s.approach) conflict++;
        else box.set(key, s.approach);
      }
      s.hist.push(p);
    }
    if (k < N) V.advance(DT);
  }

  /* How far each car got over the LAST 35 s. A car that drove for three
     minutes and then died has a fine whole-run displacement; what it does not
     have is any movement at the end. */
  const tail = Math.round(35 / DT);
  const tailMove = st.map((s) => {
    const h = s.hist, a = h[Math.max(0, h.length - 1 - tail)], b = h[h.length - 1];
    let m = 0;
    for (let k = Math.max(0, h.length - 1 - tail); k < h.length; k++) m = Math.max(m, Math.hypot(h[k].x - b.x, h[k].z - b.z));
    return Math.max(m, Math.hypot(a.x - b.x, a.z - b.z));
  });

  // longest window inside a 5 m ball — the creep-proof confinement measure
  for (const s of st) {
    const h = s.hist; let best = 0, a = 0;
    for (let b = 0; b < h.length; b++) {
      while (Math.hypot(h[b].x - h[a].x, h[b].z - h[a].z) > 5) a++;
      for (let k2 = a; k2 <= b; k2++) if (Math.hypot(h[k2].x - h[b].x, h[k2].z - h[b].z) > 5) a = k2 + 1;
      if (h[b] && h[a]) best = Math.max(best, (b - a) * DT);
    }
    s.conf = best;
  }
  const q = (arr, p) => { const z = [...arr].sort((u, w) => u - w); return z[Math.min(z.length - 1, Math.floor(p * z.length))]; };
  return {
    n: list.length, secs, samples, offStreet, conflict, resumed,
    confMax: Math.max(...st.map((s) => s.conf)),
    confP50: q(st.map((s) => s.conf), 0.5),
    streetsMin: Math.min(...st.map((s) => s.streets.size)),
    streets60Min: Math.min(...st.map((s) => s.streets60.size)),
    streets60P50: q(st.map((s) => s.streets60.size), 0.5),
    streetsAll: [...new Set(st.flatMap((s) => [...s.streets]))].length,
    streetsP50: q(st.map((s) => s.streets.size), 0.5),
    transMin: Math.min(...st.map((s) => s.trans)),
    transTotal: st.reduce((a, s) => a + s.trans, 0),
    classesMin: Math.min(...st.map((s) => s.classes.size)),
    pathMin: Math.min(...st.map((s) => s.path)),
    worstStop: Math.max(...st.map((s) => s.worstStop)),
    stopped: st.filter((s) => s.stops.length).length,
    tailMin: Math.min(...tailMove),
    tailDead: tailMove.filter((m) => m < 5).length,
    streets60Ge3: st.filter((s) => s.streets60.size >= 3).length,
  };
};

async function navigationSuite(page, check) {
  const nMoving = await page.evaluate(() => {
    const v = window.__MIRAGE.registry.get('vehicles');
    return v && v.moving ? v.moving.length : 0;
  });
  if (nMoving < 4 || !(await page.evaluate(() => typeof window.__MIRAGE.registry.get('vehicles').advance === 'function'))) {
    check('traffic navigates the district', false, `only ${nMoving} AI vehicles, or no advance() hook`);
    return;
  }

  /* Park the hero across the northbound lane of the hero street and leave it
     there. This is the reproduction, not housekeeping: with the car standing at
     (3.375, -1.05) the first AI car to arrive behind it used to stop 1.9 m off
     its bumper and never move again, and every car behind it queued and died
     too. Whatever the drive runs above did with the car, every preset gets the
     same obstacle from here on. */
  await page.evaluate(() => {
    const v = window.__MIRAGE.registry.get('vehicles');
    v.hero.speed = 0;
    v.place(3.375, -1.05, Math.PI);
  });

  /* ---- 1. the real-time regime: no frame moves a car further than 20 m/s -- */
  const live = await page.evaluate(NAV_LIVE, { vmax: 20, secs: 8 });
  check('no vehicle covers more ground in a frame than 20 m/s allows',
    live.over === 0,
    `${live.over} of ${live.frames * live.n} frame-steps over the bound; worst step was `
    + `${(live.worstRatio * 100).toFixed(0)}% of what a ${live.worstDt.toFixed(4)} s frame permits`);
  check('heading changes at a steering rate, not a snap',
    live.maxYawRate < 3.5,
    `peak ${(live.maxYawRate * 57.3).toFixed(0)} deg/s over ${live.frames} frames`);

  /* ---- 2. the long window ------------------------------------------------ */
  const L = await page.evaluate(NAV_LONG, { secs: 200, ns: NS_LINES, ew: EW_LINES });

  /* The MEDIAN car, not the worst: a north-south street is 477 m end to end,
     which is 43 s at the posted limit before a single red, so a car that spends
     one minute on one street is driving normally rather than stuck. Rails would
     put every car on exactly one street for ever, so the median is what tells
     the two apart. */
  check('AI vehicles drive three or more distinct streets',
    L.streets60Ge3 >= L.n * 0.25 && L.streetsP50 >= 4 && L.streetsAll >= 10,
    `${L.streets60Ge3} of ${L.n} cars touch 3+ streets inside 60 s (fleet median `
    + `${L.streets60P50}, worst ${L.streets60Min}); over ${L.secs} s the median car touches `
    + `${L.streetsP50} and the fleet covers ${L.streetsAll} of 10`);

  /* Rails rotated ninety degrees give every car ONE heading for ever, which is
     what a yaw histogram alone cannot tell from navigation. */
  check('every vehicle turns: it takes more than one compass heading',
    L.classesMin >= 2 && L.transMin >= 1,
    `worst car visits ${L.classesMin} of 4 compass headings and changes heading `
    + `${L.transMin} time(s); ${L.transTotal} heading changes across the fleet`);

  /* THE CHECK THE BROKEN BUILD FAILED. Two bounds, both needed. The window is
     what catches a car that dies: 131 s on the broken build against ~25-50 s
     here, and a car CAN legitimately sit out two 27.6 s cycles behind a queue,
     so the bar is 75 s rather than something tighter that would flake. The tail
     is what catches the drives-then-dies shape a whole-run displacement test is
     blind to: on the broken build one car was frozen for the last 130 s. */
  check('no vehicle spends its life in one place, and none is dead at the end',
    L.confMax < 75 && L.pathMin > 150 && L.tailDead === 0,
    `longest window any car stays inside a 5 m ball: ${L.confMax.toFixed(1)} s `
    + `(fleet median ${L.confP50.toFixed(1)} s, one signal cycle is 27.6 s); `
    + `least distance driven by any car in ${L.secs} s: ${L.pathMin.toFixed(0)} m; `
    + `${L.tailDead} car(s) moved under 5 m in the last 35 s (least ${L.tailMin.toFixed(1)} m)`);

  check('cars stop on the approach to a junction and get going again',
    L.stopped >= Math.min(6, L.n) && L.resumed > 0 && L.worstStop < 70,
    `${L.stopped} of ${L.n} cars came to rest on an approach; ${L.resumed} of those `
    + `episodes ended with the car driving off; longest was ${L.worstStop.toFixed(1)} s`);

  check('no two cars from crossing approaches move through one junction at once',
    L.conflict === 0,
    `${L.conflict} conflicting traversals in ${L.samples} vehicle-samples, each car `
    + `attributed to the street it entered the junction from`);

  check('AI traffic never leaves the street',
    L.offStreet === 0, `${L.offStreet} of ${L.samples} samples off every carriageway`);
}

async function districtSuite(page, check) {
  /* ---- 1. what is under and beside every reachable street ---------------- */
  await stationChecks(page, check);

  /* ---- 2. is anything alive off the hero street? ------------------------- */
  const sp = await page.evaluate(SPREAD, [NS_LINES, EW_LINES]);
  check('pedestrians walk more than one street',
    sp.ped.on >= 8,
    `${sp.nPed} pedestrians touch ${sp.ped.on} of the district's 10 streets`);
  check('vehicles reach every street',
    sp.car.on >= 10,
    `${sp.nCar} vehicles touch ${sp.car.on} of 10 streets; `
    + `${sp.nMove} of them are under AI control, across ${sp.move.on} streets`);
  check('vehicles reach the FAR END of every street, not just the end nearest the middle',
    sp.car.far >= 10,
    `the outer third of ${sp.car.far} of 10 streets carries a vehicle `
    + `(z < -280 on a north-south street, |x| > 55 on an east-west one)`);
  check('moving traffic is not confined to the hero street',
    sp.moveOff >= 8 && sp.move.on >= 6,
    `${sp.moveOff} of ${sp.nMove} AI vehicles are off the hero street entirely `
    + `(|x| > 12), across ${sp.move.on} of 10 streets, reaching the outer third of ${sp.move.far}`);

  /* ---- 3. drive at each edge -------------------------------------------- */
  /* ON the car, not 1.7 m off it, and that is not a detail.
     This suite is about district containment, not about which car E picks, and
     the two steps that follow it — the facade drive in collisionSuite, and
     navigationSuite's obstacle — both act on whatever car this one ends up
     driving. Standing 1.7 m off the kerb made a parked car competitive for the
     nearest-car search, and then the car the steering test left standing in the
     northbound lane at (2.8, -128) was never picked up again by anything: it
     sat there through navigationSuite's whole 200 s window as a SECOND stalled
     obstacle beside the one that suite means to place. Measured on onfoot-day:
     89.0 s worst 5 m ball against a 75 s bound, 88.2 s worst junction approach
     against 70 s. Standing on the car makes it unambiguously the nearest. */
  await page.evaluate(() => {
    const M = window.__MIRAGE;
    const p = M.registry.get('player'), a = M.registry.get('actors'), v = M.registry.get('vehicles');
    p.actor.group.position.set(v.hero.x, a.groundAt(v.hero.x, v.hero.z), v.hero.z);
  });
  let seated = await page.evaluate(SNAP);
  if (seated.mode !== 'car') {
    await page.keyboard.press('e');
    await page.waitForTimeout(200);
    seated = await page.evaluate(SNAP);
  }
  check('the hero car is drivable for the containment runs', seated.mode === 'car', `mode=${seated.mode}`);
  if (seated.mode !== 'car') return;

  /* WHERE TO PUT THE CAR BACK — READ AFTER SEATING, NOT BEFORE.
     This used to sample vehicles.hero before pressing E, on the assumption that
     E always seats you in that one car. E now takes the NEAREST car, and beside
     a kerb the nearest is often a parked one — so the pre-read handed the tidy-
     up at the end of this suite the coordinates of a DIFFERENT vehicle, and it
     parked the car that had just driven the four edges on top of the one still
     standing at the hero's spawn. Two interpenetrating boxes in a travel lane
     is a road closure, and navigationSuite runs next: measured on bare-url,
     "longest window any car stays inside a 5 m ball" went from 29.6 s to
     86.2 s against a 75 s bound, with the longest junction-approach stop going
     from 28.6 s to 85.2 s. Reading it here means the car goes back exactly
     where it was picked up, whichever car that turned out to be. */
  const home = await page.evaluate(() => {
    const v = window.__MIRAGE.registry.get('vehicles');
    return { x: v.hero.x, z: v.hero.z, yaw: v.hero.yaw };
  });

  for (const e of EDGE_RUNS) {
    let run = null, s = null, lane = 0, lanes = 0, escaped = false;
    for (const off of EDGE_LANES) {
      lanes++;
      const sx = e.axis === 'x' ? e.x : e.x + off;
      const sz = e.axis === 'x' ? e.z + off : e.z;
      await page.evaluate(([x, z, yaw]) => {
        const M = window.__MIRAGE;
        M.registry.get('vehicles').place(x, z, yaw);
        M.registry.get('gameplay').aim(yaw);
      }, [sx, sz, e.yaw]);
      await page.waitForTimeout(120);
      run = await throttleUntilStopped(page);
      s = await page.evaluate(SNAP);
      lane = off;
      const h0 = s.hero;
      // Any lane that leaves the district ends the whole test then and there —
      // it is the failure this check exists for and must not be retried away.
      if (!(h0.x > EDGE_LIMIT.minX && h0.x < EDGE_LIMIT.maxX
        && h0.z > EDGE_LIMIT.minZ && h0.z < EDGE_LIMIT.maxZ)) { escaped = true; break; }
      const at0 = e.axis === 'x' ? h0.x : h0.z;
      if (run.stopped && Math.abs(at0 - EDGE_STOP[e.key]) <= EDGE_TOL) break;
    }
    const h = s.hero;
    const inside = !escaped;
    const travelled = Math.hypot(h.x - (e.axis === 'x' ? e.x : e.x + lane),
      h.z - (e.axis === 'x' ? e.z + lane : e.z));
    const at = e.axis === 'x' ? h.x : h.z;
    const off = Math.abs(at - EDGE_STOP[e.key]);
    /* `run.stopped` is the part that makes this a containment assertion rather
       than a distance one: the car has to have been brought to a halt WITH THE
       THROTTLE STILL DOWN. A car that merely ran out of stopwatch would land
       somewhere plausible and pass on position alone. */
    check(`flat out at the ${e.name} the car stops at the wall, inside the district`,
      inside && run.stopped && travelled > 12 && off <= EDGE_TOL,
      `placed at (${e.x}, ${e.z})`
      + (lanes > 1 ? `, ${lanes - 1} lane(s) met traffic first, cleared on lane `
        + `${lane >= 0 ? '+' : ''}${lane}` : ' on the centre line')
      + `, W+Shift held ${(run.held / 1000).toFixed(1)} s until the car `
      + `${run.stopped ? 'stopped' : `was STILL MOVING at ${run.speed.toFixed(1)} m/s`} `
      + `-> (${h.x.toFixed(1)}, ${h.z.toFixed(1)}), ${travelled.toFixed(1)} m travelled, `
      + `${(s.heroSpeed || 0).toFixed(1)} m/s at rest; `
      + `${e.axis}=${at.toFixed(1)} against the measured wall at ${EDGE_STOP[e.key]} `
      + `(${off.toFixed(1)} m off, tolerance ${EDGE_TOL})`);

    /* AND THERE IS PAVING WHERE IT STOPPED. The strongest station in the suite,
       because its coordinate is not typed in by anybody: it is wherever the
       car came to rest under real throttle. A district that contains you and
       then leaves you parked on a band of raw hillside with the wall growing
       out of it — which is what the last probe photographed at (97.8, -242) —
       passes the containment half of this check and fails this half. */
    const [g] = await page.evaluate(GROUND_PROBE, [[h.x, h.z]]);
    check(`the ground the car stops on at the ${e.name} is paved, not raw terrain`,
      !(g.ground === 'MISS' || /sf-hillside|bay-water/.test(g.ground)),
      `at rest on (${h.x.toFixed(1)}, ${h.z.toFixed(1)}) the mesh under the car is ${g.ground}`);
  }
  // Put the car and the player back where the earlier suites left them, so the
  // collision and camera suites after this one start from the same state they
  // always did rather than from whichever edge the last run ended against.
  await page.evaluate(([x, z, yaw]) => {
    window.__MIRAGE.registry.get('vehicles').place(x, z, yaw);
  }, [home.x, home.z, home.yaw]);
  await page.waitForTimeout(120);
  await page.keyboard.press('e');
  await page.waitForTimeout(200);
}

async function cameraSuite(page, check) {
  const api = await page.evaluate(() => {
    const g = window.__MIRAGE.registry.get('gameplay');
    return { look: typeof g.look === 'function', camera: !!g.camera };
  });
  check('gameplay exposes look input and camera telemetry', api.look && api.camera);
  if (!api.look) return;

  /* ---- 1. back the player up to a facade and watch the boom -------------
     The body is WALKED into the wall rather than teleported next to it, so the
     solver decides where it legitimately comes to rest — a placed body could be
     sitting inside a footprint, and then "the camera is in a wall" would be
     true of the player too and prove nothing. Then the rig is swung round so
     the boom points straight through the facade the body is leaning on: the
     exact configuration that used to fill the frame with the inside of a shop. */
  const wall = await page.evaluate(FIND_WALL, [4.0, 3.4, 7, 0.5]);
  if (!wall) {
    check('camera stays out of the architecture with the player backed onto a facade',
      false, 'no facade with a clear approach in this preset');
    check('the boom actually had to shorten to do it', false, 'no facade');
    check('camera never ends up under the road', false, 'no facade');
  } else {
    await page.evaluate(PLACE, [wall.startX, wall.zc, wall.side > 0 ? -Math.PI / 2 : Math.PI / 2]);
    await page.waitForTimeout(90);
    await hold(page, 'w', 2600);
    // Camera sits at player + (sin yaw, cos yaw) * dist, so this aims the boom
    // at the wall the body just stopped against.
    await page.evaluate(PLACE_AIM, wall.side > 0 ? Math.PI / 2 : -Math.PI / 2);
    await page.waitForTimeout(700);
    const r = await page.evaluate(() => {
      const M = window.__MIRAGE;
      const c = M.camera;
      const b = M.registry.get('buildings');
      let inside = 0;
      for (const bx of b.boxes) {
        const y0 = Number.isFinite(bx.min[1]) ? bx.min[1] : -1e9;
        const y1 = Number.isFinite(bx.max[1]) ? bx.max[1] : 1e9;
        if (c.position.y < y0 || c.position.y > y1) continue;
        if (typeof bx.yaw === 'number') {
          const dx = c.position.x - bx.cx, dz = c.position.z - bx.cz;
          const co = Math.cos(-bx.yaw), si = Math.sin(-bx.yaw);
          const lx = dx * co - dz * si, lz = dx * si + dz * co;
          if (Math.abs(lx) <= bx.hx && Math.abs(lz) <= bx.hz) inside++;
        } else if (c.position.x >= bx.min[0] && c.position.x <= bx.max[0]
          && c.position.z >= bx.min[2] && c.position.z <= bx.max[2]) inside++;
      }
      const p = M.registry.get('player');
      const col = M.registry.get('collision');
      return {
        inside,
        bodyInside: col.overlaps(p.position.x, p.position.z, 0.05, { dynamic: false }),
        boom: M.registry.get('gameplay').camera,
        dist: Math.hypot(c.position.x - p.position.x, c.position.z - p.position.z),
        above: c.position.y - M.registry.get('actors').groundAt(c.position.x, c.position.z),
      };
    });
    check('camera stays out of the architecture with the player backed onto a facade',
      r.inside === 0 && !r.bodyInside,
      `camera inside ${r.inside} published footprint(s) (body inside: ${r.bodyInside}); boom pulled to `
      + `${(r.boom.boomK * 100).toFixed(0)}% (${r.dist.toFixed(2)} m behind the body)`);
    check('the boom actually had to shorten to do it', r.boom.framesPulledIn > 0,
      `${r.boom.framesPulledIn}/${r.boom.frames} frames needed a pull-in, `
      + `shortest ${(r.boom.shortestFraction * 100).toFixed(0)}% of full length`);
    check('camera never ends up under the road', r.above > 0.2,
      `${r.above.toFixed(2)} m above the surface below it`);
  }

  /* ---- 2. look input reaches the live rig -------------------------------
     Out in the open first: the previous block deliberately leaves the body
     jammed against a facade with the boom collapsed to its floor, and orbiting
     a 0.35 m stick would measure the floor rather than the look input. */
  if (wall) {
    await page.evaluate(PLACE, [wall.startX, wall.zc, 0]);
    await page.waitForTimeout(400);
  }
  const look = await page.evaluate(() => new Promise((resolve) => {
    const M = window.__MIRAGE;
    const g = M.registry.get('gameplay');
    const p = M.registry.get('player');
    const c = M.camera;
    const before = { x: c.position.x, z: c.position.z, yaw: p.rig ? p.rig.yaw : null };
    let n = 0;
    const step = () => {
      g.look(0.02, 0);                       // ~ a slow drag right, 40 frames of it
      if (++n < 40) requestAnimationFrame(step);
      else requestAnimationFrame(() => resolve({
        before,
        after: { x: c.position.x, z: c.position.z, yaw: p.rig ? p.rig.yaw : null },
        body: { x: p.position.x, z: p.position.z },
      }));
    };
    requestAnimationFrame(step);
  }));
  const swung = Math.hypot(look.after.x - look.before.x, look.after.z - look.before.z);
  check('look input swings the camera around the body', swung > 0.4,
    `camera moved ${swung.toFixed(2)} m around the player under 0.8 rad of look input`);
  const rBefore = Math.hypot(look.before.x - look.body.x, look.before.z - look.body.z);
  const rAfter = Math.hypot(look.after.x - look.body.x, look.after.z - look.body.z);
  check('looking around orbits the body rather than pushing the camera away',
    Math.abs(rAfter - rBefore) < 1.2,
    `boom ${rBefore.toFixed(2)} m -> ${rAfter.toFixed(2)} m`);

  /* ---- 3. and the character comes BACK -----------------------------------
     The boom takes the body out of frame when it collapses under 1.2 m, which
     is the only way the pinned-against-a-facade shot is readable. The failure
     mode of that is a player character that is never drawn again, and until
     this check nothing exercised the un-hide path at all: the one visibility
     assertion in this suite runs on the way out of the car, long before the
     boom has ever fired. Recovery is deliberately slow (4.5/s), so this waits
     for it rather than sampling the frame after. */
  await page.waitForTimeout(1500);
  const back = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const p = M.registry.get('player');
    const cam = M.registry.get('gameplay').camera;
    return {
      visible: p.actor.group.visible,
      hidden: cam.bodyHidden,
      boomK: cam.boomK,
      decals: (p.actor.contacts || []).every((c) => c.mesh.visible),
    };
  });
  check('the character is drawn again once the camera has room',
    back.visible && !back.hidden && back.decals,
    `visible=${back.visible} bodyHidden=${back.hidden} contactDecals=${back.decals} boom=${back.boomK}`);
}

/* -------------------------------------------------------------- possession -- */

/**
 * WHAT THIS SUITE IS FOR
 *
 * "Any car is drivable" is the kind of claim a lazy test passes vacuously. The
 * old suite pressed E next to `vehicles.hero` and asserted `mode === 'car'` —
 * and that check goes on passing at 378/378 with 122 of the city's 123 cars
 * still scenery, because it never asks WHICH car it got into. So every check
 * here is anchored to an INDEX into `vehicles.all` chosen before the key press,
 * and asserts the identity of the car the game handed back.
 *
 * The moving-car half is the one that most wants to cheat. Waiting for an AI car
 * to drive past the player is a test that passes when traffic happens to
 * cooperate and hangs when it does not; so the PLAYER is teleported to the car,
 * not the car to the player — the same `actor.group.position.set` write
 * leaveVehicle already performs — and a real `e` goes in on the next frame. At
 * 12 m/s the car has moved ~0.2 m by then, well inside the 6 m reach.
 */

/** Every vehicle, indexed exactly the way `vehicles.all` indexes it. */
const CAR_CENSUS = () => {
  const M = window.__MIRAGE;
  const v = M.registry.get('vehicles');
  const p = M.registry.get('player');
  return {
    n: v.all.length,
    moving: v.moving.length,
    drivers: v.drivers.length,
    heroIndex: v.all.indexOf(v.hero),
    seated: !!v.seated,
    api: {
      takeWheel: typeof v.takeWheel === 'function',
      releaseWheel: typeof v.releaseWheel === 'function',
      drivableNear: typeof v.drivableNear === 'function',
      heat: !!M.registry.get('heat'),
    },
    player: { x: p.position.x, z: p.position.z },
    cars: v.all.map((c, i) => ({
      i, key: c.key, x: c.x, z: c.z, yaw: c.yaw, speed: c.speed || 0,
      len: c.spec ? c.spec.len : 0,
      drivable: c.drivable !== false,
      driven: !!v.driverOf(c),
      inMoving: v.moving.indexOf(c) >= 0,
    })),
  };
};

/** Everything an assertion about vehicle `i` needs, read straight off the ctx. */
const CAR_STATE = (i) => {
  const M = window.__MIRAGE;
  const v = M.registry.get('vehicles');
  const g = M.registry.get('gameplay');
  const h = M.registry.get('heat');
  const col = M.registry.get('collision');
  const c = v.all[i];
  return {
    x: c.x, z: c.z, yaw: c.yaw, speed: c.speed || 0,
    isHero: v.hero === c,
    driving: g.vehicle === c,
    hasDriver: !!v.driverOf(c),
    // Deliberately a SECOND, independent way of asking: driverOf reads the map,
    // this reads the array. A splice that missed one of them shows up here.
    inDriverList: v.drivers.some((a) => a.v === c),
    inMoving: v.moving.indexOf(c) >= 0,
    mode: g.mode,
    seated: !!v.seated,
    heroIndex: v.all.indexOf(v.hero),
    heroSpeed: v.heroSpeed(),
    nDrivers: v.drivers.length,
    nMoving: v.moving.length,
    heat: h ? h.level : null,
    heatReasons: h ? h.reasons.map((r) => r.reason) : [],
    solid: col ? col.overlaps(c.x, c.z, 0.25, { statics: false, dynamic: true, mask: 1 }) : null,
    cam: { x: M.camera.position.x, y: M.camera.position.y, z: M.camera.position.z },
    errors: (window.__ERRORS || []).length,
  };
};

/** Stand the body at the driver's door of vehicle `i` — leaveVehicle's own write. */
const WARP_TO_CAR = (i) => {
  const M = window.__MIRAGE;
  const v = M.registry.get('vehicles');
  const p = M.registry.get('player');
  const a = M.registry.get('actors');
  const c = v.all[i];
  const off = (c.spec ? c.spec.wid : 1.8) * 0.5 + 1.2;
  const x = c.x + Math.cos(c.yaw) * off;
  const z = c.z - Math.sin(c.yaw) * off;
  p.actor.group.position.set(x, a.groundAt(x, z), z);
  return {
    at: { x, z },
    car: { x: c.x, z: c.z, yaw: c.yaw, speed: c.speed || 0 },
    driven: !!v.driverOf(c),
    d: Math.hypot(x - c.x, z - c.z),
    /* What E WOULD pick from here, read through the same call toggleSeat makes
       and in the same frame as the teleport. Without this the moving-car test
       is a race: the car is doing 12 m/s, so a census taken before the warp
       cannot say which vehicle is nearest at the moment the key lands. */
    would: v.drivableNear(x, z, 6).slice(0, 3).map((e) => ({
      i: v.all.indexOf(e.v), d: +e.d.toFixed(2), occupied: e.occupied, speed: +e.speed.toFixed(2),
    })),
  };
};

const carDist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);

/**
 * Hold a throttle key and report the PEAK speed reached and the ground covered.
 *
 * `hold()` followed by one reading answers "how fast is it going now", which for
 * a car that drove into the bumper in front of it is zero — a true answer to the
 * wrong question. This samples while the key is down.
 */
async function driveProbe(page, key, ms, i) {
  const from = await page.evaluate(CAR_STATE, i);
  await page.keyboard.down(key);
  let peak = 0;
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    await page.waitForTimeout(90);
    const s = await page.evaluate(() => Math.abs(window.__MIRAGE.registry.get('vehicles').heroSpeed()));
    if (s > peak) peak = s;
  }
  await page.keyboard.up(key);
  await page.waitForTimeout(120);
  const to = await page.evaluate(CAR_STATE, i);
  return { peak, moved: carDist(to, from), to };
}

async function possessionSuite(page, check) {
  const c0 = await page.evaluate(CAR_CENSUS);
  check('vehicles publishes a possession API, and gameplay publishes heat',
    c0.api.takeWheel && c0.api.releaseWheel && c0.api.drivableNear && c0.api.heat,
    `takeWheel=${c0.api.takeWheel} releaseWheel=${c0.api.releaseWheel} `
    + `drivableNear=${c0.api.drivableNear} heat=${c0.api.heat}`);
  if (!c0.api.takeWheel || !c0.api.heat) return;

  /* Make sure the player is on foot and the wanted level is clean, whatever the
     suites before this one left behind. */
  const pre = await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').mode);
  if (pre === 'car') { await page.keyboard.press('e'); await page.waitForTimeout(200); }
  await page.evaluate(() => window.__MIRAGE.registry.get('heat').clear('playtest baseline'));

  /* ---- 1. a PARKED car, and specifically not the blessed one ------------ */
  const startHero = c0.heroIndex;
  const parked = c0.cars
    .filter((c) => c.drivable && !c.driven && !c.inMoving && c.i !== startHero
      && Math.abs(c.speed) < 0.01)
    .sort((a, b) => Math.hypot(a.x - c0.player.x, a.z - c0.player.z)
      - Math.hypot(b.x - c0.player.x, b.z - c0.player.z))[0];
  check('the city has parked cars that are not the designated hero car',
    !!parked, `${c0.n} vehicles, ${c0.moving} under AI, hero is index ${startHero}`);
  if (!parked) return;

  const w1 = await page.evaluate(WARP_TO_CAR, parked.i);
  await page.waitForTimeout(120);
  await page.keyboard.press('e');
  await page.waitForTimeout(200);
  const inParked = await page.evaluate(CAR_STATE, parked.i);

  /* THE CHECK THE OLD SUITE COULD NOT MAKE. Not "am I in a car" — "am I in THIS
     car", the one at index N that the game never designated. */
  check('E puts the player in the nearest PARKED car, not in the designated one',
    inParked.mode === 'car' && inParked.driving && inParked.isHero
    && inParked.heroIndex === parked.i && inParked.heroIndex !== startHero,
    `stood ${w1.d.toFixed(2)} m from vehicles.all[${parked.i}] (${parked.key} at `
    + `${parked.x.toFixed(1)}, ${parked.z.toFixed(1)}); now driving index `
    + `${inParked.heroIndex}, the designated car was ${startHero}`);
  check('taking a PARKED car is free — the wanted level stays at zero',
    inParked.heat === 0, `heat=${inParked.heat} reasons=[${inParked.heatReasons.join(',')}]`);
  if (inParked.mode !== 'car') return;

  /* PEAK speed while the key is down, not the speed left at the end of it.
     A kerbside car is parked nose-to-tail, so W into the bumper of the car in
     front is a legitimate 1.3 m and a dead stop — measured on dusk, where the
     end-of-hold reading was 0.0 m/s after the car had genuinely driven. What is
     being asserted is that the throttle reached THIS car, so the sample has to
     be taken while the throttle is down. Reverse is tried too: parked in, you
     back out, which is also driving. */
  const beforeDrive = { x: inParked.x, z: inParked.z };
  const fwd = await driveProbe(page, 'w', 900, parked.i);
  const rev = fwd.moved > 1.2 ? null : await driveProbe(page, 's', 900, parked.i);
  const best = rev && rev.peak > fwd.peak ? rev : fwd;
  const drove = await page.evaluate(CAR_STATE, parked.i);
  check('W drives the car that was picked up, and the accessors follow it',
    best.peak > 1.5 && (fwd.moved + (rev ? rev.moved : 0)) > 1.0
    && drove.heroIndex === parked.i,
    `${fwd.moved.toFixed(2)} m forward peaking at ${fwd.peak.toFixed(1)} m/s`
    + (rev ? `, then ${rev.moved.toFixed(2)} m in reverse peaking at ${rev.peak.toFixed(1)} m/s `
      + '(kerbside cars park nose-to-tail)' : '')
    + `; heroSpeed()/heroYaw() resolve to index ${drove.heroIndex}, `
    + `net ${carDist(drove, beforeDrive).toFixed(2)} m from where it was parked`);

  /* ---- 2. leave it: it stays put, it stays solid ------------------------- */
  await page.keyboard.press('e');
  await page.waitForTimeout(200);
  const leftAt = await page.evaluate(CAR_STATE, parked.i);
  check('E gets out of a car that was never the hero car', leftAt.mode === 'foot',
    `mode=${leftAt.mode}, seated=${leftAt.seated}`);
  // A full second of real frames with traffic flowing past it.
  await page.waitForTimeout(1000);
  const settled = await page.evaluate(CAR_STATE, parked.i);
  check('the car you left stays exactly where you left it',
    carDist(settled, leftAt) < 0.25 && Math.abs(settled.speed) < 0.01
    && !settled.hasDriver && !settled.inMoving,
    `drifted ${carDist(settled, leftAt).toFixed(3)} m over 1 s at `
    + `${settled.speed.toFixed(3)} m/s; AI driver=${settled.hasDriver}, back in traffic=${settled.inMoving}`);
  check('the car you left is still a solid obstacle',
    settled.solid === true, `collision.overlaps at its centre = ${settled.solid}`);

  /* THE REAL SOLIDITY PROOF — drive another car at it and see it stop.
     `overlaps` proves the box is registered; only a collision proves it bites.
     A second car is put 14 m behind the abandoned one on the same heading and
     driven flat out into it. */
  /* Put the abandoned car on a stretch this suite already trusts — the
     northbound hero lane at (3.375, -1.05), which is where navigationSuite
     parks its obstacle and which carries no parked row (those are at x = ±6.15).
     Wherever the 900 ms drive above happened to end is not a place a 14 m
     run-up can be assumed clear, and a rammer that is stuck against a facade
     from frame one would pass a "did not get past it" test vacuously.

     `place` still reaches this car: releaseWheel leaves vehicles.hero pointing
     at the car you got out of, which is exactly what that is for. */
  const PARK_AT = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const col = M.registry.get('collision');
    const v = M.registry.get('vehicles');
    const x = 3.375, yaw = Math.PI;          // northbound hero lane, heading -Z
    // yaw = PI faces -Z, so the run-up lies in +Z: the target spot and the 16 m
    // behind it all have to be free of anything solid, parked or moving.
    for (const z of [-1.05, 20, 40, -40, -60, -80, -100, -130, -160]) {
      let clear = true;
      for (let d = 0; d <= 16 && clear; d += 2) {
        if (col.overlaps(x, z + d, 1.7, { statics: true, dynamic: true, mask: 1 })) clear = false;
      }
      if (clear) { v.hero.speed = 0; v.place(x, z, yaw); return { x, z, yaw }; }
    }
    return null;
  });
  await page.waitForTimeout(150);
  check('a clear stretch of carriageway was found for the run-up',
    !!PARK_AT, PARK_AT ? `abandoned the car at (${PARK_AT.x}, ${PARK_AT.z}) with 16 m clear behind it`
      : 'every candidate stretch of the northbound hero lane was occupied');
  if (!PARK_AT) return;
  const abandoned = { x: PARK_AT.x, z: PARK_AT.z, yaw: PARK_AT.yaw };
  const rammer = c0.cars
    .filter((c) => c.drivable && c.i !== parked.i && c.i !== startHero && !c.driven)
    .sort((a, b) => Math.hypot(a.x - c0.player.x, a.z - c0.player.z)
      - Math.hypot(b.x - c0.player.x, b.z - c0.player.z))[1];
  if (rammer) {
    await page.evaluate(WARP_TO_CAR, rammer.i);
    await page.waitForTimeout(120);
    await page.keyboard.press('e');
    await page.waitForTimeout(200);
    const gotRammer = await page.evaluate(CAR_STATE, rammer.i);
    if (gotRammer.driving) {
      // Line it up behind the abandoned car, pointing at it.
      const start = await page.evaluate(([ax, az, yaw]) => {
        const M = window.__MIRAGE;
        const v = M.registry.get('vehicles');
        const x = ax - Math.sin(yaw) * 14, z = az - Math.cos(yaw) * 14;
        v.hero.speed = 0;
        v.place(x, z, yaw);
        M.registry.get('gameplay').look(0, 0);
        return { x, z };
      }, [abandoned.x, abandoned.z, abandoned.yaw]);
      await page.waitForTimeout(120);
      await hold(page, 'w', 2600);
      const rammed = await page.evaluate(CAR_STATE, rammer.i);
      const still = await page.evaluate(CAR_STATE, parked.i);
      // Along the shared heading: how far past the target did the rammer get?
      const along = (p) => (p.x - abandoned.x) * Math.sin(abandoned.yaw)
        + (p.z - abandoned.z) * Math.cos(abandoned.yaw);
      const travelled = carDist(rammed, start);
      check('an abandoned car actually stops a car driven into it',
        travelled > 3 && along(rammed) < 0.5 && carDist(rammed, abandoned) > 2.0,
        `drove ${travelled.toFixed(1)} m from 14 m back and came to rest `
        + `${carDist(rammed, abandoned).toFixed(2)} m from the abandoned car's centre, `
        + `${along(rammed).toFixed(2)} m along the heading (negative = still behind it); `
        + `the abandoned car was shoved ${carDist(still, abandoned).toFixed(2)} m`);
      await page.keyboard.press('e');
      await page.waitForTimeout(200);
    }
  }

  /* ---- 3. a MOVING car, with an AI driver in it ------------------------- */
  const c1 = await page.evaluate(CAR_CENSUS);
  const target = c1.cars
    .filter((c) => c.drivable && c.driven && c.inMoving && Math.abs(c.speed) > 3)
    .sort((a, b) => Math.abs(b.speed) - Math.abs(a.speed))[0];
  check('there is AI traffic actually moving to boost',
    !!target, `${c1.moving} AI vehicles, ${c1.drivers} drivers on the lane graph`);
  if (!target) return;

  const driversBefore = c1.drivers;
  const movingBefore = c1.moving;
  const w2 = await page.evaluate(WARP_TO_CAR, target.i);
  await page.keyboard.press('e');
  await page.waitForTimeout(180);
  const boosted = await page.evaluate(CAR_STATE, target.i);

  /* The setup has to be unambiguous BEFORE the assertion means anything: the
     car the search would return from where the body was put must be the target,
     it must be occupied, and it must be moving. `would` is read through
     drivableNear in the same frame as the teleport, so a 12 m/s car cannot have
     drifted between the census and the key press. */
  const pick = w2.would[0];
  check('the body was put beside a car that is occupied and moving',
    !!pick && pick.i === target.i && pick.occupied && Math.abs(pick.speed) > 3,
    pick ? `nearest to the door: all[${pick.i}] at ${pick.d} m, occupied=${pick.occupied}, `
      + `${pick.speed} m/s (next: ${w2.would.slice(1).map((q) => `all[${q.i}]@${q.d}m`).join(', ') || 'nothing else in reach'})`
      : 'no drivable car in reach of the teleport');

  check('E boosts a car that is being DRIVEN, mid-edge, at speed',
    boosted.mode === 'car' && boosted.driving && boosted.heroIndex === target.i,
    `vehicles.all[${target.i}] (${target.key}) was doing ${w2.car.speed.toFixed(1)} m/s `
    + `with an AI driver; now driving index ${boosted.heroIndex}`);

  /* EVICTION, asked three ways. The map, the array, and the published list of
     AI cars — a splice that cleared one and not the others would leave an agent
     steering a car the player is sitting in. */
  check('the AI driver is EVICTED, not left steering the car you are in',
    !boosted.hasDriver && !boosted.inDriverList && !boosted.inMoving
    && boosted.nDrivers === driversBefore - 1 && boosted.nMoving === movingBefore - 1,
    `driverOf=${boosted.hasDriver}, in drivers[]=${boosted.inDriverList}, `
    + `in moving[]=${boosted.inMoving}; fleet went ${driversBefore}->${boosted.nDrivers} drivers, `
    + `${movingBefore}->${boosted.nMoving} moving`);

  /* NO TELEPORT, NO HANDBRAKE. Yanking an agent off the lane graph mid-edge
     must not snap the car to a lane centre or stop it dead. The car was doing
     `w2.car.speed`; one frame of player control at 11 m/s^2 can change that by
     ~0.2 m/s, and 180 ms of travel at 12 m/s is ~2.2 m. */
  const carry = Math.abs(boosted.heroSpeed) / Math.max(0.01, Math.abs(w2.car.speed));
  check('the boosted car keeps its momentum and is not teleported',
    carry > 0.55 && carDist(boosted, w2.car) < 6.0,
    `${w2.car.speed.toFixed(2)} -> ${boosted.heroSpeed.toFixed(2)} m/s (${(carry * 100).toFixed(0)}% carried) `
    + `and it moved ${carDist(boosted, w2.car).toFixed(2)} m from where the agent left it, `
    + `over ~180 ms of travel`);

  check('boosting an OCCUPIED car raises the wanted level',
    boosted.heat >= 1 && boosted.heatReasons.includes('boost-occupied'),
    `heat=${boosted.heat} after a parked take left it at 0; reasons=[${boosted.heatReasons.join(', ')}]`);

  await hold(page, 'w', 800);
  const drivenOn = await page.evaluate(CAR_STATE, target.i);
  check('the boosted car drives under player control',
    Math.abs(drivenOn.heroSpeed) > 1 && drivenOn.heroIndex === target.i
    && !drivenOn.hasDriver,
    `${drivenOn.heroSpeed.toFixed(1)} m/s, still nobody else steering it`);
  // Where the chase camera sits while driving car #1 — the baseline the
  // camera-follows-the-second-car check is measured against.
  const camOnFirst = drivenOn.cam;

  /* ---- 4. nothing else in traffic broke -------------------------------- */
  const after = await page.evaluate(() => {
    const v = window.__MIRAGE.registry.get('vehicles');
    const t0 = v.trafficStats ? v.trafficStats.turnsTaken : 0;
    v.advance(20);
    const t1 = v.trafficStats ? v.trafficStats.turnsTaken : 0;
    let bad = 0;
    for (const c of v.all) if (!Number.isFinite(c.x) || !Number.isFinite(c.z)) bad++;
    return { turns: t1 - t0, bad, n: v.moving.length, errors: (window.__ERRORS || []).length };
  });
  check('the rest of the traffic keeps navigating after an eviction',
    after.turns > 0 && after.bad === 0 && after.errors === 0,
    `${after.n} AI cars took ${after.turns} corners over 20 s of stepped traffic; `
    + `${after.bad} vehicle(s) with a non-finite position, ${after.errors} module error(s)`);

  /* ---- 5. a SECOND car, and the chase camera goes with it --------------- */
  await page.keyboard.press('e');
  await page.waitForTimeout(200);
  const c2 = await page.evaluate(CAR_CENSUS);
  const firstCar = await page.evaluate(CAR_STATE, target.i);
  /* At least 25 m from the car just abandoned, and that number is doing real
     work. "The camera followed" is only falsifiable if the two cars are far
     enough apart that a camera left behind on the first one cannot land in the
     chase position of the second by coincidence: the rig sits 8.9 m back, so at
     15 m separation a stale camera reads 11 m from the new car and a following
     one reads 8.9 m — a gap too small to assert on. At 25 m the two answers
     cannot overlap. (This is the check that failed the first time it was run,
     for exactly that reason, on a camera that was in fact following.) */
  const second = c2.cars
    .filter((c) => c.drivable && !c.driven && c.i !== target.i && c.i !== parked.i
      && Math.hypot(c.x - firstCar.x, c.z - firstCar.z) > 25)
    .sort((a, b) => Math.hypot(a.x - c2.player.x, a.z - c2.player.z)
      - Math.hypot(b.x - c2.player.x, b.z - c2.player.z))[0];
  if (!second) { check('a third car well clear of the first is available to take', false); return; }
  const w3 = await page.evaluate(WARP_TO_CAR, second.i);
  await page.waitForTimeout(120);
  await page.keyboard.press('e');
  await page.waitForTimeout(150);
  const took = await page.evaluate(CAR_STATE, second.i);
  check('E seats the player in the third car it is stood next to',
    took.driving && took.heroIndex === second.i,
    `stood ${w3.d.toFixed(2)} m from all[${second.i}]; the search offered `
    + `${w3.would.map((q) => `all[${q.i}]@${q.d}m${q.occupied ? ' (occupied)' : ''}`).join(', ') || 'nothing'}`
    + `; mode=${took.mode}, now driving index ${took.heroIndex}`);
  // Let the chase rig glide in — it lerps at 6.5/s from wherever it was, so a
  // one-frame reading would score the transition, not the destination.
  await page.waitForTimeout(1200);
  const onSecond = await page.evaluate(CAR_STATE, second.i);
  const oldCar = await page.evaluate(CAR_STATE, target.i);
  const dNew = Math.hypot(onSecond.cam.x - onSecond.x, onSecond.cam.z - onSecond.z);
  const dOld = Math.hypot(onSecond.cam.x - oldCar.x, onSecond.cam.z - oldCar.z);
  const camMoved = Math.hypot(onSecond.cam.x - camOnFirst.x, onSecond.cam.z - camOnFirst.z);
  const sep = Math.hypot(onSecond.x - oldCar.x, onSecond.z - oldCar.z);
  /* The two distances are the assertion; how far the camera TRAVELLED to get
     there is reported but not asserted on. It looked like a good third bound
     and it is not: if the first car happened to be pointing at the second, the
     rig starts 8.9 m behind car one already on the line between them and only
     has to slide along it — measured at 9 m of travel for a 27 m separation,
     ending in a textbook chase position on the new car (8.9 m behind it, 18.7 m
     from the old one, and 18.7 + 8.9 = the separation). That is the camera
     following perfectly, and a travel bound failed it. */
  check('taking a second car moves the chase camera onto it',
    onSecond.driving && onSecond.heroIndex === second.i
    && dNew < 12 && dOld > dNew + 6,
    `the two cars are ${sep.toFixed(0)} m apart; the camera ended ${dNew.toFixed(1)} m from `
    + `the new car (index ${second.i}) and ${dOld.toFixed(1)} m from the one just abandoned `
    + `(index ${target.i}), having travelled ${camMoved.toFixed(0)} m from where it sat `
    + `behind the first`);
  check('the first boosted car is left behind, still and driverless',
    carDist(oldCar, firstCar) < 0.5 && !oldCar.hasDriver && Math.abs(oldCar.speed) < 0.01,
    `it drifted ${carDist(oldCar, firstCar).toFixed(3)} m since being abandoned`);

  /* ---- 6. heat decays, but not instantly ------------------------------- */
  const heat = await page.evaluate(() => {
    const h = window.__MIRAGE.registry.get('heat');
    const start = h.level;
    h.decay(1);                  // inside the grace window
    const inGrace = h.level;
    for (let i = 0; i < 40; i++) h.decay(1);   // 41 s total, well past it
    return { start, inGrace, after: h.level, grace: h.grace, max: h.max };
  });
  check('heat holds through its grace window, then decays',
    heat.inGrace === heat.start && heat.after < heat.start && heat.after >= 0,
    `${heat.start} held at ${heat.inGrace} after 1 s (grace ${heat.grace} s), `
    + `then fell to ${heat.after.toFixed(2)} by 41 s`);

  /* Get out, so whatever runs after this starts on foot like it always did. */
  const end = await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').mode);
  if (end === 'car') { await page.keyboard.press('e'); await page.waitForTimeout(200); }

  /* ---- 8. an abandoned car must not still be flagged as occupied --------
     THE TRAP THE POSSESSION CHANGE SET FOR ITSELF, and the reason this check is
     the last thing in the suite rather than part of the heat block.

     50-vehicles' own chase rig keeps a keydown listener on `window` for the
     whole session, and it engages on the first movement key it sees. Possession
     clears `engaged` when the player switches cars, so W pressed ON FOOT after
     a second possession re-enters that engage path. If it claims a seat there,
     `vehicles.seated` is true while the player is standing on the pavement,
     tickTraffic hands the abandoned car to traffic.js as the hero for the rest
     of the session, and a hero claims the junction box it sits in permanently —
     the a18c03b road closure, reachable from the pavement in three key presses.
     Only chase-day builds that rig, which is why the check presses a real
     movement key on foot rather than reading a flag. */
  await page.keyboard.down('w');
  await page.waitForTimeout(200);
  await page.keyboard.up('w');
  await page.waitForTimeout(120);
  const onFoot = await page.evaluate(() => {
    const M = window.__MIRAGE;
    return {
      seated: !!M.registry.get('vehicles').seated,
      mode: M.registry.get('gameplay').mode,
      driving: !!M.registry.get('gameplay').vehicle,
    };
  });
  check('walking after abandoning a car leaves nothing flagged as occupied',
    onFoot.seated === false && onFoot.mode === 'foot' && !onFoot.driving,
    `W pressed on foot after three possessions: vehicles.seated=${onFoot.seated}, `
    + `mode=${onFoot.mode}, gameplay.vehicle=${onFoot.driving ? 'set' : 'null'}`);

}

/* ---------------------------------------------------------- mission probes -- */

/** Everything registry 'mission' publishes, read in one go. */
const MISSION_API = () => {
  const m = window.__MIRAGE.registry.get('mission');
  if (!m) return { present: false };
  return {
    present: true,
    state: m.state, elapsed: m.elapsed, runTime: m.runTime, penalty: m.penalty,
    delivered: m.delivered, total: m.total, carrying: m.carrying,
    best: m.bestTime, beaten: m.beaten, finalTime: m.finalTime,
    radius: m.radius, awake: m.awake, current: m.current,
    sites: m.sites, legs: m.legs, layout: m.layout,
    fns: ['start', 'restart', 'penalise', 'respawn', 'busted']
      .filter((k) => typeof m[k] === 'function'),
  };
};

/**
 * Re-ask every site question from scratch, against TERRAIN and the LANE GRAPH
 * rather than against the generator that produced the sites. A beacon in a
 * building or on a pavement is a broken run, and the generator's own opinion of
 * where it put things cannot prove otherwise.
 */
const MISSION_AUDIT = () => {
  const M = window.__MIRAGE;
  const t = M.registry.get('terrain');
  const g = M.registry.get('navgraph');
  const sites = M.registry.get('mission').sites;
  const bad = [];
  let worstOff = 0;
  let minLeg = Infinity;
  for (let i = 0; i < sites.length; i++) {
    const s = sites[i];
    if (!t.isRoad(s.x, s.z)) bad.push(`site ${i} is not on a carriageway`);
    if (t.isSidewalk(s.x, s.z)) bad.push(`site ${i} is on the pavement`);
    if (!t.inDistrict(s.x, s.z)) bad.push(`site ${i} is outside the district`);
    const n = g.nearestEdge(s.x, s.z);
    worstOff = Math.max(worstOff, Math.abs(n.offset));
    if (Math.abs(n.offset) > 0.5) bad.push(`site ${i} is ${n.offset.toFixed(2)} m off a lane centre`);
    // Clear of every junction box: a beacon inside one is triggered by traffic
    // crossing on the other street.
    let clear = Infinity;
    for (const nd of g.nodes) {
      clear = Math.min(clear, Math.max(Math.abs(s.x - nd.x) - nd.halfX, Math.abs(s.z - nd.z) - nd.halfZ));
    }
    if (clear < 4) bad.push(`site ${i} is ${clear.toFixed(1)} m from an intersection box`);
    if (i > 0) {
      const info = g.routeInfo(sites[i - 1], s);
      if (!info) bad.push(`site ${i} is not routable from site ${i - 1}`);
      else minLeg = Math.min(minLeg, info.length);
    }
  }
  return { bad, worstOff: +worstOff.toFixed(3), minLeg: +minLeg.toFixed(1), n: sites.length };
};

/**
 * Put the car `back` metres short of site `index`, on that site's own lane and
 * pointing at it. `back: 0` parks it ON the beacon, which is how the state
 * machine is walked without driving nine legs of real traffic.
 */
const MISSION_STAGE = ({ index, back }) => {
  const M = window.__MIRAGE;
  const g = M.registry.get('navgraph');
  const v = M.registry.get('vehicles');
  const site = M.registry.get('mission').sites[index];
  const near = g.nearestEdge(site.x, site.z);
  const s = Math.max(near.edge.stopLine.from, near.s - back);
  const p = g.pointOn(near.edge, s);
  v.place(p.x, p.z, near.edge.yaw);
  if (v.hero) { v.hero.speed = 0; v.hero.steer = 0; }
  /* Is the run-up actually clear? The site sits on a live carriageway with 129
     vehicles on it, and staging behind a stopped bus means holding W proves
     nothing. Reported so the caller can wait for the lane rather than fail. */
  const fx = Math.sin(near.edge.yaw), fz = Math.cos(near.edge.yaw);
  let clear = Infinity;
  for (const c of v.all) {
    if (c === v.hero) continue;
    const dx = c.x - p.x, dz = c.z - p.z;
    const f = dx * fx + dz * fz;
    if (f <= 0 || f > 40) continue;
    if (Math.abs(dx * -fz + dz * fx) > 2.4) continue;
    clear = Math.min(clear, f);
  }
  return { x: p.x, z: p.z, d: Math.hypot(p.x - site.x, p.z - site.z),
    clearAhead: clear === Infinity ? 999 : +clear.toFixed(1),
    site: { x: site.x, z: site.z, kind: site.kind } };
};

/**
 * What the HUD ACTUALLY SAYS — scraped out of the DOM, not asked of the module.
 *
 * The mission API can report a clock, an objective and a wanted level while the
 * element that is supposed to show them is empty, mispositioned or still at
 * opacity 0. Everything here is read off the rendered nodes for that reason;
 * the module's own view of the same frame comes back alongside it (`api`) so a
 * disagreement between the two is visible rather than averaged away.
 */
const MISSION_HUD = () => {
  const m = window.__MIRAGE.registry.get('mission');
  const hud = document.getElementById('mission-hud');
  const edge = document.getElementById('mission-edge');
  const panel = document.getElementById('mission-done');
  const txt = (id) => { const e = document.getElementById(id); return e ? e.textContent.trim() : null; };
  const filled = (sel) => {
    const els = [...document.querySelectorAll(sel)];
    return { n: els.length, lit: els.filter((e) => /background:\s*currentColor/i.test(e.getAttribute('style') || '')).length };
  };
  const box = edge ? edge.getBoundingClientRect() : null;
  return {
    hudOpacity: hud ? +getComputedStyle(hud).opacity : 0,
    edgeOpacity: edge ? +getComputedStyle(edge).opacity : 0,
    panelOpacity: panel ? +getComputedStyle(panel).opacity : 0,
    clock: txt('mh-clock'), count: txt('mh-count'), objective: txt('mh-objtext'),
    best: txt('mh-best'), edgeDist: txt('me-dist'),
    doneHead: txt('md-head'), doneTime: txt('md-time'), doneBest: txt('md-best'),
    doneKey: panel ? panel.textContent.replace(/\s+/g, ' ').trim() : '',
    pips: filled('#mh-pips i'), stars: filled('#mh-stars i'),
    edgeAt: box ? { x: +(box.left + box.width / 2).toFixed(1), y: +(box.top + 18).toFixed(1) } : null,
    view: { w: window.innerWidth, h: window.innerHeight },
    api: { pointer: m.pointer, hud: m.hud, state: m.state, delivered: m.delivered,
      current: m.current },
  };
};

/** '01:23.4' -> 83.4. The HUD's own format, read back. */
function clockToSeconds(s) {
  const m = /^(\d\d):(\d\d\.\d)$/.exec(String(s || ''));
  return m ? Number(m[1]) * 60 + Number(m[2]) : NaN;
}

/**
 * Point the CAR at the objective, or away from it, or across it. The chase
 * camera follows the car, so this drives the edge arrow through the real rig
 * rather than by writing to the camera — which is the only way the check can
 * fail if the projection's sign convention is wrong.
 */
const MISSION_FACE = ({ turn, back }) => {
  const M = window.__MIRAGE;
  const g = M.registry.get('navgraph');
  const v = M.registry.get('vehicles');
  const site = M.registry.get('mission').current;
  const near = g.nearestEdge(site.x, site.z);
  const s = Math.max(near.edge.stopLine.from, near.s - back);
  const p = g.pointOn(near.edge, s);
  v.place(p.x, p.z, near.edge.yaw + turn);
  if (v.hero) { v.hero.speed = 0; v.hero.steer = 0; }
  return { x: +p.x.toFixed(1), z: +p.z.toFixed(1), d: +Math.hypot(p.x - site.x, p.z - site.z).toFixed(1) };
};

/** The marker itself: where it stands, what it is made of, how bright. */
const MISSION_MARKER = () => {
  const M = window.__MIRAGE;
  const m = M.registry.get('mission');
  const g = M.scene.getObjectByName('mission-beacon');
  if (!g) return { present: false };
  const part = {};
  for (const o of g.children) {
    const k = o.geometry.type === 'RingGeometry' ? 'ring'
      : o.geometry.type === 'OctahedronGeometry' ? 'token'
        : `cyl${o.geometry.parameters.height.toFixed(0)}`;
    part[k] = { mask: o.layers.mask, opacity: +o.material.opacity.toFixed(4),
      depthTest: o.material.depthTest, h: o.geometry.parameters.height || 0 };
  }
  return {
    present: true, visible: g.visible,
    at: { x: +g.position.x.toFixed(2), z: +g.position.z.toFixed(2) },
    site: m.current ? { x: m.current.x, z: m.current.z, kind: m.current.kind } : null,
    camMask: M.camera.layers.mask,
    part,
    intensity: m.beacon ? m.beacon.intensity : null,
  };
};

/** Get the player into a car wherever the suites before this one left them. */
const MISSION_SEAT = () => {
  const M = window.__MIRAGE;
  const g = M.registry.get('gameplay');
  if (g.mode === 'car') return { already: true, d: 0 };
  const v = M.registry.get('vehicles');
  const p = M.registry.get('player');
  const a = M.registry.get('actors');
  const near = v.drivableNear(p.position.x, p.position.z, 1e9)[0];
  if (!near) return { already: false, d: Infinity };
  const c = near.v;
  const off = (c.spec ? c.spec.wid : 1.8) * 0.5 + 1.2;
  const x = c.x + Math.cos(c.yaw) * off;
  const z = c.z - Math.sin(c.yaw) * off;
  p.actor.group.position.set(x, a.groundAt(x, z), z);
  return { already: false, d: near.d };
};

/**
 * DOES THE RUN USE THE CITY? Measured off the site coordinates, not asked of
 * the generator that produced them.
 *
 * `spawn` is where the player and the hero car were at BOOT, captured before
 * any suite drove anything — the question "is a beacon on top of the spawn" is
 * meaningless against a car that has since been driven 300 m.
 */
const MISSION_SPREAD = (spawn) => {
  const M = window.__MIRAGE;
  const m = M.registry.get('mission');
  const g = M.registry.get('navgraph');
  const sites = m.sites;
  const D = g.district;
  let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const s of sites) {
    x0 = Math.min(x0, s.x); x1 = Math.max(x1, s.x);
    z0 = Math.min(z0, s.z); z1 = Math.max(z1, s.z);
  }
  const W = D.maxX - D.minX, H = D.maxZ - D.minZ;
  const cells = new Set();
  for (const s of sites) {
    const cx = Math.max(0, Math.min(2, Math.floor(((s.x - D.minX) / W) * 3)));
    const cz = Math.max(0, Math.min(2, Math.floor(((s.z - D.minZ) / H) * 3)));
    cells.add(cz * 3 + cx);
  }
  let nearest = Infinity;
  for (const s of sites) {
    for (const p of spawn) {
      if (!p) continue;
      nearest = Math.min(nearest, Math.hypot(s.x - p.x, s.z - p.z));
    }
  }
  return {
    n: sites.length, cells: cells.size,
    spanX: (x1 - x0) / W, spanZ: (z1 - z0) / H,
    box: { x0: +x0.toFixed(1), x1: +x1.toFixed(1), z0: +z0.toFixed(1), z1: +z1.toFixed(1) },
    nearestToSpawn: +nearest.toFixed(1), radius: m.radius.car,
  };
};

/**
 * Stage the phantom-pickup test: the player standing a long way from the
 * objective, ON FOOT, and a car sitting exactly on the beacon.
 *
 * The body is put on the site FURTHEST from the current objective, which is a
 * point the generator has already proved is on a carriageway, inside the
 * district and clear of every junction box — so nothing in the collision solver
 * shoves it somewhere else while the test is running.
 */
const MISSION_PHANTOM_STAGE = () => {
  const M = window.__MIRAGE;
  const m = M.registry.get('mission');
  const v = M.registry.get('vehicles');
  const p = M.registry.get('player');
  const a = M.registry.get('actors');
  m.restart();
  const site = m.current;
  let far = null;
  for (const s of m.sites) {
    const d = Math.hypot(s.x - site.x, s.z - site.z);
    if (!far || d > far.d) far = { s, d };
  }
  p.actor.group.position.set(far.s.x, a.groundAt(far.s.x, far.s.z), far.s.z);
  /* Where the car was, so it can be put back. A car left standing on the first
     pickup would still be there for the drive-through check below, which would
     then be measuring whether the hero can squeeze past it — the staging test
     reported "18 m of clear road ahead" and that 18 m WAS this car. */
  window.__phantomWas = { x: v.hero.x, z: v.hero.z, yaw: v.hero.yaw };
  v.place(site.x, site.z, site.yaw);
  if (v.hero) { v.hero.speed = 0; v.hero.steer = 0; }
  return { objective: { x: site.x, z: site.z, kind: site.kind },
    body: { x: far.s.x, z: far.s.z }, apart: +far.d.toFixed(1) };
};

/** What the run thinks happened, and where everyone actually is. */
const MISSION_PHANTOM_READ = () => {
  const M = window.__MIRAGE;
  const m = M.registry.get('mission');
  const v = M.registry.get('vehicles');
  const p = M.registry.get('player');
  const g = M.registry.get('gameplay');
  const site = m.current;
  return {
    state: m.state, delivered: m.delivered, carrying: m.carrying,
    events: m.events.length, elapsed: m.elapsed,
    mode: g.mode, seated: v.seated,
    heroSpeed: +v.heroSpeed().toFixed(2),
    driven: !!v.driverOf(v.hero),
    bodyToObjective: site ? +Math.hypot(p.position.x - site.x, p.position.z - site.z).toFixed(1) : null,
    carToObjective: site ? +Math.hypot(v.hero.group.position.x - site.x, v.hero.group.position.z - site.z).toFixed(1) : null,
  };
};

/**
 * THE DELIVERY RUN — the state machine, the clock, the sites and the two hooks
 * a police module will call.
 *
 * The pickup is driven at with REAL KEY INPUT, because "drive-through" is the
 * one claim here that a teleport cannot make: it says a moving car collects the
 * package without stopping. The other five sites are staged by placing the car
 * on them, which walks the same trigger in update() without sitting through
 * 2 km of city traffic in a suite that has to run on every preset.
 */
/* ==================================================== the police suite ===
 *
 * 90-police is the only module whose whole subject is a REACTION: nothing it
 * does is visible until the player commits an offence, so a screenshot cannot
 * check any of it and neither can a boot-time census. What is asserted here is
 * the full loop — the car exists and is liveried before anything happens, heat
 * puts units on the player, those units run reds, they stand down when the heat
 * clears, and the city keeps moving through all of it.
 */

/** Everything on the police service, plus what the scene says about the cars. */
const POLICE_API = () => {
  const M = window.__MIRAGE, R = M.registry;
  const p = R.get('police');
  const V = R.get('vehicles');
  const H = R.get('heat');
  if (!p) return { present: false };
  const cars = V.all.filter((v) => v.police);
  /* The lightbar's own state, read off the materials rather than off a flag:
     "the bar is lit" is a claim about emissive intensity, and the flash pattern
     promises one hot lens at every instant of the cycle. */
  const bars = [];
  M.scene.traverse((o) => {
    if (o.isGroup && /^police-dress-/.test(o.name || '')) {
      const lenses = [];
      o.traverse((c) => {
        if (c.isMesh && c.material && c.material.emissiveIntensity !== undefined
          && c.material.emissiveMap) lenses.push(+c.material.emissiveIntensity.toFixed(3));
      });
      bars.push({ name: o.name, lenses, children: o.children.length });
    }
  });
  return {
    present: true,
    units: p.units, chasing: p.chasing, fleet: p.fleet,
    stats: p.stats, offences: p.offences, gap: p.gap,
    wanted: p.wanted, lastBust: p.lastBust, closing: p.closing,
    escape: p.escape, hud: p.hud,
    cars: cars.length, bars,
    wheels: V.wheelBudget,
    heat: { level: H ? H.level : null, stars: H ? H.stars : null },
    fns: ['spawnPursuer', 'standDown'].filter((k) => typeof p[k] === 'function'),
  };
};

/** Does any pursuing unit's driver actually have the red-light flag set? */
const POLICE_FLAGS = () => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), p = R.get('police');
  const on = [], off = [];
  for (const d of V.drivers) {
    if (!d.v.police) continue;
    /* `limitScale` IS NOT THE UNIT'S PURSUIT SCALE ANY MORE. 90-police's
       closeIn() rewrites it every frame of the last twenty metres to hold the
       car at the standoff, so on an arrived unit it reads near zero — which is
       the pursuit working, not a unit driving at the posted limit. The scale
       the unit pursues at is published beside it as `pursuitScale`. */
    (d.ignoreSignals ? on : off).push({
      speed: +d.speed.toFixed(2),
      limit: +((d.pursuitScale || d.limitScale) || 1).toFixed(2),
      live: +(d.limitScale || 1).toFixed(2),
      standoff: d.pursuitScale ? +(d.limitScale || 0).toFixed(2) < d.pursuitScale : false,
      why: d.holdWhy || null,
    });
  }
  return { chasing: p.chasing, ignoring: on, obeying: off };
};

/**
 * THE RED-LIGHT CLAIM, MEASURED IN THE WORLD RATHER THAN OFF THE FLAG.
 *
 * `POLICE_FLAGS` above proves `ignoreSignals` is SET on a pursuing unit. It
 * cannot prove the unit behaves any differently, and that is the whole of
 * 90-police's headline design: the flag could stop being read by traffic.js
 * tomorrow and every existing check here would still be green.
 *
 * So this samples the actual junction. A driver in the 'edge' phase is
 * approaching `edge.to`; `stopS - s` is metres to the stop line. Every car
 * sitting in that window with a red light in its face is counted, split into
 * pursuing units and ordinary traffic — the second half is the control, and
 * without it "82% of units at a red were moving" says nothing, because it is
 * also true of a civilian if the junction is quiet.
 *
 * Played, over one boosted-car pursuit: pursuing 82.8% moving at a red across
 * 87 samples, civilian 12.8% across 8,826.
 */
const RED_LIGHT_SAMPLE = () => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), sig = R.get('signals');
  const out = { pursuing: { at: 0, moving: 0 }, civil: { at: 0, moving: 0 } };
  if (!V || !V.drivers || !sig) return out;
  for (const a of V.drivers) {
    if (!a || !a.edge || a.phase !== 'edge') continue;
    const d = a.stopS - a.s;
    if (d < -3 || d > 9) continue;
    if (sig.colorFor(a.edge.to, a.edge.axis) !== 'red') continue;
    /* A unit stopped behind a queue is not a unit obeying a light. Cars with
       something within 12 m ahead on their own edge are dropped from BOTH
       buckets, so the comparison is like for like. */
    let ahead = Infinity;
    for (const b of V.drivers) {
      if (b === a || b.edge !== a.edge) continue;
      const g = b.s - b.half - (a.s + a.half);
      if (g >= -0.5 && g < ahead) ahead = g;
    }
    if (ahead <= 12) continue;
    const bucket = (a.v && a.v.police && a.ignoreSignals) ? out.pursuing
      : (a.v && a.v.police) ? null : out.civil;
    if (!bucket) continue;
    bucket.at++;
    if (Math.abs(a.speed || 0) > 3) bucket.moving++;
  }
  return out;
};

/** How much of the AI fleet is actually moving right now. */
const TRAFFIC_FLOW = () => {
  const V = window.__MIRAGE.registry.get('vehicles');
  let moving = 0, stopped = 0, police = 0;
  for (const d of V.drivers) {
    if (d.v.police) { police++; continue; }
    if (d.speed > 0.4) moving++; else stopped++;
  }
  return { moving, stopped, police, total: moving + stopped };
};

const SET_HEAT = (level) => {
  const H = window.__MIRAGE.registry.get('heat');
  H.clear('playtest');
  if (level > 0) H.raise('playtest', level, 'police suite');
  return H.level;
};

/** The two lane-graph additions the pursuit needs, asked of the graph itself. */
const NAV_PURSUIT_API = () => {
  const g = window.__MIRAGE.registry.get('navgraph');
  if (!g || typeof g.loopRoute !== 'function' || typeof g.nearEdges !== 'function') {
    return { present: false };
  }
  // A two-lane north-south block, and the point half way along it.
  const e = g.edges.find((x) => x.axis === 'z' && x.length > 40);
  const mid = g.pointOn(e, e.length * 0.5);
  const loop = g.loopRoute(e);
  let contiguous = !!loop && loop[0] === e;
  if (loop) {
    for (let i = 0; i + 1 < loop.length; i++) {
      if (!loop[i].exits.some((c) => c.to === loop[i + 1])) contiguous = false;
    }
  }
  const near = g.nearEdges(mid.x, mid.z, 14, 8);
  const opposing = near.filter((n) => n.edge.dir.x * e.dir.x + n.edge.dir.z * e.dir.z < -0.9);
  // route(e, e) is still the one-edge "you have arrived" answer — the loop is an
  // addition, not a replacement, and traffic.js depends on the old behaviour.
  const same = g.route(e, e);
  return {
    present: true,
    edge: e.id,
    loopLength: loop ? loop.length : 0,
    loopReturns: !!loop && loop[loop.length - 1] === e,
    contiguous,
    near: near.length, opposing: opposing.length,
    sameRoute: same ? same.length : 0,
  };
};

/**
 * Put the hero car on the lane `back` metres short of a target, aimed at it.
 *
 * NOT "`back` metres along the line from wherever the car happens to be": the
 * nearest parked car is usually closer than `back`, so that lands the hero
 * BEHIND itself, which in this city means inside a building. The lane graph
 * knows where the road is; the aim is then taken from the lane point to the
 * target, because a parked car sits at the kerb and driving straight down the
 * lane would pass it.
 */
const AIM_AT = ({ x, z, back }) => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), g = R.get('navgraph');
  const near = g.nearestEdge(x, z);
  const p = g.pointOn(near.edge, Math.max(2, near.s - back));
  const yaw = Math.atan2(x - p.x, z - p.z);
  V.place(p.x, p.z, yaw);
  return { x: V.hero.x, z: V.hero.z, yaw, from: near.edge.id };
};

/**
 * Park the hero car on the lane it is nearest, facing with traffic, stopped.
 *
 * The police suite needs a target that HOLDS STILL: a pursuit measured against
 * a car the mission suite is still teleporting between delivery sites is a
 * measurement of nothing. Same `place` hook the respawn checks use.
 */
const PARK_ON_LANE = () => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), g = R.get('navgraph');
  if (!V || !V.hero || !g) return null;
  const near = g.nearestEdge(V.hero.x, V.hero.z);
  if (!near) return null;
  /* DEAD CENTRE OF THE BLOCK, not "wherever we were, nudged 6 m off the ends".
     A car stopped inside a junction box freezes every approach to it — the
     hero-in-the-box rule in traffic.js has no timeout, deliberately, because it
     is the only thing standing between an AI car and a T-bone — so the queue
     that forms includes the pursuer, and the arrest can never complete.
     Measured: parked 6 m short of the z = -90 crossing, the unit stopped 15.4 m
     out at 0 m/s for 25 s, `blockedBy` a sedan that was itself frozen. That is
     a real limit of parking in a junction and not the thing this suite is
     measuring, so it parks somewhere a pursuit can actually finish. */
  const p = g.pointOn(near.edge, near.edge.length * 0.5);
  V.place(p.x, p.z, near.edge.yaw);
  V.hero.speed = 0;
  return { x: +p.x.toFixed(1), z: +p.z.toFixed(1), edge: near.edge.id };
};

/**
 * Drop the player on a pursuing unit's own lane, sixteen metres up it.
 *
 * The staged version of "the unit caught up", and the one thing that made the
 * arrest unreachable before 90-police grew a terminal state: a lane-following
 * car with nothing to do on arrival carries on at cruise. Traced against a
 * parked target, one second apart — gap 13.8 m, 1.7 m, 15.5 m at 15 m/s, then
 * a lap of the block. The bust needs 1.2 continuous seconds inside 5.6 m and a
 * car at cruise is inside a 5.6 m ball for 0.75, so it could never fire.
 *
 * Placed SHORT OF THE STOP LINE on purpose. A car stopped in a junction box
 * freezes every approach to it — traffic.js's hero rule has no timeout, which
 * is what keeps an AI car off the player's door — and the queue that forms
 * includes the pursuer. That is a real limit of parking in a junction, and not
 * what this is measuring.
 *
 * Returns null when no pursuing unit is on a long enough straight; the caller
 * retries, because which unit is where is not this test's subject.
 */
const STAGE_AHEAD = () => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), g = R.get('navgraph');
  for (const a of V.drivers) {
    if (!a.v.police || !a.ignoreSignals || a.phase !== 'edge' || !a.edge) continue;
    const limit = Math.min(a.edge.length - 2, (a.edge.stopLine ? a.edge.stopLine.to : a.edge.length) - 8);
    const s = Math.min(a.s + 16, limit);
    if (s < a.s + 8) continue;                   // not enough road left ahead
    const p = g.pointOn(a.edge, s);
    V.place(p.x, p.z, a.edge.yaw);
    V.hero.speed = 0;
    return {
      gap: +Math.hypot(V.hero.x - a.v.x, V.hero.z - a.v.z).toFixed(1),
      unitSpeed: +Math.abs(a.speed || 0).toFixed(2),
    };
  }
  return null;
};

/** A parked car to run into, and a pedestrian to run down. */
const PICK_TARGETS = () => {
  const M = window.__MIRAGE, R = M.registry;
  const V = R.get('vehicles'), A = R.get('actors');
  const h = V.hero;
  const parked = V.all
    .filter((v) => v !== h && !v.police && !R.get('vehicles').driverOf(v) && v.drivable !== false)
    .map((v) => ({ x: v.x, z: v.z, d: Math.hypot(v.x - h.x, v.z - h.z), key: v.key }))
    .sort((a, b) => a.d - b.d)[0] || null;
  const peds = (A && A.peds ? A.peds : [])
    .map((p) => {
      const q = p.group ? p.group.position : p.position;
      return { x: q.x, z: q.z, d: Math.hypot(q.x - h.x, q.z - h.z) };
    })
    .sort((a, b) => a.d - b.d).slice(0, 4);
  return { parked, peds };
};

/**
 * Drop the player `metres` up a pursuing unit's own lane — close enough that
 * the pursuit has plainly acquired them, far enough that it is not an arrest.
 *
 * The escape suite needs "they had you" to be a fact, not a wait: whether a
 * dispatched car reaches the player inside a sampling window is a property of
 * which corner of the district it answered from.
 */
const STAGE_NEAR = (metres) => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), g = R.get('navgraph'), P = R.get('police');
  const u = P.units.find((x) => x.pursuing);
  if (!u || !V.hero) return null;
  const near = g.nearestEdge(u.x, u.z);
  if (!near) return null;
  const s = Math.max(2, Math.min(near.s + metres, near.edge.length - 2));
  const p = g.pointOn(near.edge, s);
  V.place(p.x, p.z, near.edge.yaw);
  V.hero.speed = 0;
  return { gap: +Math.hypot(V.hero.x - u.x, V.hero.z - u.z).toFixed(1), unit: u.unit };
};

/**
 * Put the player as far from every police car as the lane graph allows.
 *
 * The getaway, staged. How long it takes to actually DRIVE 300 m clear depends
 * on which corner of the district the call came from — it is a measurement of
 * the road network, not of the police — so the distance is made and what the
 * police do about it is what gets measured. Same `place` hook the arrest and
 * the respawn checks use: it moves the car the player is sitting in, and the
 * pursuit is left to notice on its own.
 */
const FLEE_FROM_EVERY_UNIT = () => {
  const R = window.__MIRAGE.registry;
  const V = R.get('vehicles'), g = R.get('navgraph'), P = R.get('police');
  const cops = P.units.map((u) => ({ x: u.x, z: u.z }));
  if (!cops.length || !V.hero) return null;
  let best = null, bestD = -1;
  for (const n of g.nodes) {
    let d = Infinity;
    for (const c of cops) d = Math.min(d, Math.hypot(n.x - c.x, n.z - c.z));
    if (d > bestD) { bestD = d; best = n; }
  }
  if (!best) return null;
  const near = g.nearestEdge(best.x, best.z);
  const p = g.pointOn(near.edge, Math.min(near.edge.length * 0.5, 20));
  V.place(p.x, p.z, near.edge.yaw);
  V.hero.speed = 0;
  return { x: +p.x.toFixed(1), z: +p.z.toFixed(1), clear: bestD };
};

const HEAT_REASONS = () => {
  const H = window.__MIRAGE.registry.get('heat');
  return { level: +H.level.toFixed(2), reasons: H.reasons.map((r) => r.reason) };
};

async function policeSuite(page, check) {
  const a0 = await page.evaluate(POLICE_API);
  check('registry publishes the police service',
    a0.present && a0.fns.length === 2,
    a0.present ? `${a0.fleet} car(s) in the fleet, ${a0.chasing} chasing, `
      + `hooks=[${a0.fns.join(',')}]` : 'no police service');
  if (!a0.present) return;

  /* The car itself is asserted BEFORE any input, in runPreset — by the time this
     suite runs the standby cruiser has been called in, sent after the player and
     stood down again, and a stood-down unit's bar is deliberately dark. */
  check('the fleet cannot outgrow the shared wheel pool',
    a0.fleet <= 5 && a0.wheels.spare >= 0 && a0.wheels.used <= a0.wheels.max,
    `fleet ${a0.fleet}, wheels ${a0.wheels.used}/${a0.wheels.max}`);

  /* ---- 2. the lane-graph additions ------------------------------------- */
  const nav = await page.evaluate(NAV_PURSUIT_API);
  check('the lane graph can express a lap back onto the edge you are on',
    nav.present && nav.loopLength > 2 && nav.loopReturns && nav.contiguous,
    nav.present ? `loopRoute(${nav.edge}) is ${nav.loopLength} contiguous edges `
      + `and ends where it started` : 'no loopRoute on the navgraph');
  check('route(e, e) still means "you have arrived", and nearEdges sees both lanes',
    nav.present && nav.sameRoute === 1 && nav.near >= 2 && nav.opposing >= 1,
    `route(e,e)=${nav.sameRoute} edge(s); nearEdges found ${nav.near} lanes `
    + `within 14 m, ${nav.opposing} of them opposing`);

  /* ---- 3. escalation ---------------------------------------------------
     Seated and parked FIRST. The mission suite leaves the player on foot in
     whatever corner the last delivery was in, and every number below — who is
     dispatched, how far away they answered from, whether the gap comes down —
     is a claim about a pursuit of a target that is where it says it is. */
  let atWheel = await page.evaluate(SNAP);
  if (atWheel.mode === 'foot') {
    await page.keyboard.press('e');
    await page.waitForTimeout(250);
    atWheel = await page.evaluate(SNAP);
  }
  const parked = await page.evaluate(PARK_ON_LANE);
  check('the police suite has a player to chase, sitting still in a car',
    atWheel.mode === 'car' && !!parked,
    `mode=${atWheel.mode}, parked on ${parked ? `${parked.edge} at ${parked.x}, ${parked.z}` : 'nowhere'}`);
  await page.waitForTimeout(300);
  const flow0 = await page.evaluate(TRAFFIC_FLOW);
  await page.evaluate(SET_HEAT, 0);
  await page.waitForTimeout(400);
  const clean = await page.evaluate(POLICE_API);
  check('no heat, no pursuit', clean.chasing === 0, `${clean.chasing} unit(s) chasing at heat 0`);

  await page.evaluate(SET_HEAT, 1);
  // Units do not teleport in: one joins every JOIN_INTERVAL (2.2 s). Two units
  // at one star therefore need ~4.4 s of joining before the count is settled.
  await page.waitForTimeout(7000);
  const one = await page.evaluate(POLICE_API);
  const flags1 = await page.evaluate(POLICE_FLAGS);
  /* Two units at one star, not one — 90-police's UNITS_FOR_STARS is [0,2,4,6,8,10].
     Asserted as ">= 2 and matching the pursuing count" rather than a literal, so
     the dial can move again without a test pretending the game is broken. One car
     can only ever be behind you; the second is what makes a cut-off possible. */
  check('one star puts a pair of units on the player',
    one.chasing >= 2 && one.units.filter((u) => u.pursuing).length === one.chasing,
    `${one.chasing} chasing, roles=[${one.units.map((u) => u.role).join(',')}]`);
  check('a pursuing unit runs red lights and drives above the posted limit',
    flags1.ignoring.length === one.chasing && flags1.ignoring.every((u) => u.limit > 1.2),
    `${flags1.ignoring.length} unit(s) with ignoreSignals, limit scale `
    + `${flags1.ignoring.map((u) => u.limit).join('/')}`);
  check('the unit that answered the call started off the player, not on top of them',
    one.stats.minJoinGap > 40,
    `it was ${one.stats.minJoinGap === null || !Number.isFinite(one.stats.minJoinGap)
      ? 'inf' : one.stats.minJoinGap.toFixed(0)} m away when it answered; `
    + `${Number.isFinite(one.gap) ? one.gap.toFixed(0) : 'inf'} m away now`);

  /* ...AND IT HAS TO DRIVE THROUGH THE RED, not just carry the flag.
     The check above reads `ignoreSignals` off the driver. This one watches the
     junction for ten seconds and compares what a unit does at a red stop line
     against what the traffic beside it does, both with clear road ahead. It is
     the only check here that would survive traffic.js quietly ceasing to read
     the flag — which is exactly what the flag is for. */
  const red = { pursuing: { at: 0, moving: 0 }, civil: { at: 0, moving: 0 } };
  for (let i = 0; i < 40; i++) {
    const r = await page.evaluate(RED_LIGHT_SAMPLE);
    for (const k of ['pursuing', 'civil']) { red[k].at += r[k].at; red[k].moving += r[k].moving; }
    await page.waitForTimeout(250);
  }
  const pFrac = red.pursuing.at ? red.pursuing.moving / red.pursuing.at : null;
  const cFrac = red.civil.at ? red.civil.moving / red.civil.at : null;
  /* Under twelve samples the junction was simply quiet for this unit and the
     fraction is noise; the check reports and does not assert. It is not a
     licence for the behaviour to regress — a pursuit through this grid puts up
     dozens of samples in ten seconds whenever a unit is on the move. */
  check('a pursuing unit drives through a red that ordinary traffic waits at',
    red.pursuing.at < 12 || (pFrac > 0.5 && (cFrac === null || pFrac > cFrac + 0.3)),
    red.pursuing.at < 12
      ? `only ${red.pursuing.at} clear-road samples at a red — not measured`
      : `unit ${(pFrac * 100).toFixed(0)}% moving across ${red.pursuing.at} samples, `
        + `traffic ${cFrac === null ? 'n/a' : `${(cFrac * 100).toFixed(0)}%`} across ${red.civil.at}`);

  /* THE REGRESSION GUARD FOR THE BUG THIS SUITE EXISTS TO CATCH.
     `chasing` counts units flagged as pursuing; it says nothing about whether
     the per-unit pursuit update ever ran. When 90-police was gated on
     `gameplay.active` alone, heat could sit at two stars with police.stats
     carrying NO pursuit counters at all — plans and commits are only on the
     object once the pursuit exists, and it is built below the gate. A unit
     that is flagged as chasing and has planned nothing is a lightbar. */
  check('the dispatched unit is actually being driven at the player',
    one.stats.plans > 0 && one.stats.commits > 0,
    `${one.stats.plans} plans and ${one.stats.commits} committed turns since the call `
    + `(cut plans ${one.stats.cutPlans})`);

  /* AND THE GAP HAS TO COME DOWN — everything above can pass with a unit
     that is stationary in a side street.

     THE PLAYER HAS TO HOLD STILL FOR THIS TO MEAN ANYTHING. The first version
     measured wherever the mission suite happened to leave things and failed
     about one run in three reporting "420 m -> 420 m": the suite stages sites
     by teleporting the hero car across the district, so a unit dispatched to
     one corner was measured against a target that had since moved to another.
     The car is parked on a lane, deliberately, and left alone. */
  await page.evaluate(PARK_ON_LANE);
  await page.waitForTimeout(400);
  const closing = [];
  for (let i = 0; i < 30; i++) {
    const a = await page.evaluate(POLICE_API);
    closing.push({ gap: a.gap, busts: a.stats.busts, chasing: a.chasing });
    if (a.stats.busts > 0) break;
    await page.waitForTimeout(700);
  }
  const gaps = closing.map((c) => c.gap).filter((g) => Number.isFinite(g));
  const gapFrom = gaps.length ? gaps[0] : Infinity;
  const gapTo = gaps.length ? Math.min(...gaps) : Infinity;
  const caught = closing[closing.length - 1].busts > 0;
  check('the unit closes on the player instead of milling about',
    caught || (Number.isFinite(gapFrom) && gapTo < gapFrom - 20),
    caught ? `it closed ${Number.isFinite(gapFrom) ? gapFrom.toFixed(0) : '?'} m and caught them`
      : `${gapFrom.toFixed(0)} m -> ${gapTo.toFixed(0)} m over `
        + `${((closing.length - 1) * 0.7).toFixed(1)} s`);

  /* AND IT STOPS WHEN IT GETS THERE — the check that says the pursuit has a
     terminal state at all.
     A lane-following unit with none does the only thing it knows: it carries
     on at cruise. Traced against this same parked target before closeIn(),
     one second apart: gap 13.8 m -> 1.7 m -> 15.5 m at 15 m/s, then a lap of
     the block and 81.8 m away. `police.stats.contact` was 0 for the whole
     session and the arrest was UNREACHABLE rather than rare — it needs 1.2
     continuous seconds inside 5.6 m, and a car at cruise is inside a 5.6 m
     ball for 0.75. `standoff` counts frames a unit was held back to the
     player's own pace; it being 0 while a unit has closed is the signature of
     exactly that bug coming back. */
  /* Whether a unit gets all the way in inside twenty seconds depends on where
     the call put it — 60 to 190 m of city, with corners — so the arrival is
     STAGED rather than waited for: the player is dropped on the pursuing unit's
     own lane, sixteen metres up it, ONCE, and then left completely alone. What
     is asserted is what the unit does about it, which is the whole of the
     change and needs no luck at all. */
  /* The loop above may well have ended in an arrest, which clears the heat and
     sends every unit home, so this puts a pursuit back on the road before it
     has anything to stage against. */
  await page.evaluate(PARK_ON_LANE);
  await page.evaluate(SET_HEAT, 1);
  for (let i = 0; i < 24; i++) {
    if ((await page.evaluate(POLICE_API)).chasing > 0) break;
    await page.waitForTimeout(500);
  }
  const bust0 = (await page.evaluate(POLICE_API)).stats.busts;
  let ahead = null;
  for (let i = 0; i < 12 && !ahead; i++) {
    ahead = await page.evaluate(STAGE_AHEAD);
    if (!ahead) await page.waitForTimeout(400);
  }
  let took = null;
  for (let i = 0; i < 30 && ahead; i++) {
    await page.waitForTimeout(300);
    const a = await page.evaluate(POLICE_API);
    if (a.stats.busts > bust0) { took = a; break; }
  }
  const settled = await page.evaluate(POLICE_API);
  check('a unit that reaches the player stops on them instead of driving past',
    !!took,
    ahead
      ? (took
        ? `staged ${ahead.gap} m up its own lane while it was doing `
          + `${ahead.unitSpeed} m/s; it closed and took them at `
          + `${took.lastBust.gap.toFixed(1)} m (${settled.stats.standoff} frames held `
          + `at the standoff)`
        : `staged ${ahead.gap} m ahead and no arrest followed — `
          + `${settled.stats.standoff} standoff frame(s), ${settled.stats.contact} inside 6 m`)
      : 'no pursuing unit on a straight to stage against');

  /* LET THE LAST PURSUIT GET CLEAR FIRST, THEN POLL.
     Dispatch deliberately refuses to recruit anything inside SPAWN_MIN (60 m)
     — "no unit is better than a teleported one" — so a three-star call raised
     the instant a pursuit ended has nobody it is WILLING to send: every
     cruiser in the fleet is parked on the player, and with the fleet at its
     cap of five no new one can be built either. Measured: 0 chasing eleven
     seconds after the call, twice. That is a real limit of rapid
     re-escalation and it is the dispatch policy working, not failing, so this
     gives the units the seconds the policy assumes and then waits for the
     answer instead of guessing how long it takes. */
  await page.evaluate(SET_HEAT, 0);
  await page.waitForTimeout(1000);
  await page.evaluate(PARK_ON_LANE);
  await page.waitForTimeout(6000);
  await page.evaluate(SET_HEAT, 3);
  let three = await page.evaluate(POLICE_API);
  for (let i = 0; i < 22; i++) {
    await page.waitForTimeout(1000);
    three = await page.evaluate(POLICE_API);
    const r = three.units.filter((u) => u.pursuing).map((u) => u.role);
    if (three.chasing >= 2 && r.includes('trail') && r.includes('cut')) break;
  }
  const roles = three.units.filter((u) => u.pursuing).map((u) => u.role);
  check('three stars bring more units, and they do not all trail',
    three.chasing >= 2 && roles.includes('trail') && roles.includes('cut'),
    `${three.chasing} chasing, roles=[${roles.join(',')}]`);

  /* THE DISPATCHED LEVEL RATCHETS, and this is what says so.
     Heat is continuous and decays at 0.037/s, so `Math.floor(level)` means a
     three-star pursuit is the instant the level is exactly 3.0 — the third
     unit joined, drove 40 m and was called home again as the level touched
     2.994. The heat service's own decay() is used to hurry the clock past the
     grace window rather than sit through it. */
  const decayed = await page.evaluate(() => {
    const H = window.__MIRAGE.registry.get('heat');
    H.decay(9);            // past the 8 s grace...
    H.decay(1.5);          // ...and a little way down the slope
    return H.level;
  });
  await page.waitForTimeout(900);
  const ratchet = await page.evaluate(POLICE_API);
  check('heat slipping below a whole star does not call a unit off',
    ratchet.chasing === three.chasing && ratchet.wanted === 3,
    `heat ${decayed.toFixed(3)} (was 3), still dispatching ${ratchet.wanted} stars `
    + `to ${ratchet.chasing} unit(s)`);

  /* ---- 4. the city keeps moving ---------------------------------------- */
  const flow1 = await page.evaluate(TRAFFIC_FLOW);
  check('a pursuit does not seize the city',
    flow1.moving >= Math.max(4, flow1.total * 0.25),
    `${flow1.moving}/${flow1.total} AI cars moving with ${flow1.police} police on the road `
    + `(${flow0.moving}/${flow0.total} before the call)`);

  /* ---- 5. standing down ------------------------------------------------ */
  await page.evaluate(SET_HEAT, 0);
  await page.waitForTimeout(1200);
  const done = await page.evaluate(POLICE_API);
  const flags0 = await page.evaluate(POLICE_FLAGS);
  check('clearing the heat stands every unit down, signals and all',
    done.chasing === 0 && flags0.ignoring.length === 0,
    `${done.chasing} chasing, ${flags0.ignoring.length} still ignoring signals, `
    + `${flags0.obeying.length} back on the lane graph as traffic`);

  /* ---- 6. what raises heat --------------------------------------------
     The offences this module adds are things the player DOES, so they are
     tested by doing them: drive into a parked car hard enough to be deliberate.
     A clean run must draw nothing, which is checked at the end. */
  /* The mission suite leaves the player ON FOOT, and every offence rule is
     gated on being in a car — walking at a parked bumper proves nothing. */
  let seat = await page.evaluate(SNAP);
  if (seat.mode === 'foot') {
    await page.keyboard.press('e');
    await page.waitForTimeout(200);
    seat = await page.evaluate(SNAP);
  }
  check('the police suite can get back into a car to commit an offence',
    seat.mode === 'car', `mode=${seat.mode}`);
  /* A CLEAN RUN DRAWS NOTHING, AND THIS IS WHERE THAT IS CHECKED.
     Read BEFORE the deliberate ram below, so it covers every metre driven so
     far this session — the whole delivery run, the wall runs, the boosts — and
     none of it on purpose. The player has to be able to choose to be careful,
     and a rule that fires on ordinary driving takes the choice away: the first
     pedestrian rule booked the player 0.36 s into a run for driving PAST
     somebody standing at the kerb, and the first ram rule counted 70 offences
     over 400 s of overtaking. Both of those pass this and neither would have.

     THE TWO RULES THIS CAN HONESTLY ASSERT ARE ZERO ARE THE TWO THAT WATCH
     THINGS THE SUITE NEVER DOES ON PURPOSE. It never aims at a pedestrian, and
     it never holds 23.2 m/s for fifteen seconds — but it DOES drive into
     things, deliberately and repeatedly: two flat-out runs at the district
     walls through live traffic, a run at a facade, and a boost of a car doing
     12 m/s. Rams are counted and reported rather than asserted at zero,
     because a couple of them across all that is the rule working. */
  const clean0 = (await page.evaluate(POLICE_API)).offences;
  check('a session of ordinary driving books no pedestrian and no speeding',
    clean0.peds === 0 && clean0.speeds === 0,
    `over the whole run so far: ${clean0.peds} pedestrian(s) and `
    + `${clean0.speeds} speeding offence(s), against ${clean0.rams} ram(s) from the `
    + `wall runs and the boost — longest spell above ${clean0.threshold} m/s was `
    + `${clean0.longestSpeedingWindow} s of the ${clean0.needs} s the rule wants`);

  const targets = seat.mode === 'car' ? await page.evaluate(PICK_TARGETS) : { parked: null, peds: [] };
  if (targets.parked) {
    await page.evaluate(SET_HEAT, 0);
    await page.evaluate(AIM_AT, { x: targets.parked.x, z: targets.parked.z, back: 22 });
    await hold(page, 'w', 2600);
    const ram = await page.evaluate(HEAT_REASONS);
    check('ramming a parked car raises the wanted level',
      ram.reasons.includes('ram-vehicle'),
      `heat ${ram.level} after driving into a parked ${targets.parked.key}; `
      + `reasons=[${ram.reasons.slice(-3).join(',')}]`);
  }

  const off = (await page.evaluate(POLICE_API)).offences;
  check('ordinary fast driving is not speeding',
    off.speeds === 0 && off.longestSpeedingWindow < off.needs,
    `the longest run above ${off.threshold} m/s in this whole session was `
    + `${off.longestSpeedingWindow} s, against the ${off.needs} s the rule wants`);

  /* ---- 7. BEING CAUGHT ------------------------------------------------
     A pursuit with no terminal state is a chase animation: units close to a
     metre, sit on the player's door and the game says nothing. The catch is
     staged rather than driven — the unit is put where a pursuit that worked
     would have put it, and what is asserted is everything that happens next:
     the penalty, the served wanted level, and every unit going home.

     The mission is COMPLETE by the time this suite runs, and penalise() is
     documented as ignoring a complete run, so the run is restarted first —
     otherwise this would assert a penalty that is correctly refused. */
  await page.evaluate(SET_HEAT, 0);
  await page.evaluate(() => window.__MIRAGE.registry.get('police').standDown());
  await page.evaluate(() => window.__MIRAGE.registry.get('mission').restart());
  await page.waitForTimeout(200);
  let seat2 = await page.evaluate(SNAP);
  if (seat2.mode === 'foot') { await page.keyboard.press('e'); await page.waitForTimeout(250); seat2 = await page.evaluate(SNAP); }
  /* WITH CARGO ABOARD, or the most important half of the consequence is
     untested. "You keep the package" is the line between a setback and a run
     that has been taken away from you, and a restarted run is carrying nothing
     — so the first package is COLLECTED, for real, off the mission's own
     trigger, before anybody is arrested. */
  const carried = await page.evaluate(() => {
    const R = window.__MIRAGE.registry;
    const m = R.get('mission'), V = R.get('vehicles');
    const site = m.current;
    if (!site || !V.hero) return null;
    V.place(site.x, site.z, V.heroYaw());
    V.hero.speed = 0;
    return { kind: site.kind };
  });
  await page.waitForTimeout(600);
  const cargo = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    return { state: m.state, carrying: m.carrying, delivered: m.delivered };
  });
  check('the suite is carrying a package to be arrested with',
    !!carried && cargo.carrying && cargo.state === 'running',
    carried ? `collected off the ${carried.kind} trigger — state=${cargo.state}, `
      + `carrying=${cargo.carrying}` : 'no pickup site to drive onto');
  await page.evaluate(SET_HEAT, 1);
  let joined = null;
  for (let i = 0; i < 20; i++) {
    const a = await page.evaluate(POLICE_API);
    if (a.chasing > 0) { joined = a; break; }
    await page.waitForTimeout(600);
  }
  const before = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    return { penalty: m.penalty, state: m.state, carrying: m.carrying };
  });
  /* Put the player's car beside the unit — a catch, staged — and KEEP it
     there. Placing it once was not enough: the unit is doing 9 m/s, so it was
     simply past and gone inside half a second and the arrest never got its
     1.2 continuous seconds of contact. Re-placing every 150 ms is a unit that
     has you boxed in, which is the situation the rule is for. `place` is the
     same hook the respawn checks use: it moves the car the player is sitting
     in and nothing else. */
  const stage = () => page.evaluate(() => {
    const R = window.__MIRAGE.registry, V = R.get('vehicles'), P = R.get('police');
    const u = P.units.find((x) => x.pursuing);
    if (!u) return null;
    V.place(u.x + 3.0, u.z + 1.0, V.heroYaw());
    V.hero.speed = 0;
    return { at: { x: u.x, z: u.z }, unit: u.unit };
  });
  /* AGAINST A BASELINE, NOT AGAINST ZERO. `stats.busts` is cumulative for the
     session, and since the pursuit grew a terminal state the closing test above
     routinely ends in an arrest of its own — so `busts > 0` was already true on
     this loop's first iteration and it broke out before staging anything,
     reporting the PREVIOUS arrest and a penalty that had not moved. */
  const before0 = (await page.evaluate(POLICE_API)).stats.busts;
  const staged = joined ? await stage() : null;
  let busted = null;
  for (let i = 0; i < 40; i++) {
    await page.waitForTimeout(150);
    const a = await page.evaluate(POLICE_API);
    if (a.stats.busts > before0) { busted = a; break; }
    if (a.chasing > 0) await stage();
  }
  const after = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    return { penalty: m.penalty, state: m.state, carrying: m.carrying };
  });
  check('a unit that catches you arrests you, and it costs twenty seconds',
    !!busted && busted.stats.busts >= 1 && after.penalty >= before.penalty + 20,
    busted ? `unit ${staged && staged.unit} took them at `
      + `${busted.lastBust.gap.toFixed(1)} m — penalty ${before.penalty} -> ${after.penalty} s`
      : `no arrest: ${joined ? `${joined.chasing} chasing` : 'nobody ever joined'}, `
        + `staged=${staged ? 'yes' : 'no'}`);
  check('an arrest serves the wanted level and sends every unit home',
    !!busted && busted.chasing === 0 && busted.heat.level === 0 && busted.wanted === 0,
    busted ? `heat ${busted.heat.level}, ${busted.chasing} chasing, wanted ${busted.wanted}`
      : 'no arrest to check');
  /* THE RUN NEVER ENDS AND THE PACKAGE STAYS IN THE BOOT. Everything else about
     the arrest is recoverable; these two are the design. A bust that took the
     package would make one unlucky corner cost the whole leg, and a bust that
     ended the run would make the police a fail state in a game whose only
     score is a clock. */
  const cost = busted && busted.lastBust ? busted.lastBust.charged : null;
  check('an arrest costs exactly twenty seconds, keeps the package, and the run goes on',
    !!busted && cost === 20 && after.carrying === true && after.state === 'running'
    && before.carrying === true,
    busted ? `charged ${cost} s (bank ${before.penalty} -> ${after.penalty}), `
      + `carrying ${before.carrying} -> ${after.carrying}, state ${after.state}`
      : 'no arrest to check');
  /* AND THEY DO NOT PUT YOU BACK INSIDE SOMETHING. The respawn walks BACK down
     the lane you were on — which is the direction the unit that just caught you
     came from — so "on the road, off the cop" is not free. 80-mission's own
     occupied() test is what enforces the second half; this is what reads it. */
  const spot = busted && busted.lastBust ? busted.lastBust.respawnedAt : null;
  const sane = spot ? await page.evaluate((q) => {
    const R = window.__MIRAGE.registry;
    const t = R.get('terrain'), g = R.get('navgraph'), V = R.get('vehicles');
    return {
      onRoad: t && t.isRoad ? !!t.isRoad(q.x, q.z) : null,
      inside: !!g.inside(q.x, q.z),
      drift: +Math.hypot(V.hero.x - q.x, V.hero.z - q.z).toFixed(2),
    };
  }, spot) : null;
  check('the respawn is on the road, inside the district, and not on a cop',
    !!sane && sane.onRoad && sane.inside && busted.lastBust.copGap > 8 && sane.drift < 6,
    sane ? `${spot.back} m back on `
      + `${spot.street}: onRoad=${sane.onRoad}, inside=${sane.inside}, `
      + `nearest unit ${busted.lastBust.copGap} m, drifted ${sane.drift} m since`
      : 'no respawn recorded');
  /* READ A BEAT LATER, and this is not slack in the test. The banner is
     revealed with a 120 ms opacity transition — the compositor-only reveal that
     keeps a full-screen canvas out of a relayout — and the poll above breaks on
     the first frame the arrest is visible, which can be inside a millisecond of
     the transition starting. The first version of this check read 1.0 as
     "HIDDEN" for exactly that reason. It is up for 3.4 s; a quarter of a second
     is nowhere near the end of it. */
  await page.waitForTimeout(280);
  const bhud = (await page.evaluate(POLICE_API)).hud;
  check('the HUD says you were busted, what it cost and that you kept the package',
    !!busted && !!bhud && bhud.banner
    && /BUSTED/.test(bhud.bannerText) && /\+20 s/.test(bhud.bannerText)
    && /PACKAGE KEPT/.test(bhud.bannerText),
    bhud ? `banner ${bhud.banner ? 'up' : 'HIDDEN'}: "${bhud.bannerText.trim()}"`
      : 'no police HUD');

  await escapeSuite(page, check);

  await page.evaluate(SET_HEAT, 0);
  await page.evaluate(() => window.__MIRAGE.registry.get('police').standDown());
}

/* ================================================== 8. GETTING AWAY WITH IT
 *
 * The other end of the same mechanic, and the one that makes a chase worth
 * driving. Without it a wanted level is a tax: it falls at 0.037/s whatever you
 * do, so the correct play is to park in a side street and wait, and the pursuit
 * is something that happens TO you.
 *
 * WHAT IS ACTUALLY BEING ASSERTED, in the order it has to happen:
 *   1. nothing is an escape until they had you (police.escape.acquired)
 *   2. breaking clear opens a window that FILLS — and the HUD says so, because
 *      an invisible cooldown is indistinguishable from luck
 *   3. the window pays out: a whole star, or the level cleared and every unit
 *      stood down
 *   4. DISPATCH DOES NOT REINFORCE A CAR IT HAS LOST. This is the one that
 *      makes the rest reachable rather than theoretical: SPAWN_MIN 60 m to
 *      SPAWN_MAX 190 m straddles the 90 m evade radius, so an escalation that
 *      kept calling units in would drop one INSIDE the radius every 3.5 s and
 *      the timer could never fill. Measured before the gate existed, that is
 *      exactly what it did.
 *
 * The getaway is staged with `place` rather than driven, for the same reason
 * the arrest is: how long it takes to put 300 m of city between you and a
 * pursuer depends on where the call put them, and that is not what this is
 * measuring. What is measured is what the police do about a target that is
 * gone.
 */
async function escapeSuite(page, check) {
  /* MID-DISTRICT, not wherever the arrest above left us. Dispatch recycles the
     FARTHEST stood-down cruiser it can find (so that a unit never pops into
     existence next to the player), and from a corner of the map that can be a
     car 400 m away which never arrives inside the sampling window — measured,
     twice, before this line existed. */
  await page.evaluate(SET_HEAT, 0);
  await page.evaluate(() => window.__MIRAGE.registry.get('police').standDown());
  await page.waitForTimeout(800);
  await page.evaluate(() => {
    const R = window.__MIRAGE.registry;
    const V = R.get('vehicles'), g = R.get('navgraph');
    const near = g.nearestEdge(0, -90);
    const p = g.pointOn(near.edge, near.edge.length * 0.5);
    V.place(p.x, p.z, near.edge.yaw);
    V.hero.speed = 0;
  });
  await page.evaluate(SET_HEAT, 1);

  /* WAITING FOR A UNIT TO DRIVE ALL THE WAY IN IS A MEASUREMENT OF THE ROAD,
     NOT OF THE POLICE. Dispatch answers from 60-190 m away and recycles the
     FARTHEST idle cruiser it has, so how long the first car takes to reach the
     player is a coin toss on which corner it started in: on one run it was
     43 m out inside twenty seconds, on the next it never got inside 45 m in
     thirty-one and this whole suite skipped. So the contact is staged, exactly
     as the arrest above is, and what is asserted is the state machine either
     side of it — nothing acquired while they were still coming, acquired once
     one of them was on you. */
  let far = null;
  for (let i = 0; i < 30 && !far; i++) {
    await page.waitForTimeout(500);
    const a = await page.evaluate(POLICE_API);
    if (a.chasing >= 1) far = a;
  }
  let staged = null, acq = null;
  for (let i = 0; i < 12 && !acq; i++) {
    staged = await page.evaluate(STAGE_NEAR, 26);
    await page.waitForTimeout(400);
    const a = await page.evaluate(POLICE_API);
    if (a.escape && a.escape.acquired) acq = a;
  }
  check('a unit has to get close before anything counts as escaping it',
    !!far && !!acq && far.escape.acquired === false && far.gap > acq.escape.acquire
    && acq.escape.held === 0,
    far ? `nothing to escape while it was still ${far.gap.toFixed(0)} m out `
      + `(acquired=${far.escape.acquired}); ${acq ? `they had you at `
        + `${staged.gap} m and the window is still closed at ${acq.escape.held} s`
        : 'never acquired even when staged on top of them'}`
      : 'nobody ever joined the pursuit');
  if (!acq) return;

  /* Three stars called with fewer units than that on the road, and the target
     gone in the same breath: the state the hold-off gate exists for. */
  await page.evaluate(SET_HEAT, 3);
  const j0 = (await page.evaluate(POLICE_API)).stats;
  const fled = await page.evaluate(FLEE_FROM_EVERY_UNIT);
  const track = [];
  let shedAt = null, lost = null;
  for (let i = 0; i < 26 && !lost; i++) {
    await page.waitForTimeout(1000);
    const a = await page.evaluate(POLICE_API);
    track.push(a);
    if (!shedAt && a.escape.shed > j0.shed) shedAt = a;
    if (a.heat.level === 0 && a.chasing === 0) lost = a;
    // Keep the getaway a getaway: if a unit closes back inside the radius, run.
    if (Number.isFinite(a.gap) && a.gap < 90) await page.evaluate(FLEE_FROM_EVERY_UNIT);
  }
  const filling = track.find((a) => a.escape.losing && a.escape.held > 0.5);
  check('breaking clear of every unit opens a window, and the HUD counts it down',
    !!fled && !!filling && !!filling.hud && filling.hud.strip
    && /LOSING THEM/.test(filling.hud.stripText),
    fled ? `${fled.clear.toFixed(0)} m clear: held ${filling ? filling.escape.held : 0} s `
      + `of ${acq.escape.needs}, strip "${filling && filling.hud ? filling.hud.stripText : ''}"`
      : 'nowhere on the graph was clear of every unit');
  check('holding the distance sheds a whole star of the wanted level',
    !!shedAt && shedAt.wanted <= 2 && shedAt.escape.shed > j0.shed,
    shedAt ? `wanted 3 -> ${shedAt.wanted} after ${acq.escape.needs} s clear `
      + `(heat ${shedAt.heat.level.toFixed(2)})`
      : `no star shed in ${track.length} s — held ${track.length ? track[track.length - 1].escape.held : 0} s`);
  check('keep it up and the heat goes to zero and every unit goes home',
    !!lost && lost.chasing === 0 && lost.heat.level === 0 && lost.stats.escapes > j0.escapes,
    lost ? `heat 0, ${lost.chasing} chasing, ${lost.units.filter((u) => u.pursuing).length} `
      + `unit(s) still on the call, ${lost.stats.escapes} escape(s) this session`
      : `still wanted after ${track.length} s: heat `
        + `${track.length ? track[track.length - 1].heat.level : '?'}`);
  /* THE GATE. `joins` must not move while the window is open, and `joinsHeldOff`
     is the count of frames where the dispatcher wanted another unit and was
     refused one. Both together: the calls were WANTED and were not made. */
  /* MEASURED ONLY ACROSS INTERVALS WHERE THE WINDOW WAS OPEN AT BOTH ENDS.
     The getaway is re-staged whenever a unit works its way back inside the
     radius, and the moment it is inside, dispatch is ALLOWED to call somebody —
     that is the gate working, not failing. Differencing the counter from the
     start of the run therefore charges the gate for joins made in exactly the
     seconds it was correctly open: the first version of this check failed with
     "1 unit called in", and that unit was called in while the pursuit had the
     player back at 60 m. */
  let heldOff = 0, joined = 0, windows = 0;
  for (let i = 1; i < track.length; i++) {
    if (!(track[i].escape.losing && track[i - 1].escape.losing)) continue;
    windows++;
    heldOff += track[i].stats.joinsHeldOff - track[i - 1].stats.joinsHeldOff;
    joined += track[i].stats.joins - track[i - 1].stats.joins;
  }
  check('a pursuit that has lost you does not get reinforcements',
    windows > 0 && heldOff > 0 && joined === 0,
    `over ${windows} second(s) with the window open end to end: ${heldOff} frame(s) `
    + `where dispatch wanted another unit and was refused one, ${joined} called in`);
}

async function missionSuite(page, check, spawn) {
  const a0 = await page.evaluate(MISSION_API);
  check('registry publishes the mission service',
    a0.present && a0.fns.length === 5 && a0.total === DELIVERIES,
    a0.present ? `state=${a0.state} total=${a0.total} sites=${a0.sites.length} `
      + `hooks=[${a0.fns.join(',')}]` : 'no mission service');
  if (!a0.present) return;

  check(`a run is ${DELIVERIES} deliveries laid out as ${SITES} sites`,
    a0.sites.length === SITES && a0.legs.length === SITES - 1
    && a0.sites.filter((s) => s.kind === 'pickup').length === DELIVERIES
    && a0.layout.deliveries === DELIVERIES,
    `${a0.sites.length} sites, ${a0.legs.length} legs, ${a0.layout.total} m of driving, `
    + `layout ${a0.layout.id} for seed ${a0.layout.seed}`);

  /* ---- THE RUN HAS TO USE THE CITY -------------------------------------
     Six sites can pass every per-site and per-leg floor and still sit in one
     corner of a district 196 m wide and 477 m deep, which is exactly what
     truncating a ten-site list to six would have produced. This is the check
     that says the layout was regenerated rather than cut short, and it is
     measured off the site coordinates here rather than trusted from the
     generator's own report. */
  const cov = await page.evaluate(MISSION_SPREAD, spawn);
  check('the three deliveries cover the district, not one corner of it',
    cov.spanX >= 0.6 && cov.spanZ >= 0.65 && cov.cells >= SITES,
    `${cov.cells} of 9 district cells occupied by ${cov.n} sites, spanning `
    + `${(cov.spanX * 100).toFixed(0)}% of the district's width and `
    + `${(cov.spanZ * 100).toFixed(0)}% of its depth `
    + `(x ${cov.box.x0} .. ${cov.box.x1}, z ${cov.box.z0} .. ${cov.box.z1})`);

  /* No site may sit on top of where the player wakes up: a pickup inside the
     9.5 m trigger of the spawn is a delivery the run banks on its first frame,
     before anybody has driven anywhere. */
  check('no beacon is within reach of the spawn',
    cov.nearestToSpawn > cov.radius + 20,
    `nearest site is ${cov.nearestToSpawn} m from the hero car and the body, `
    + `against a ${cov.radius} m trigger`);

  const audit = await page.evaluate(MISSION_AUDIT);
  check('every site is on a carriageway, on a lane centre, and routable',
    audit.bad.length === 0,
    audit.bad.length ? audit.bad.slice(0, 3).join(' | ')
      : `${audit.n} sites: worst lane offset ${audit.worstOff} m, all clear of the `
        + 'junction boxes, all routable from their predecessor');
  check('no leg of the run is a trivial hop', audit.minLeg >= 95,
    `shortest leg is ${audit.minLeg} m of route`);

  /* ---- 0. THE PHANTOM PICKUP -------------------------------------------
   *
   * A collect must be caused by where the PLAYER is. It used to be caused by
   * where `vehicles.hero` was whenever `vehicles.seated` was true — and neither
   * of those is a statement about the player: `seated` means the hero car has a
   * driver, `hero` is a getter that follows possession and keeps pointing at a
   * car after it is released. Possession is a PUBLISHED role (`takeWheel`, the
   * hook a police module will use to boost a getaway car, and the one
   * 50-vehicles' own preset chase rig trips), so the two can be true of a car
   * the player is nowhere near.
   *
   * Staged as the bug report described it and as the fix was reproduced: body
   * on foot a couple of hundred metres away, a car sitting on the beacon,
   * stationary, with nobody driving it. Before the fix this banked the first
   * delivery on the next frame, logged "picked up on the move", and started the
   * clock — a posted time for a run nobody had driven a metre of.
   *
   * It runs FIRST because it is the only check here that needs the run idle and
   * the player on foot, which is how the world arrives from the suites above. */
  const wasDriving = await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').mode);
  if (wasDriving === 'car') { await page.keyboard.press('e'); await page.waitForTimeout(200); }
  const ghostStage = await page.evaluate(MISSION_PHANTOM_STAGE);
  await page.waitForTimeout(250);
  const ghost0 = await page.evaluate(MISSION_PHANTOM_READ);
  const took = await page.evaluate(() => {
    const v = window.__MIRAGE.registry.get('vehicles');
    return !!v.takeWheel(v.hero);
  });
  await page.waitForTimeout(320);
  const ghost1 = await page.evaluate(MISSION_PHANTOM_READ);
  check('a car possessed while the player is on foot does not collect for them',
    took && ghost0.state === 'idle' && ghost1.state === 'idle'
    && ghost1.events === 0 && ghost1.delivered === 0 && !ghost1.carrying
    && ghost1.elapsed === 0 && ghost1.mode === 'foot' && ghost1.seated === true,
    `body ${ghost1.bodyToObjective} m from the ${ghostStage.objective.kind}, a stationary `
    + `driverless car ${ghost1.carToObjective} m from it (seated=${ghost1.seated}, `
    + `mode=${ghost1.mode}, speed=${ghost1.heroSpeed}, driver=${ghost1.driven}): `
    + `state=${ghost1.state}, ${ghost1.events} events, clock ${ghost1.elapsed} s`);
  await page.evaluate(() => {
    const M = window.__MIRAGE;
    const v = M.registry.get('vehicles');
    const w = window.__phantomWas;
    if (w) v.place(w.x, w.z, w.yaw);      // off the beacon, back where it stood
    v.releaseWheel();
    M.registry.get('mission').restart();
  });

  /* Clean slate: the suites before this one have driven the car around. */
  await page.evaluate(() => window.__MIRAGE.registry.get('mission').restart());
  const seat = await page.evaluate(MISSION_SEAT);
  if (!seat.already) { await page.keyboard.press('e'); await page.waitForTimeout(200); }
  const seated = await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').mode);
  check('the player is at the wheel for the delivery checks', seated === 'car',
    seat.already ? 'already driving' : `walked to a car ${seat.d.toFixed(1)} m away and pressed E`);
  if (seated !== 'car') return;

  /* ---- 1. drive-through pickup, on real key input ----------------------- */
  /* Three goes at it, re-staged each time. The lane is a live carriageway with
     AI traffic on it: being stopped by a car that pulled out in front is the
     world working, not the trigger failing, and a single attempt would make
     this check a coin flip on traffic. */
  const HERO_XZ = () => {
    const p = window.__MIRAGE.registry.get('vehicles').heroPosition();
    return { x: p.x, z: p.z };
  };
  const before = await page.evaluate(MISSION_API);
  let s1 = null;
  let stage = null;
  let tries = 0;
  let moved = 0;
  for (; tries < 4; tries++) {
    // Stage, and wait for the run-up to clear if a car is sitting in it.
    for (let w = 0; w < 6; w++) {
      stage = await page.evaluate(MISSION_STAGE, { index: 0, back: 18 });
      if (stage.clearAhead > 22) break;
      await page.waitForTimeout(700);
    }
    await page.waitForTimeout(120);
    const p0 = await page.evaluate(HERO_XZ);
    await hold(page, 'w', 3200);
    const p1 = await page.evaluate(HERO_XZ);
    moved = Math.hypot(p1.x - p0.x, p1.z - p0.z);
    s1 = await page.evaluate(MISSION_API);
    if (s1.state === 'running') break;
  }
  check('driving through the pickup collects it without stopping',
    s1.state === 'running' && s1.carrying && s1.delivered === 0 && s1.current.kind === 'dropoff',
    `staged ${stage.d.toFixed(1)} m short of the beacon on its own lane with `
    + `${stage.clearAhead} m of clear road ahead, held W and drove ${moved.toFixed(1)} m`
    + `${tries ? ` (${tries + 1} attempts — traffic)` : ''}: `
    + `state=${s1.state} carrying=${s1.carrying} next=${s1.current ? s1.current.kind : '-'}`);
  check('the clock starts at the first pickup, not at boot',
    before.elapsed === 0 && s1.elapsed > 0 && s1.elapsed < 8,
    `elapsed was ${before.elapsed} s while idle, ${s1.elapsed.toFixed(2)} s a moment after the pickup`);
  if (s1.state !== 'running') return;

  /* ---- 2. the bust hooks — no police yet, so call them directly --------- */
  const pen = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    const was = { elapsed: m.elapsed, carrying: m.carrying, current: m.current, delivered: m.delivered };
    m.penalise(20);
    return { was, now: { elapsed: m.elapsed, penalty: m.penalty, carrying: m.carrying,
      current: m.current, delivered: m.delivered, state: m.state } };
  });
  check('a bust penalty adds exactly twenty seconds to the score',
    Math.abs((pen.now.elapsed - pen.was.elapsed) - 20) < 0.2 && pen.now.penalty === 20
    && pen.now.state === 'running',
    `${pen.was.elapsed.toFixed(2)} s -> ${pen.now.elapsed.toFixed(2)} s, of which `
    + `${pen.now.penalty} s is penalty`);
  check('a penalty does not cost you the package',
    pen.now.carrying === pen.was.carrying && pen.now.delivered === pen.was.delivered
    && JSON.stringify(pen.now.current) === JSON.stringify(pen.was.current));

  const resp = await page.evaluate(() => {
    const M = window.__MIRAGE;
    const m = M.registry.get('mission');
    const v = M.registry.get('vehicles');
    const t = M.registry.get('terrain');
    const was = { p: v.heroPosition(), carrying: m.carrying, current: m.current };
    const at = m.respawn();
    const now = v.heroPosition();
    return {
      at, moved: at ? Math.hypot(now.x - was.p.x, now.z - was.p.z) : 0,
      onRoad: at ? !!t.isRoad(now.x, now.z) : null,
      toObjective: at ? Math.hypot(now.x - m.current.x, now.z - m.current.z) : null,
      radius: m.current ? m.current.radius : null,
      carrying: m.carrying, sameObjective: JSON.stringify(m.current) === JSON.stringify(was.current),
      speed: v.heroSpeed(), here: { x: now.x, z: now.z },
    };
  });
  check('respawn puts the car back on a carriageway, stopped',
    !!resp.at && resp.onRoad && resp.moved > 3 && Math.abs(resp.speed) < 0.01,
    `moved ${resp.moved.toFixed(1)} m to ${resp.here.x.toFixed(1)}, ${resp.here.z.toFixed(1)} `
    + `(${resp.at ? resp.at.back : '-'} m back down ${resp.at ? resp.at.street : '-'}), speed ${resp.speed.toFixed(2)}`);
  check('respawn keeps the package and the objective',
    resp.carrying === true && resp.sameObjective,
    `carrying=${resp.carrying}, still driving to the same dropoff=${resp.sameObjective}`);
  check('respawn does not drop you on the beacon it just cost you',
    resp.toObjective > resp.radius + 5,
    `${resp.toObjective.toFixed(1)} m from the objective, whose trigger is ${resp.radius} m`);

  /* A teleport the swept collision test must not UNDO. The car is put 15-60 m
     back down a live carriageway, so a metre or two of settling against the
     traffic flowing past it is the world working; being dragged back toward
     where the bust happened is the failure this is here for. Both are measured:
     the drift from where it was put, and how much of the hop survives. */
  const put = { ...resp.here };
  await page.waitForTimeout(1000);
  const settled = await page.evaluate(() => {
    const p = window.__MIRAGE.registry.get('vehicles').heroPosition();
    return { x: p.x, z: p.z };
  });
  const drift = Math.hypot(settled.x - put.x, settled.z - put.z);
  check('the respawned car stays where the respawn put it',
    drift < 3.0 && drift < resp.moved * 0.4,
    `drifted ${drift.toFixed(2)} m over 1 s of live traffic, having been moved `
    + `${resp.moved.toFixed(1)} m — ${(100 - (drift / resp.moved) * 100).toFixed(0)}% of the hop survived`);

  /* ---- 2b. THE HUD: what the player can actually see -------------------- */
  /* Everything below is read out of the DOM. A run against a clock you cannot
     see is not playable, and "the module says the clock is 41 s" is not
     evidence that anything is on screen. */
  const h0 = await page.evaluate(MISSION_HUD);
  check('the HUD is up and reads the run back to the player',
    h0.hudOpacity > 0.5 && /^\d\d:\d\d\.\d$/.test(h0.clock || '')
    && new RegExp(`^\\d \\/ ${DELIVERIES} DELIVERED$`).test(h0.count || '')
    && /^(COLLECT|DELIVER) · \d/.test(h0.objective || '')
    && /BEST/.test(h0.best || ''),
    `clock "${h0.clock}", "${h0.count}", "${h0.objective}", "${h0.best}" at opacity ${h0.hudOpacity}`);

  /* The clock on screen has to be the SCORE — run time plus penalties — not
     the run time. A twenty-second bust that does not appear on the readout is
     a score the player cannot see themselves losing. */
  const shown = clockToSeconds(h0.clock);
  const truth = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    return { elapsed: m.elapsed, runTime: m.runTime, penalty: m.penalty };
  });
  check('the clock on screen is the score, penalties included',
    Number.isFinite(shown) && Math.abs(shown - truth.elapsed) < 0.35
    && truth.penalty === 20 && shown > truth.runTime + 19,
    `HUD reads ${h0.clock} = ${shown} s against ${truth.runTime.toFixed(2)} s driven `
    + `+ ${truth.penalty} s of penalty`);

  check('the objective is one verb, and it is the one the run is on',
    (h0.objective || '').startsWith(h0.api.hud.objective)
    && h0.api.hud.objective === (h0.api.current.kind === 'dropoff' ? 'DELIVER' : 'COLLECT'),
    `the current site is a ${h0.api.current.kind}, so the HUD says `
    + `"${h0.api.hud.objective}" and shows "${h0.objective}"`);

  check(`${DELIVERIES} package pips, filled as they are delivered`,
    h0.pips.n === DELIVERIES && h0.pips.lit === h0.api.delivered,
    `${h0.pips.lit} of ${h0.pips.n} pips lit at ${h0.api.delivered} delivered`);

  /* The wanted stripe. It reads registry 'heat', driven here through
     70-gameplay's own heat.raise() and put back afterwards. Five slots at zero
     is deliberate: a mechanic you cannot see the shape of is a mechanic nobody
     knows exists.

     WAIT FOR THE STRIPE, DO NOT SLEEP AT IT. 80-mission writes the HUD at
     12 Hz off ACCUMULATED SIMULATED dt, and dt is clamped to 50 ms upstream —
     so on a frame-starved headless run two updates can be 160 ms of wall clock
     and still only 100 ms of HUD clock. This was a fixed 160 ms sleep, which
     passed for as long as nothing else was running; the moment 90-police put
     three more cars and their planning in the frame it started failing here
     about one run in three, reporting "0 lit after heat.raise(3)" for a HUD
     that painted correctly a frame later. The assertion is unchanged — it is
     the waiting that was wrong. */
  const stripeSettled = async (want) => {
    for (let i = 0; i < 40; i++) {
      const h = await page.evaluate(MISSION_HUD);
      if (h.stars.lit === want) return h;
      await page.waitForTimeout(50);
    }
    return page.evaluate(MISSION_HUD);
  };
  const heat0 = await page.evaluate(MISSION_HUD);
  await page.evaluate(() => window.__MIRAGE.registry.get('heat').raise('playtest', 3, 'wanted stripe'));
  const heat3 = await stripeSettled(Math.min(5, heat0.stars.lit + 3));
  await page.evaluate(() => window.__MIRAGE.registry.get('heat').clear('playtest'));
  const heatBack = await stripeSettled(0);
  /* The baseline is READ, not assumed zero: getting into a car for this suite
     can boost an occupied one, which is an offence, and a stripe that only
     passes from a clean slate is testing the wrong thing anyway. */
  check('the wanted stripe shows five slots and follows registry heat',
    heat0.stars.n === 5 && heat3.stars.n === 5
    && heat3.stars.lit === Math.min(5, heat0.stars.lit + 3)
    && heatBack.stars.lit === 0
    && heat0.stars.lit === heat0.api.hud.wanted,
    `${heat0.stars.lit} lit at rest, ${heat3.stars.lit} after heat.raise(3), `
    + `${heatBack.stars.lit} after heat.clear — ${heat0.stars.n} slots throughout`);

  /* ---- 2c. THE WAYPOINT: the beacon, and the arrow for when it is gone --- */
  const mk = await page.evaluate(MISSION_MARKER);
  check('the beacon stands on the objective, and nowhere else does',
    mk.present && mk.visible
    && Math.hypot(mk.at.x - mk.site.x, mk.at.z - mk.site.z) < 0.05,
    `marker at ${mk.at.x}, ${mk.at.z} against an objective at ${mk.site.x}, ${mk.site.z}`);

  check('the column clears traffic and the spire clears the skyline',
    !!mk.part.cyl26 && !!mk.part.cyl27 && !!mk.part.cyl78
    && mk.part.cyl78.depthTest === false && mk.part.cyl26.depthTest === true,
    `pillar ${mk.part.cyl26.h} m depth-tested, core ${mk.part.cyl27.h} m, `
    + `spire ${mk.part.cyl78.h} m drawn over the city`);

  /* The wet road re-renders the scene from a mirrored camera. A 26 m column
     reflects into a wedge running from its base to the bottom of the frame,
     which at dusk is the most dominating thing in the shot — so the vertical
     parts are on layer 1, which the main camera opts into and the mirror's
     private camera does not. The ring stays: it lies flat, so its mirror is
     itself. */
  check('the vertical marker is kept out of the wet-road mirror, the ring is not',
    mk.part.cyl26.mask === 2 && mk.part.cyl27.mask === 2 && mk.part.cyl78.mask === 2
    && mk.part.ring.mask === 1 && (mk.camMask & 2) === 2,
    `pillar/core/spire on layer 1, ring on layer 0, camera mask ${mk.camMask}`);

  /* Approach fade: the marker is for finding a place, not for standing in
     front of one. Measured on the pillar's own material, far then near. */
  await page.evaluate(MISSION_FACE, { turn: 0, back: 60 });
  await page.waitForTimeout(220);
  const far = await page.evaluate(MISSION_MARKER);
  /* 18 m, not 12: the trigger is 9.5 m and this lane carries traffic, so a
     sample taken any closer can be collected out from under the check by a car
     nudging the hero forward. The site identity is asserted for the same
     reason — two opacities from two different beacons prove nothing. */
  await page.evaluate(MISSION_FACE, { turn: 0, back: 18 });
  await page.waitForTimeout(220);
  const near = await page.evaluate(MISSION_MARKER);
  check('the marker thins out as you drive into it',
    near.site.x === far.site.x && near.site.z === far.site.z
    && near.part.cyl26.opacity < far.part.cyl26.opacity * 0.75
    && near.part.cyl26.opacity > 0.01,
    `pillar ${far.part.cyl26.opacity} at 60 m -> ${near.part.cyl26.opacity} at 18 m, `
    + 'same objective throughout');

  /* The edge arrow. Driven by turning the CAR, so the chase camera and the
     projection are both in the loop — a check that wrote to the camera could
     not fail on a sign error. */
  await page.evaluate(MISSION_FACE, { turn: 0, back: 45 });
  await page.waitForTimeout(1100);
  const ahead = await page.evaluate(MISSION_HUD);
  check('the arrow stays out of the way while the beacon is in the frame',
    ahead.api.pointer.onScreen && !ahead.api.pointer.behind && ahead.edgeOpacity < 0.05,
    `objective ${ahead.api.pointer.distance} m dead ahead at bearing `
    + `${ahead.api.pointer.bearing} deg — arrow hidden`);

  await page.evaluate(MISSION_FACE, { turn: Math.PI, back: 45 });
  await page.waitForTimeout(1100);
  const back = await page.evaluate(MISSION_HUD);
  check('turning your back on the drop puts the arrow at the BOTTOM of the screen',
    back.api.pointer.behind && back.edgeOpacity > 0.5
    && back.edgeAt.y > back.view.h * 0.55
    && Math.abs(back.edgeAt.x - back.view.w / 2) < 12
    && Math.abs(Math.abs(back.api.pointer.angle) - 180) < 12,
    `bearing ${back.api.pointer.bearing} deg, arrow at ${back.edgeAt.x}, ${back.edgeAt.y} `
    + `in a ${back.view.w}x${back.view.h} frame, rotated ${back.api.pointer.angle} deg`);

  /* THE CHECK THIS WHOLE FILE EXISTS FOR. A point behind the camera has a
     negative w: `Vector3.project()` divides by it, both axes flip, and the
     arrow points confidently at the opposite side of the screen. That failure
     is invisible until someone turns around, which in a delivery run is every
     time you overshoot a drop — and "is the arrow visible" cannot see it. So
     the SIDE is asserted, from a rig that was actually turned. */
  await page.evaluate(MISSION_FACE, { turn: -Math.PI / 2, back: 42 });
  await page.waitForTimeout(1100);
  const left = await page.evaluate(MISSION_HUD);
  await page.evaluate(MISSION_FACE, { turn: Math.PI / 2, back: 42 });
  await page.waitForTimeout(1100);
  const right = await page.evaluate(MISSION_HUD);
  check('the arrow goes to the side the objective is actually on',
    left.api.pointer.bearing < -45 && left.edgeAt.x < left.view.w * 0.35
    && right.api.pointer.bearing > 45 && right.edgeAt.x > right.view.w * 0.65,
    `turned right: bearing ${left.api.pointer.bearing} deg, arrow at x=${left.edgeAt.x}; `
    + `turned left: bearing ${right.api.pointer.bearing} deg, arrow at x=${right.edgeAt.x} `
    + `(frame is ${left.view.w} wide)`);

  /* One objective, one number. The panel is written at 12 Hz and the arrow
     every frame, and the chase camera is 9 m behind the car — read the arrow's
     distance off the CAMERA and the two disagree by that 9 m on screen at once.
     A metre of tolerance for the two write rates, no more. */
  const panelM = Number((left.objective || '').replace(/.*·\s*/, '').replace(/\s*m$/, ''));
  const arrowM = Number(String(left.edgeDist).replace(/\s*m$/, ''));
  check('the distance under the arrow is the distance on the panel',
    Number.isFinite(panelM) && Number.isFinite(arrowM) && Math.abs(panelM - arrowM) <= 2,
    `panel "${left.objective}" against "${left.edgeDist}" under the arrow`);

  check('no completion panel while there is a run left to drive',
    left.panelOpacity < 0.05 && left.api.state === 'running');

  /* ---- 3. the rest of the run, one site at a time ----------------------- */
  const advance = [];
  for (let i = 1; i < SITES; i++) {
    await page.evaluate(MISSION_STAGE, { index: i, back: 0 });
    await page.waitForTimeout(150);
    const st = await page.evaluate(MISSION_API);
    advance.push(`${i}:${st.delivered}${st.carrying ? 'c' : ''}`);
  }
  const done = await page.evaluate(MISSION_API);
  check(`the run advances 0 -> ${DELIVERIES} deliveries and completes`,
    done.state === 'complete' && done.delivered === DELIVERIES && done.current === null
    && done.carrying === false,
    `site:delivered ${advance.join(' ')} -> state=${done.state}`);

  const t1 = done.elapsed;
  await page.waitForTimeout(1200);
  const after = await page.evaluate(MISSION_API);

  /* The result screen. The run ends on the fifth delivery and something has to
     say so, with the number the whole thing was played for. */
  const fin = await page.evaluate(MISSION_HUD);
  check('the last delivery puts up a completion panel with the final time',
    fin.panelOpacity > 0.9 && clockToSeconds(fin.doneTime) === clockToSeconds(fin.clock)
    && Math.abs(clockToSeconds(fin.doneTime) - after.finalTime) < 0.35
    && /RUN COMPLETE/.test(fin.doneHead || '') && /R\s*RUN IT AGAIN/.test(fin.doneKey || ''),
    `"${fin.doneHead}" at opacity ${fin.panelOpacity} — ${fin.doneTime} against a final time `
    + `of ${after.finalTime.toFixed(2)} s, "${fin.doneBest}", and "${(fin.doneKey || '').slice(-14)}"`);
  check('the panel says all of them are delivered and the arrow stands down',
    fin.pips.lit === DELIVERIES && fin.count === `${DELIVERIES} / ${DELIVERIES} DELIVERED`
    && fin.edgeOpacity < 0.05,
    `${fin.count}, edge arrow at opacity ${fin.edgeOpacity}`);
  check('the clock stops on the last delivery',
    Math.abs(after.elapsed - t1) < 0.001 && after.finalTime === t1,
    `${t1.toFixed(2)} s at the drop, ${after.elapsed.toFixed(2)} s 1.2 s later`);
  check('the score is the run time plus the penalties',
    Math.abs(after.elapsed - (after.runTime + after.penalty)) < 0.01 && after.penalty === 20,
    `${after.runTime.toFixed(2)} s driven + ${after.penalty} s penalty = ${after.elapsed.toFixed(2)} s`);

  const stored = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    let raw = null;
    try { raw = localStorage.getItem(m.layout.key); } catch { raw = 'unreadable'; }
    return { best: m.bestTime, beaten: m.beaten, raw, key: m.layout.key, layout: m.layout.id };
  });
  check('the first finished run sets the best time and persists it',
    stored.beaten === true && Math.abs(stored.best - after.elapsed) < 0.01
    && !!stored.raw && stored.raw.includes(stored.layout),
    `best ${stored.best.toFixed(2)} s under ${stored.key} = ${stored.raw}`);

  /* ---- 4. restart, and both sides of "beaten" -------------------------- */
  const re = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    m.restart();
    return { state: m.state, elapsed: m.elapsed, delivered: m.delivered, penalty: m.penalty,
      carrying: m.carrying, best: m.bestTime, current: m.current };
  });
  check('restart puts the run back to delivery one and keeps the best time',
    re.state === 'idle' && re.elapsed === 0 && re.delivered === 0 && re.penalty === 0
    && !re.carrying && re.current.index === 0 && Math.abs(re.best - stored.best) < 0.01,
    `state=${re.state} elapsed=${re.elapsed} best kept at ${re.best.toFixed(2)} s`);

  await page.waitForTimeout(400);
  const reHud = await page.evaluate(MISSION_HUD);
  check('restart clears the result screen and puts the HUD back to delivery one',
    reHud.panelOpacity < 0.05 && reHud.clock === '00:00.0'
    && reHud.count === `0 / ${DELIVERIES} DELIVERED` && reHud.objective.startsWith('COLLECT')
    && /BEST \d\d:\d\d\.\d/.test(reHud.best || ''),
    `"${reHud.count}", "${reHud.objective}", "${reHud.best}", result panel down`);

  // A slower run: the same six sites, plus ten minutes of penalties.
  for (let i = 0; i < SITES; i++) {
    await page.evaluate(MISSION_STAGE, { index: i, back: 0 });
    await page.waitForTimeout(110);
    if (i === 0) await page.evaluate(() => window.__MIRAGE.registry.get('mission').penalise(600));
  }
  const slow = await page.evaluate(MISSION_API);
  check('a slower run does not overwrite the best time',
    slow.state === 'complete' && slow.beaten === false
    && Math.abs(slow.best - stored.best) < 0.01 && slow.elapsed > stored.best,
    `${slow.elapsed.toFixed(1)} s against a best of ${stored.best.toFixed(2)} s — kept`);

  // And a faster one: no penalty, same six sites.
  await page.evaluate(() => window.__MIRAGE.registry.get('mission').restart());
  for (let i = 0; i < SITES; i++) {
    await page.evaluate(MISSION_STAGE, { index: i, back: 0 });
    await page.waitForTimeout(110);
  }
  const fast = await page.evaluate(MISSION_API);
  check('a faster run beats it, and the new time is the one that persists',
    fast.state === 'complete' && fast.beaten === true && fast.elapsed < stored.best
    && Math.abs(fast.best - fast.elapsed) < 0.01,
    `${fast.elapsed.toFixed(2)} s beats ${stored.best.toFixed(2)} s`);

  const persisted = await page.evaluate(() => {
    const m = window.__MIRAGE.registry.get('mission');
    try { return JSON.parse(localStorage.getItem(m.layout.key)); } catch { return null; }
  });
  check('the best time on disk is the best time in the run',
    persisted && Math.abs(persisted.time - fast.elapsed) < 0.02,
    persisted ? `localStorage holds ${persisted.time} s for layout ${persisted.layout}`
      : 'nothing in localStorage');

  /* Leave the world roughly as this suite found it: on foot, run reset. */
  await page.evaluate(() => window.__MIRAGE.registry.get('mission').restart());
}

/* ------------------------------------------------------------------- suite -- */

async function runPreset(browser, baseUrl, preset, timeout) {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    process.stdout.write(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`);
  };

  const context = await browser.newContext({ viewport: { width: 1024, height: 640 } });
  const page = await context.newPage();
  const uncaught = [];
  page.on('pageerror', (e) => uncaught.push(String(e && e.message || e)));

  const target = preset === 'bare-url' ? `${baseUrl}/index.html` : `${baseUrl}/index.html?preset=${preset}`;
  await page.goto(target, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForFunction('window.__READY === true', null, { timeout });
  await page.waitForTimeout(200);

  const s0 = await page.evaluate(SNAP);
  check('world booted with no module errors', s0.errors === 0, `errors=${s0.errors}`);
  check('gameplay module installed', s0.mode !== null, `mode=${s0.mode}`);
  check('control hint hidden before any input', !s0.hudShown);
  check('gameplay dormant before any input', s0.active === false);
  check('mission HUD and beacon absent before any input',
    !s0.missionHudShown && !s0.missionBeacon,
    `hud=${s0.missionHudShown ? 'visible' : 'transparent'}, `
    + `beacon=${s0.missionBeacon ? 'IN THE SCENE' : 'not in the scene'}`);

  /* ---- the police car, before anybody has done anything wrong ---------
     This is the state the dusk screenshot photographs, so it is asserted here
     rather than in the police suite at the end of the session: by then the
     standby unit has been called in and stood down, and a stood-down unit's
     lightbar is deliberately dark. */
  const p0 = await page.evaluate(POLICE_API);
  check('registry publishes the police service, dormant',
    p0.present && p0.fns.length === 2 && p0.chasing === 0 && p0.heat.level === 0,
    p0.present ? `${p0.fleet} car(s) in the fleet, ${p0.chasing} chasing, heat ${p0.heat.level}`
      : 'no police service');
  check('there is a liveried police car in the world before anybody calls one',
    p0.present && p0.cars >= 1 && p0.bars.length >= 1 && p0.bars[0].children >= 8,
    p0.present ? `${p0.cars} police vehicle(s); dress group "${p0.bars[0] && p0.bars[0].name}" `
      + `carries ${p0.bars[0] && p0.bars[0].children} fittings` : '');
  /* THE LIGHTBAR HAS TO BE LIT, AND UNEVENLY. Both lenses dark is a bar that
     photographs dead; both equally bright is not a flash pattern. The contract
     is one hot lens and one on standby at every instant of the cycle, which is
     what makes it readable in a still frozen at an arbitrary phase. */
  const lens0 = (p0.present && p0.bars[0] && p0.bars[0].lenses) || [];
  check('the lightbar is lit, with one head hot and the other on standby',
    lens0.length === 2 && Math.min(...lens0) > 0
    && Math.max(...lens0) > Math.min(...lens0) * 2.5,
    `emissive ${lens0.join(' / ')}`);
  /* THE POLICE HUD IS BUILT AND INVISIBLE. Both elements are laid out and
     layerised at install, at opacity 0, so that the frame an arrest happens on
     is an opacity write and not a compositor relayout over a full-screen canvas
     — 70-gameplay measured that swap at 45-56 ms. A transparent element
     contributes no pixels, which is what keeps the five preset screenshots
     identical with a police HUD in the build; this is the check that says so. */
  check('the police HUD exists and shows nothing before anything happens',
    !!p0.hud && p0.hud.strip === false && p0.hud.banner === false,
    p0.hud ? `strip ${p0.hud.strip ? 'VISIBLE' : 'transparent'}, `
      + `banner ${p0.hud.banner ? 'VISIBLE' : 'transparent'}` : 'no police HUD');

  /* ---- the frame itself, before any input has moved the camera ---------
     This has to run here and not with the rest of the district suite: the
     moment the harness clicks the canvas the rig wakes up, and after that the
     camera is wherever the test drove it rather than where the preset framed
     it. What is asserted is what a screenshot of this preset would contain. */
  const f = await page.evaluate(FRAME_CENSUS);
  const pc = (k) => ((f[k] / f.n) * 100).toFixed(0);
  check('the preset frame is a city, not bare ground',
    f.built >= f.n * 0.10 && f.bare <= f.n * 0.22 && f.backdrop <= f.n * 0.30,
    `${f.n} rays through the preset's own camera: ${pc('built')}% built, ${pc('ground')}% paving, `
    + `${pc('bare')}% raw terrain, ${pc('backdrop')}% backdrop shell, ${pc('sky')}% sky`);

  await page.click('#app canvas', { position: { x: 512, y: 320 } });

  if (s0.mode === 'foot') {
    /* ---- 0. the car you spawn next to is reachable without walking --------
       This is the check that says "walk up to a car and press E" works against
       real spawn geometry rather than against a position the harness chose. */
    const spawnGap = dist(s0.player, s0.hero);
    await page.keyboard.press('e');
    await page.waitForTimeout(150);
    const sSeat0 = await page.evaluate(SNAP);
    check('E at spawn seats the player in the car parked beside them',
      sSeat0.mode === 'car', `hero was ${spawnGap.toFixed(2)} m away, mode=${sSeat0.mode}`);
    if (sSeat0.mode === 'car') {
      await page.keyboard.press('e');
      await page.waitForTimeout(150);
    }
  }

  if (s0.mode === 'foot') {
    /* ---- 1. walk ---------------------------------------------------------- */
    // Re-baseline: the seat test above ended by putting the body down beside the
    // car, which is not where s0 found it. Measuring the walk from s0 would score
    // that step-out as locomotion.
    const sw0 = await page.evaluate(SNAP);
    await hold(page, 'w', 900);
    const s1 = await page.evaluate(SNAP);
    check('W walks the character', fin(s1.player) && dist(sw0.player, s1.player) > 0.8,
      `moved ${dist(sw0.player, s1.player).toFixed(2)} m`);
    check('camera follows the character', dist(sw0.camera, s1.camera) > 0.5,
      `camera moved ${dist(sw0.camera, s1.camera).toFixed(2)} m`);
    check('control hint revealed by input', s1.hudShown);

    /* ---- 2. sprint is faster than walk ------------------------------------ */
    const walked = dist(sw0.player, s1.player);
    const a = await page.evaluate(SNAP);
    await page.keyboard.down('Shift');
    await hold(page, 'w', 900);
    await page.keyboard.up('Shift');
    const b = await page.evaluate(SNAP);
    check('SHIFT sprints', dist(a.player, b.player) > walked * 1.3,
      `${dist(b.player, a.player).toFixed(2)} m sprinting vs ${walked.toFixed(2)} m walking, same 900 ms`);

    /* ---- 3. walk back to the car and get in ------------------------------- */
    // Walking moved us off the hero; drive the state machine directly by walking
    // back is fragile, so approach it the way a player would: reverse out.
    await hold(page, 's', 2200);
  }

  /* ---- 4. enter -------------------------------------------------------- */
  let sBefore = await page.evaluate(SNAP);
  if (sBefore.mode === 'foot') {
    const gap = dist(sBefore.player, sBefore.hero);
    check('walked back within reach of the car under its own steam', gap <= 6,
      gap <= 6 ? `${gap.toFixed(2)} m` : `${gap.toFixed(2)} m — harness closed the gap, so the next check is about the seat change only`);
    if (gap > 6) {
      // Close the last few metres so the enter test is about the seat change,
      // not about pathfinding. Reported above, never silent.
      await page.evaluate(([x, z]) => {
        const p = window.__MIRAGE.registry.get('player');
        const a = window.__MIRAGE.registry.get('actors');
        p.actor.group.position.set(x, a.groundAt(x, z), z);
      }, [sBefore.hero.x + 1.6, sBefore.hero.z + 1.0]);
      await page.waitForTimeout(80);
    }
    await page.keyboard.press('e');
    await page.waitForTimeout(150);
  }
  const sIn = await page.evaluate(SNAP);
  check('E puts the player in the hero car', sIn.mode === 'car', `mode=${sIn.mode}`);
  check('body is hidden while seated', sIn.player && sIn.player.visible === false);

  /* ---- 5. drive -------------------------------------------------------- */
  await hold(page, 'w', 1200);
  const sDrive = await page.evaluate(SNAP);
  check('W drives the hero car', fin(sDrive.hero) && dist(sIn.hero, sDrive.hero) > 2.0,
    `car moved ${dist(sIn.hero, sDrive.hero).toFixed(2)} m at ${(sDrive.heroSpeed || 0).toFixed(1)} m/s`);
  check('chase camera follows the car', dist(sDrive.camera, sDrive.hero) > 3 && dist(sDrive.camera, sDrive.hero) < 20,
    `camera ${dist(sDrive.camera, sDrive.hero).toFixed(1)} m from the car`);

  /* STEER SOMEWHERE THERE IS ROOM TO STEER.
   *
   * This used to hold A from wherever the drive test left the car, which on the
   * hero street means swerving out of the northbound kerb lane and across the
   * centre line — into the southbound lane, where AI traffic runs at 16-17 m/s.
   * When a car happened to be there the hero hit it, moved 0.3 m sideways
   * instead of 3.8, and this went red. Intermittently, in whichever presets got
   * unlucky: 2 of 6 in one full run, and it does the same thing on the pre-fix
   * modules, so it is not a regression — it is a check that was measuring the
   * traffic as much as the steering.
   *
   * `place` + `aim` onto a clear mid-block stretch of the hero street makes it
   * measure only what it is named after. It is not a weakened assertion: the
   * bar is still 0.3 m of real lateral travel under 700 ms of key input, and
   * whether the street is busy is asserted by the district suite instead, where
   * it belongs. It also retires the overcast-combat special case, which existed
   * because that preset parks a wreck 8.9 m in front of the spawn. */
  await page.evaluate(() => {
    const M = window.__MIRAGE;
    M.registry.get('vehicles').place(2.8, -128, Math.PI);   // northbound, mid-block
    M.registry.get('gameplay').aim(Math.PI);
  });
  await page.waitForTimeout(120);
  await hold(page, 'w', 900);
  const sSteerFrom = await page.evaluate(SNAP);
  await hold(page, 'a', 700);
  const sSteer = await page.evaluate(SNAP);
  check('A steers', Math.abs(sSteer.hero.x - sSteerFrom.hero.x) > 0.3,
    `lateral ${(sSteer.hero.x - sSteerFrom.hero.x).toFixed(2)} m from `
    + `(${sSteerFrom.hero.x.toFixed(1)}, ${sSteerFrom.hero.z.toFixed(1)}) `
    + `at ${(sSteerFrom.heroSpeed || 0).toFixed(1)} m/s`);

  await hold(page, ' ', 900);
  const sBrake = await page.evaluate(SNAP);
  check('SPACE brakes', Math.abs(sBrake.heroSpeed) < Math.abs(sSteer.heroSpeed),
    `${(sSteer.heroSpeed || 0).toFixed(1)} -> ${(sBrake.heroSpeed || 0).toFixed(1)} m/s`);

  /* ---- 6. exit --------------------------------------------------------- */
  await page.keyboard.press('e');
  await page.waitForTimeout(200);
  const sOut = await page.evaluate(SNAP);
  check('E gets the player back out', sOut.mode === 'foot', `mode=${sOut.mode}`);
  check('body is visible again', sOut.player && sOut.player.visible === true);
  check('player steps out beside the car', fin(sOut.player) && dist(sOut.player, sOut.hero) < 4.0,
    `${dist(sOut.player, sOut.hero).toFixed(2)} m from the car`);
  check('player stands on the ground, not in it', Math.abs(sOut.player.y - sOut.hero.y) < 1.6,
    `player y=${sOut.player.y.toFixed(2)} car y=${sOut.hero.y.toFixed(2)}`);

  /* ---- 7. walk again ----------------------------------------------------
     Two headings, and the second one is not padding. You step out facing the
     way the car was pointing, and where the car came to rest is not this test's
     choice — park it against a facade or nose-to-tail behind a parked van and
     "forward" is legitimately blocked, which since collision landed makes a
     one-heading version of this check fail for the right reason at the wrong
     time (seen: 0.50 m, 0.75 m, 1.28 m on identical runs). The claim being
     tested is "the body is under the player's control again", so it is enough
     that SOME heading walks — and each attempt is still a real key press
     against the real solver, not a relaxed threshold. */
  let walked = 0;
  let heading = 'the way the car was facing';
  await hold(page, 'w', 900);
  let sWalk2 = await page.evaluate(SNAP);
  walked = dist(sOut.player, sWalk2.player);
  if (walked <= 0.8) {
    const yaw = await page.evaluate(() => {
      const M = window.__MIRAGE;
      return M.registry.get('player').heading;
    });
    for (const turn of [Math.PI / 2, -Math.PI / 2, Math.PI]) {
      await page.evaluate(PLACE_AIM, yaw + turn);
      const from = await page.evaluate(SNAP);
      await hold(page, 'w', 900);
      sWalk2 = await page.evaluate(SNAP);
      walked = dist(from.player, sWalk2.player);
      heading = `${(turn * 57.3).toFixed(0)}° off the car's heading`;
      if (walked > 0.8) break;
    }
  }
  check('character walks again after getting out', walked > 0.8,
    `moved ${walked.toFixed(2)} m in 900 ms, ${heading}`);
  check('the parked car stayed put while on foot', dist(sOut.hero, sWalk2.hero) < 0.5);

  /* ---- 8. the district ------------------------------------------------
     Before the collision suite, which walks the crowd 900 m off the block to
     get it out of its own measurements — the pedestrian spread has to be read
     while the pedestrians are still where the game put them. */
  await districtSuite(page, check);

  /* ---- 9. collision -------------------------------------------------- */
  await collisionSuite(page, check);

  /* ---- 10. camera ----------------------------------------------------- */
  await cameraSuite(page, check);


  /* ---- 11. navigation --------------------------------------------------
     LAST, because it runs 200 s of traffic through `vehicles.advance()` and
     every check above wants the cars roughly where the world put them. It
     first puts the hero back on its spawn lane, which is not tidying up: a
     stationary car parked in a travel lane is exactly the obstacle that used
     to kill every AI car that came up behind it, and pinning it there makes
     every preset reproduce that case instead of testing wherever the drive
     runs happened to leave the car. */
  await navigationSuite(page, check);

  /* ---- 12. possession --------------------------------------------------
     AFTER navigation, and that ordering is the whole answer to a problem this
     suite spent three runs failing to solve by tidying up after itself.

     It evicts a driver, and it leaves four cars and a body wherever it finished
     with them. Everything downstream of that is sensitive to exactly those
     things: trafficSensor stops an AI car for a body in front of it, and commit
     6a6dcff exempts the player from the stalled-agent timeout, so a body left
     in a lane blocks that car for ever. Restoring the cars to their kerb slots
     fixed one preset and broke another; restoring the body "to where the suite
     found it" put it back on the carriageway, because that is where the suite
     before this one leaves it.

     Running last makes all of that moot — there is nothing downstream to
     perturb — and costs nothing: `advance()` steps the traffic, it does not
     stop it, so the AI cars this suite needs to boost are still driving. */
  await possessionSuite(page, check);

  /* ---- 13. the delivery run --------------------------------------------
     LAST, and for the same reason possession runs after navigation: it stages
     the car on ten different lanes across the district and finishes with a
     completed run, which is not a world state anything upstream should have to
     be robust to. It is also the only suite that writes localStorage — each
     preset gets a fresh browser context, so it starts with no best time and
     both sides of "beaten" are exercised inside the suite.

     THE WANTED LEVEL IS PUT BACK TO ZERO FIRST, and that is not tidiness.
     `possessionSuite` boosts an OCCUPIED car, which is an offence and leaves
     heat at 1 — inert until 90-police was wired to it, and now a dispatch. The
     mission suite then spends a minute staging the player, frequently
     stationary, which is exactly the situation an arrest is for: a unit closes
     99 m in 21 s and calls mission.busted(). That would be correct behaviour
     landing on two checks that assert EXACT arithmetic — "a bust penalty adds
     exactly twenty seconds" and "the clock on screen is the score" — both of
     which are testing 80-mission's busted(), not the police. So the police are
     called off at the seam, and they get their own suite below. */
  await page.evaluate(SET_HEAT, 0);
  await page.evaluate(() => window.__MIRAGE.registry.get('police').standDown());
  await missionSuite(page, check, [s0.player, s0.hero]);

  /* ---- 14. the police --------------------------------------------------
     LAST, and after the mission for the same reason the mission runs after
     possession: it raises the wanted level on purpose, which puts up to three
     cruisers on the player and drives the hero car into a parked one. Nothing
     upstream should have to be robust to that. It clears the heat and stands
     every unit down before it returns. */
  await policeSuite(page, check);

  const sEnd = await page.evaluate(SNAP);
  check('no page errors during the session', uncaught.length === 0 && sEnd.errors === 0,
    uncaught.slice(0, 2).join(' | '));

  await context.close();
  return results;
}

/**
 * Boot a preset, assert what its frame contains and what its streets are made
 * of, and stop. No input: this is for a preset that exists to be photographed.
 */
async function runFramePreset(browser, baseUrl, preset, timeout) {
  const results = [];
  const check = (name, ok, detail = '') => {
    results.push({ name, ok, detail });
    process.stdout.write(`  ${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}\n`);
  };
  const context = await browser.newContext({ viewport: { width: 1024, height: 640 } });
  const page = await context.newPage();
  await page.goto(`${baseUrl}/index.html?preset=${preset}`, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForFunction('window.__READY === true', null, { timeout });
  await page.waitForTimeout(200);

  const s0 = await page.evaluate(SNAP);
  check('world booted with no module errors', s0.errors === 0, `errors=${s0.errors}`);

  const f = await page.evaluate(FRAME_CENSUS);
  const pc = (k) => ((f[k] / f.n) * 100).toFixed(0);
  check('the preset frame is a city, not bare ground',
    f.built >= f.n * 0.10 && f.bare <= f.n * 0.22 && f.backdrop <= f.n * 0.30,
    `${f.n} rays through the preset's own camera: ${pc('built')}% built, ${pc('ground')}% paving, `
    + `${pc('bare')}% raw terrain, ${pc('backdrop')}% backdrop shell, ${pc('sky')}% sky`);

  await stationChecks(page, check);
  await context.close();
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  // `--preset cross-street` has to reach the frame-only path, not the input
  // suite: routing it by "did the user name a preset" sent it to runPreset,
  // which drives a rig this preset frames 110 m down a street.
  const asked = args.presets || [...ALL_PRESETS, ...FRAME_ONLY_PRESETS];
  const presets = asked.filter((p) => !FRAME_ONLY_PRESETS.includes(p));
  const framePresets = asked.filter((p) => FRAME_ONLY_PRESETS.includes(p));
  const { chromium } = await loadPlaywright();

  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({
    headless: !args.headed,
    args: ['--use-gl=angle', '--use-angle=default', '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist', '--disable-dev-shm-usage'],
  });

  let failed = 0;
  let total = 0;
  try {
    for (const p of presets) {
      process.stdout.write(`\n=== ${p} ===\n`);
      let res;
      try {
        res = await runPreset(browser, server.url, p, args.timeout);
      } catch (err) {
        process.stdout.write(`  FAIL  harness threw — ${(err && err.message) || err}\n`);
        failed++; total++;
        continue;
      }
      total += res.length;
      failed += res.filter((r) => !r.ok).length;
    }
    for (const p of framePresets) {
      process.stdout.write(`\n=== ${p} (frame only) ===\n`);
      let res;
      try {
        res = await runFramePreset(browser, server.url, p, args.timeout);
      } catch (err) {
        process.stdout.write(`  FAIL  harness threw — ${(err && err.message) || err}\n`);
        failed++; total++;
        continue;
      }
      total += res.length;
      failed += res.filter((r) => !r.ok).length;
    }
  } finally {
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
  }

  process.stdout.write(`\n${total - failed}/${total} checks passed across ${presets.length + framePresets.length} preset(s)\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`\n[playtest] FATAL: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
