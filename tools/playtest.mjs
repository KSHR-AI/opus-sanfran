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
    return M.registry.get('actors').peds.map((p) => ({
      x: p.x, z: p.z, s: p.speed,
      // Distance to the hero car, which by this point in the suite is parked
      // wherever the drive test abandoned it — sometimes across a pavement.
      hero: h ? Math.hypot(p.x - h.x, p.z - h.z) : Infinity,
    }));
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
  const boxedIn = frozen.filter((i) => c1[i].hero < 3.0).length;
  const stuck = frozen.length - boxedIn;
  check('pedestrians neither stand inside each other nor deadlock',
    minGap > 0.55 - 1e-2 && stuck === 0,
    `closest pair ${minGap.toFixed(3)} m apart (bodies are 0.56 m wide), `
    + `${stuck}/${idx.length} walkers still going nowhere after 12 s `
    + `(${slow} were slow over the first 6 s and got moving; `
    + `${boxedIn} boxed in by the hero car the drive test parked)`);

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

  // overcast-combat parks a wreck 8.9 m in front of the hero's spawn, and since
  // collision landed the car genuinely stops against it — steering a stationary
  // car does nothing, because grip scales with speed. Back off the obstacle
  // first so this check is still about the steering.
  let backedOff = '';
  if (Math.abs(sDrive.heroSpeed || 0) < 1.0) {
    await hold(page, 's', 900);
    backedOff = ', after reversing off the obstacle the car had stopped against';
  }
  const sSteerFrom = await page.evaluate(SNAP);
  await hold(page, 'a', 700);
  const sSteer = await page.evaluate(SNAP);
  check('A steers', Math.abs(sSteer.hero.x - sSteerFrom.hero.x) > 0.3,
    `lateral ${(sSteer.hero.x - sSteerFrom.hero.x).toFixed(2)} m${backedOff}`);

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

  /* ---- 8. collision -------------------------------------------------- */
  await collisionSuite(page, check);

  /* ---- 9. camera ------------------------------------------------------ */
  await cameraSuite(page, check);

  const sEnd = await page.evaluate(SNAP);
  check('no page errors during the session', uncaught.length === 0 && sEnd.errors === 0,
    uncaught.slice(0, 2).join(' | '));

  await context.close();
  return results;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const presets = args.presets || ALL_PRESETS;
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
  } finally {
    await browser.close().catch(() => {});
    await server.close().catch(() => {});
  }

  process.stdout.write(`\n${total - failed}/${total} checks passed across ${presets.length} preset(s)\n`);
  process.exit(failed ? 1 : 0);
}

main().catch((err) => {
  process.stderr.write(`\n[playtest] FATAL: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
