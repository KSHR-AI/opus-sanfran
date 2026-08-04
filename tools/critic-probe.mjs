#!/usr/bin/env node
/**
 * tools/critic-probe.mjs — the break-it pass. Everything a player would try
 * that is not "drive the route": restart mid-run, deliver out of order, walk
 * into a beacon, swap cars while carrying, drive at the district edge, boost an
 * occupied car, take the bust penalty.
 *
 * Real key events for every control. `vehicles.place()` is used ONLY to move
 * the car to the place a test needs to start from (it is a published service,
 * not a mission internal) and never to reach an objective.
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const normalisePw = (m) => (m && m.chromium ? m : (m && m.default) || m);
async function loadPlaywright() {
  try { return normalisePw(await import('playwright')); } catch { /* */ }
  return normalisePw(await import(`file://${path.join(__dirname, 'node_modules', 'playwright', 'index.js')}`));
}
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const SHOTDIR = arg('--shots', null);
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', 'critic-probe.json'));

const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

const READ = () => {
  const M = window.__MIRAGE; const R = M.registry;
  const g = R.get('gameplay'); const v = R.get('vehicles'); const m = R.get('mission'); const p = R.get('player');
  const heat = R.get('heat');
  const hud = document.getElementById('mission-hud');
  return {
    mode: g && g.mode, seated: v && v.seated,
    hero: v && v.hero ? { x: +v.hero.x.toFixed(2), z: +v.hero.z.toFixed(2), yaw: +v.hero.yaw.toFixed(3), speed: +v.hero.speed.toFixed(2), key: v.hero.key } : null,
    player: p ? { x: +p.position.x.toFixed(2), y: +p.position.y.toFixed(2), z: +p.position.z.toFixed(2) } : null,
    mission: m ? { state: m.state, elapsed: m.elapsed, delivered: m.delivered, carrying: m.carrying, current: m.current, best: m.bestTime, penalty: m.penalty, hud: m.hud, pointer: m.pointer, beacon: m.beacon } : null,
    heat: heat ? { level: +(heat.level || 0).toFixed(2), stars: heat.stars } : null,
    hudText: hud ? hud.innerText.replace(/\n/g, ' | ') : null,
    inDistrict: (() => { const t = R.get('terrain'); const v2 = R.get('vehicles'); return t && t.inDistrict && v2 && v2.hero ? t.inDistrict(v2.hero.x, v2.hero.z) : null; })(),
  };
};

