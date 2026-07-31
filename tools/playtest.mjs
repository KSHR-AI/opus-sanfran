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
    hudShown: !!(document.getElementById('gameplay-hint')
      && document.getElementById('gameplay-hint').style.display !== 'none'),
    errors: (window.__ERRORS || []).length,
  };
};

const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
const fin = (o) => o && Number.isFinite(o.x) && Number.isFinite(o.y) && Number.isFinite(o.z);

/* ------------------------------------------------------ collision probes -- */

/**
 * Everything below runs INSIDE the page because the assertions are geometric:
 * "is the player inside a building footprint" is only answerable against
 * `buildings.boxes`, and shipping those out to node and back for every sample
 * would be slower and no clearer.
 */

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
const FIND_WALL = ([approach, pad, minWidth]) => {
  const M = window.__MIRAGE;
  const b = M.registry.get('buildings');
  const v = M.registry.get('vehicles');
  if (!b || !b.boxes) return null;
  for (const q of b.boxes) {
    if (q.max[2] - q.min[2] < minWidth) continue;
    const side = q.min[0] > 0 ? 1 : -1;
    const fx = side > 0 ? q.min[0] : q.max[0];         // street-facing plane
    const zc = (q.min[2] + q.max[2]) * 0.5;
    const startX = fx - side * approach;
    const lo = Math.min(startX, fx) - pad, hi = Math.max(startX, fx) + pad;
    const blocked = v && v.all.some((c) => Math.abs(c.z - zc) < pad && c.x > lo && c.x < hi);
    if (blocked) continue;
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
  check('collision world assembled from real building footprints',
    !!stats && stats.ready && stats.statics >= 20 && stats.cells > 0,
    stats && stats.ready
      ? `${stats.statics} footprints, ${stats.cells} grid cells, ${stats.buildMs} ms to build`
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
  const PEDS = () => window.__MIRAGE.registry.get('actors').peds
    .map((p) => ({ x: p.x, z: p.z, s: p.speed }));
  const c0 = await page.evaluate(PEDS);
  await page.waitForTimeout(6000);
  const c1 = await page.evaluate(PEDS);
  let minGap = Infinity;
  for (let i = 0; i < c1.length; i++) {
    for (let j = i + 1; j < c1.length; j++) {
      const d = Math.hypot(c1[i].x - c1[j].x, c1[i].z - c1[j].z);
      if (d < minGap) minGap = d;
    }
  }
  // A walker held up by the crowd is fine; a walker with zero net travel is a
  // deadlock. 2 * PED_R = 0.56 is the closest two bodies may legitimately stand.
  const stuck = c0.filter((p, i) => c0[i].s > 1
    && Math.hypot(c1[i].x - p.x, c1[i].z - p.z) < 0.8).length;
  check('pedestrians neither stand inside each other nor deadlock',
    minGap > 0.55 - 1e-2 && stuck === 0,
    `closest pair ${minGap.toFixed(3)} m apart (bodies are 0.56 m wide), `
    + `${stuck}/${c0.length} walkers with no net travel in 6 s`);

  /* ---- walk at a facade ------------------------------------------------ */
  const wall = await page.evaluate(FIND_WALL, [4.0, 3.4, 7]);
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
      `walked 4.0 m at the wall at x=${wall.fx.toFixed(2)} from a placed start; inside=${w1.inside}, ended x=${w1.x.toFixed(2)}`);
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
  const hwall = await page.evaluate(FIND_WALL, [8.0, 4.4, 9]);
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

  /* ---- cost ------------------------------------------------------------ */
  const us = await page.evaluate(() => {
    const c = window.__MIRAGE.registry.get('collision');
    c.bench(500);
    return Math.min(c.bench(3000), c.bench(3000));
  });
  check('collision costs a fraction of a frame', Number.isFinite(us) && us < 250,
    `${us.toFixed(1)} µs per frame for the whole world (player + hero + crowd), 16667 µs available`);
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

  /* ---- 7. walk again --------------------------------------------------- */
  await hold(page, 'w', 900);
  const sWalk2 = await page.evaluate(SNAP);
  check('character walks again after getting out', dist(sOut.player, sWalk2.player) > 0.8,
    `moved ${dist(sOut.player, sWalk2.player).toFixed(2)} m`);
  check('the parked car stayed put while on foot', dist(sOut.hero, sWalk2.hero) < 0.5);

  /* ---- 8. collision -------------------------------------------------- */
  await collisionSuite(page, check);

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