async function main() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({ headless: argv.includes('--headless'), args: ['--use-angle=metal', '--enable-gpu'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const logs = [];
  page.on('console', (m) => logs.push(m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR ' + String(e)));
  await page.goto(`${server.url}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(600);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (c) => { await page.keyboard.down(KEYMAP[c]); await page.waitForTimeout(50); await page.keyboard.up(KEYMAP[c]); await page.waitForTimeout(120); };
  const hold = async (keys, ms) => { await setKeys(keys); await page.waitForTimeout(ms); await setKeys([]); };
  let shotN = 0;
  const shot = async (n) => { if (!SHOTDIR) return; fs.mkdirSync(SHOTDIR, { recursive: true }); await page.screenshot({ path: path.join(SHOTDIR, `${String(shotN++).padStart(2, '0')}-${n}.png`) }); };

  const results = [];
  const check = (name, detail) => { results.push({ name, ...detail }); process.stdout.write(`\n== ${name}\n${JSON.stringify(detail, null, 1)}\n`); };

  await tap('KeyW');                                   // wake
  await setKeys([]);

  /* ---------------- 0. seat the player, note what E picked ---------------- */
  const nearestBefore = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
    return v.drivableNear(p.position.x, p.position.z, 1e9).slice(0, 4).map((c) => ({ key: c.v.key, d: +c.d.toFixed(2), speed: +c.v.speed.toFixed(2) }));
  });
  await tap('KeyE');
  let st = await page.evaluate(READ);
  check('E takes the nearest car', { nearestBefore, got: st.hero && st.hero.key, mode: st.mode, heat: st.heat });

  /* ---------------- 1. can the hero push through stopped traffic? -------- */
  const jam = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles');
    // find a stopped AI car on a lane and park the hero 7 m behind it, same yaw
    let best = null;
    for (const c of v.all) {
      if (c === v.hero) continue;
      if (Math.abs(c.speed || 0) > 0.4) continue;
      if (!c.yaw && c.yaw !== 0) continue;
      const ng = M.registry.get('navgraph');
      const ne = ng.nearestEdge(c.x, c.z);
      if (!ne || ne.distance > 3) continue;            // must be ON a lane, not parked at the kerb
      best = c; break;
    }
    if (!best) return null;
    const bx = best.x - Math.sin(best.yaw) * 8, bz = best.z - Math.cos(best.yaw) * 8;
    v.place(bx, bz, best.yaw);
    return { target: { x: +best.x.toFixed(1), z: +best.z.toFixed(1), key: best.key }, from: { x: +bx.toFixed(1), z: +bz.toFixed(1) } };
  });
  if (jam) {
    const p0 = (await page.evaluate(READ)).hero;
    await hold(['KeyW'], 4000);
    const p1 = (await page.evaluate(READ)).hero;
    await shot('pushing-a-stopped-car');
    check('W into a stopped AI car for 4 s', { jam, moved: +Math.hypot(p1.x - p0.x, p1.z - p0.z).toFixed(2), speedAfter: p1.speed, from: p0, to: p1 });
  } else check('W into a stopped AI car', { skipped: 'no stopped AI car on a lane right now' });

  /* ---------------- 2. drive onto a NON-current site -------------------- */
  const wrong = await page.evaluate(() => {
    const M = window.__MIRAGE; const m = M.registry.get('mission'); const v = M.registry.get('vehicles');
    const sites = m.sites; const cur = m.current;
    const other = sites.find((s) => s.index !== cur.index && s.index >= 4);
    v.place(other.x, other.z, other.yaw || 0);
    return { drovenOnto: other, wasObjective: cur };
  });
  await page.waitForTimeout(700);
  st = await page.evaluate(READ);
  check('parked ON a future site while objective is 0', {
    ...wrong, stateNow: st.mission.state, deliveredNow: st.mission.delivered,
    objectiveStillIndex: st.mission.current.index, fired: st.mission.current.index !== wrong.wasObjective.index,
  });

  /* ---------------- 3. on-foot collect ---------------------------------- */
  const footSetup = await page.evaluate(() => {
    const M = window.__MIRAGE; const m = M.registry.get('mission'); const v = M.registry.get('vehicles');
    const s = m.current;
    // park 14 m short of the objective, pointed at it, so E + walking is the test
    const yaw = Math.atan2(s.x - (s.x - 14), s.z - s.z) || 0;
    v.place(s.x - 14, s.z, 0);
    return { site: s };
  });
  await page.waitForTimeout(400);
  st = await page.evaluate(READ);
  const collectedByPlacing = st.mission.current.index !== 0;
  await tap('KeyE');                                  // out of the car
  st = await page.evaluate(READ);
  const onFoot = st.mode;
  await page.evaluate(() => {
    const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const m = M.registry.get('mission'); const p = M.registry.get('player');
    const s = m.current; const dx = s.x - p.position.x, dz = s.z - p.position.z;
    g.aim(Math.atan2(-dx, -dz));
  });
  await hold(['KeyW', 'ShiftLeft'], 3500);
  st = await page.evaluate(READ);
  await shot('walked-into-the-beacon');
  check('walk into the beacon on foot', {
    startedAt: footSetup.site, collectedMerelyByParking14mShort: collectedByPlacing,
    modeAfterE: onFoot, player: st.player, objectiveNow: st.mission.current, state: st.mission.state,
    carrying: st.mission.carrying, foot: 'radius should be 5.2 m',
  });

  /* ---------------- 4. take a different car while carrying -------------- */
  st = await page.evaluate(READ);
  const carryingBefore = st.mission.carrying;
  const swap = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
    const near = v.drivableNear(p.position.x, p.position.z, 1e9);
    return near.slice(0, 2).map((c) => ({ key: c.v.key, d: +c.d.toFixed(1), speed: +c.v.speed.toFixed(1), x: +c.v.x.toFixed(1), z: +c.v.z.toFixed(1) }));
  });
  if (swap.length) {
    // walk to it, get in
    for (let i = 0; i < 14; i++) {
      const d = await page.evaluate(([x, z]) => {
        const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
        const dx = x - p.position.x, dz = z - p.position.z;
        g.aim(Math.atan2(-dx, -dz)); return Math.hypot(dx, dz);
      }, [swap[0].x, swap[0].z]);
      if (d < 5) break;
      await hold(['KeyW', 'ShiftLeft'], 500);
    }
    await tap('KeyE');
  }
  st = await page.evaluate(READ);
  check('take another car while carrying a package', {
    carryingBefore, candidates: swap, modeNow: st.mode, carNow: st.hero && st.hero.key,
    carryingAfter: st.mission.carrying, deliveredNow: st.mission.delivered, heat: st.heat,
  });

  /* ---------------- 5. boost an OCCUPIED car ---------------------------- */
  const boost = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
    const moving = v.moving.filter((c) => c !== v.hero && Math.abs(c.speed || 0) > 3);
    if (!moving.length) return null;
    const c = moving[0];
    // stand the BODY next to it — no teleport of the target car
    return { key: c.key, x: +c.x.toFixed(1), z: +c.z.toFixed(1), speed: +c.speed.toFixed(1) };
  });
  let boostRes = { skipped: 'no moving car' };
  if (boost) {
    // get out first, walk to the moving car's path, press E
    if ((await page.evaluate(READ)).mode === 'car') await tap('KeyE');
    const heat0 = (await page.evaluate(READ)).heat;
    let took = null;
    for (let i = 0; i < 60; i++) {
      const r = await page.evaluate(() => {
        const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player'); const g = M.registry.get('gameplay');
        const moving = v.moving.filter((c) => c !== v.hero && Math.abs(c.speed || 0) > 3);
        if (!moving.length) return { d: 1e9 };
        let best = moving[0], bd = 1e9;
        for (const c of moving) { const d = Math.hypot(c.x - p.position.x, c.z - p.position.z); if (d < bd) { bd = d; best = c; } }
        const dx = best.x - p.position.x, dz = best.z - p.position.z;
        g.aim(Math.atan2(-dx, -dz));
        return { d: bd, key: best.key, speed: +best.speed.toFixed(1) };
      });
      if (r.d < 5.5) { await setKeys([]); await tap('KeyE'); took = r; break; }
      await hold(['KeyW', 'ShiftLeft'], 260);
    }
    const after = await page.evaluate(READ);
    boostRes = { tried: boost, took, heatBefore: heat0, heatAfter: after.heat, mode: after.mode, car: after.hero && after.hero.key,
      consoleTail: logs.filter((l) => /entered |boost/.test(l)).slice(-3) };
  }
  check('boost an occupied car', boostRes);

  /* ---------------- 6. bust: penalty + respawn keeps the package -------- */
  st = await page.evaluate(READ);
  const before = { elapsed: st.mission.elapsed, carrying: st.mission.carrying, penalty: st.mission.penalty, at: st.hero || st.player, objective: st.mission.current };
  const bust = await page.evaluate(() => window.__MIRAGE.registry.get('mission').busted());
  await page.waitForTimeout(300);
  st = await page.evaluate(READ);
  await shot('after-bust');
  check('mission.busted() — the ~20 s penalty (API-only: no police module exists)', {
    before, bust, afterElapsed: st.mission.elapsed, afterCarrying: st.mission.carrying,
    afterPenalty: st.mission.penalty, movedTo: st.hero || st.player, objectiveUnchanged: st.mission.current,
  });

  /* ---------------- 7. drive outside the district ----------------------- */
  st = await page.evaluate(READ);
  if (st.mode !== 'car') { await tap('KeyE'); }
  const edge = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles');
    v.place(0, 62, Math.PI);          // top EW street, pointed north at the boundary
    return { placed: { x: 0, z: 62 } };
  });
  await hold(['KeyW', 'ShiftLeft'], 5000);
  st = await page.evaluate(READ);
  await shot('at-the-district-edge');
  const edgeRes = { ...edge, hero: st.hero, inDistrict: st.inDistrict, hudText: st.hudText };
  await hold(['KeyW', 'ShiftLeft'], 5000);
  st = await page.evaluate(READ);
  await shot('past-the-district-edge');
  check('drive at the district boundary', { ...edgeRes, after10s: { hero: st.hero, inDistrict: st.inDistrict, objective: st.mission.current, distance: st.mission.pointer && st.mission.pointer.distance } });

  /* ---------------- 8. R mid-run ---------------------------------------- */
  st = await page.evaluate(READ);
  const preR = { state: st.mission.state, elapsed: st.mission.elapsed, delivered: st.mission.delivered, index: st.mission.current && st.mission.current.index, best: st.mission.best, penalty: st.mission.penalty };
  await tap('KeyR');
  await page.waitForTimeout(400);
  st = await page.evaluate(READ);
  check('R mid-run', { preR, postR: { state: st.mission.state, elapsed: st.mission.elapsed, delivered: st.mission.delivered, index: st.mission.current.index, best: st.mission.best, penalty: st.mission.penalty }, hudText: st.hudText });

  /* ---------------- 9. R spam / double restart -------------------------- */
  await tap('KeyR'); await tap('KeyR');
  st = await page.evaluate(READ);
  check('R twice more', { state: st.mission.state, elapsed: st.mission.elapsed, index: st.mission.current.index, errors: await page.evaluate(() => (window.__ERRORS || []).length) });

  /* ---------------- 10. the persisted best ------------------------------ */
  const stored = await page.evaluate(() => {
    const o = {}; for (const k of Object.keys(localStorage)) if (k.startsWith('mirage')) o[k] = localStorage.getItem(k); return o;
  });
  check('persisted best time', { stored });

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ results, errors: await page.evaluate(() => window.__ERRORS || []), console: logs }, null, 1));
  process.stdout.write(`\nwrote ${OUT}\n`);
  await browser.close(); await server.close();
}
main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
