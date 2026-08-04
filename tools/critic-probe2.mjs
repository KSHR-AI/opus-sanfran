#!/usr/bin/env node
/**
 * tools/critic-probe2.mjs — the break-it pass that needs a run in progress.
 * Drives (real keys, autopilot steering off the lane graph) to the first
 * pickup, then does the things a player would do while holding a package.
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
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', 'critic-probe2.json'));
const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

const READ = () => {
  const M = window.__MIRAGE; const R = M.registry;
  const g = R.get('gameplay'); const v = R.get('vehicles'); const m = R.get('mission'); const p = R.get('player');
  const heat = R.get('heat'); const hud = document.getElementById('mission-hud');
  return {
    mode: g && g.mode, seated: v && v.seated,
    hero: v && v.hero ? { x: +v.hero.x.toFixed(2), z: +v.hero.z.toFixed(2), yaw: +v.hero.yaw.toFixed(3), speed: +v.hero.speed.toFixed(2), key: v.hero.key } : null,
    player: p ? { x: +p.position.x.toFixed(2), y: +p.position.y.toFixed(2), z: +p.position.z.toFixed(2), speed: +p.actor.speed.toFixed(2), visible: p.actor.group.visible } : null,
    mission: m ? { state: m.state, elapsed: m.elapsed, delivered: m.delivered, carrying: m.carrying, current: m.current, best: m.bestTime, penalty: m.penalty, hud: m.hud, pointer: m.pointer } : null,
    heat: heat ? { level: +(heat.level || 0).toFixed(2), stars: heat.stars } : null,
    hudText: hud ? hud.innerText.replace(/\n/g, ' | ') : null,
  };
};

// the same lane-graph pure-pursuit controller as critic-playrun
const PLAN = (memIn) => {
  const M = window.__MIRAGE; const R = M.registry;
  const ng = R.get('navgraph'); const v = R.get('vehicles'); const m = R.get('mission');
  const mem = memIn || {}; const site = mem.goal || (m && m.current);
  if (!site || !v || !v.hero || !ng) return { keys: [] };
  const h = v.hero;
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
  let poly = window.__CP2;
  const tag = `${site.x.toFixed(1)},${site.z.toFixed(1)}`;
  if (!poly || poly.tag !== tag || mem.replan) {
    const edges = ng.route({ x: h.x, z: h.z }, { x: site.x, z: site.z });
    const pts = [];
    if (edges && edges.length) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i]; const last = i === edges.length - 1;
        const near = i === 0 ? ng.nearestEdge(h.x, h.z) : null;
        const s0 = i === 0 && near && near.edge === e ? near.s : 0;
        if (last) {
          const ns = ng.nearestEdge(site.x, site.z);
          const send = ns && ns.edge === e ? ns.s : e.length;
          for (let s = s0; s < send; s += 8) pts.push(ng.pointOn(e, s));
          pts.push({ x: site.x, z: site.z });
        } else { for (let s = s0; s <= e.length; s += 8) pts.push(ng.pointOn(e, s)); pts.push(ng.pointOn(e, e.length)); }
      }
    } else pts.push({ x: site.x, z: site.z });
    poly = { tag, pts, i: 0 }; window.__CP2 = poly;
  }
  const pts = poly.pts;
  let bi = poly.i, bd = Infinity;
  for (let i = poly.i; i < Math.min(pts.length, poly.i + 40); i++) { const d = Math.hypot(pts[i].x - h.x, pts[i].z - h.z); if (d < bd) { bd = d; bi = i; } }
  poly.i = bi;
  const sp = Math.abs(h.speed || 0);
  const L = Math.max(9, Math.min(26, 7 + sp * 0.55));
  let acc = 0, li = bi;
  for (let i = bi; i < pts.length - 1; i++) { acc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z); li = i + 1; if (acc >= L) break; }
  const aim = pts[li];
  const dist = Math.hypot(site.x - h.x, site.z - h.z);
  let curve = 0, cacc = 0;
  for (let i = bi; i < pts.length - 2 && cacc < 45; i++) {
    const a1 = Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    const a2 = Math.atan2(pts[i + 2].x - pts[i + 1].x, pts[i + 2].z - pts[i + 1].z);
    curve += Math.abs(wrap(a2 - a1)); cacc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
  }
  const err = wrap(Math.atan2(aim.x - h.x, aim.z - h.z) - h.yaw);
  let target = 28;
  if (curve > 0.35) target = 15; if (curve > 0.9) target = 11;
  if (Math.abs(err) > 0.5) target = Math.min(target, 10);
  if (dist < (mem.stopShort || 12) + 14) target = Math.min(target, 9);
  if (mem.unstick) target = 6;
  const keys = [];
  if (mem.unstick) { keys.push('KeyS'); keys.push(err > 0 ? 'KeyD' : 'KeyA'); }
  else if (mem.stopShort && dist < mem.stopShort) { keys.push('Space'); }
  else {
    if (sp < target * 0.98) keys.push('KeyW'); else if (sp > target * 1.16) keys.push('Space');
    if (err > 0.035) keys.push('KeyA'); else if (err < -0.035) keys.push('KeyD');
  }
  return { keys, dist: +dist.toFixed(1), sp: +sp.toFixed(1), err: +err.toFixed(2) };
};

async function main() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({ headless: argv.includes('--headless'), args: ['--use-angle=metal', '--enable-gpu'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const logs = []; page.on('console', (m) => logs.push(m.text()));
  page.on('pageerror', (e) => logs.push('PAGEERROR ' + String(e)));
  await page.goto(`${server.url}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(600);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (c) => { await page.keyboard.down(KEYMAP[c]); await page.waitForTimeout(50); await page.keyboard.up(KEYMAP[c]); await page.waitForTimeout(150); };
  const hold = async (k, ms) => { await setKeys(k); await page.waitForTimeout(ms); await setKeys([]); };
  let shotN = 0;
  const shot = async (n) => { if (!SHOTDIR) return; fs.mkdirSync(SHOTDIR, { recursive: true }); await page.screenshot({ path: path.join(SHOTDIR, `${String(shotN++).padStart(2, '0')}-${n}.png`) }); };
  const results = []; const check = (name, d) => { results.push({ name, ...d }); process.stdout.write(`\n== ${name}\n${JSON.stringify(d, null, 1)}\n`); };

  /** autopilot until `done(state)` or timeout */
  const drive = async (mem, ms, done) => {
    const t0 = Date.now(); let unstickUntil = 0, stuck = 0;
    while (Date.now() - t0 < ms) {
      mem.unstick = Date.now() < unstickUntil;
      const plan = await page.evaluate(PLAN, mem);
      mem.replan = false;
      await setKeys(plan.keys || []);
      await page.waitForTimeout(45);
      const s = await page.evaluate(READ);
      if (done && done(s, plan)) { await setKeys([]); return s; }
      if (s.mode === 'car' && Math.abs(s.hero.speed) < 1.2 && !mem.unstick) {
        stuck += 45; if (stuck > 1500) { unstickUntil = Date.now() + 1100; stuck = 0; mem.replan = true; }
      } else if (!mem.unstick) stuck = 0;
    }
    await setKeys([]);
    return page.evaluate(READ);
  };

  await tap('KeyW');

  /* --------- A. on-foot walking speed, measured -------------------------- */
  await page.evaluate(() => window.__MIRAGE.registry.get('gameplay').aim(Math.PI));   // -z... aim sets rig yaw
  let a0 = (await page.evaluate(READ)).player;
  await hold(['KeyW', 'ShiftLeft'], 3000);
  let a1 = (await page.evaluate(READ)).player;
  check('on foot: 3 s of W+Shift', { from: a0, to: a1, metres: +Math.hypot(a1.x - a0.x, a1.z - a0.z).toFixed(2), expected: '~14 m at 5.1 m/s' });

  /* --------- A2. E with no car in range: what does the player see? ------- */
  const farFromCars = await page.evaluate(() => {
    const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
    return v.drivableNear(p.position.x, p.position.z, 1e9)[0].d;
  });
  const hudBeforeE = (await page.evaluate(READ)).hudText;
  await tap('KeyE');
  const s0 = await page.evaluate(READ);
  check('E pressed with the nearest car out of range', {
    nearestCarMetres: +farFromCars.toFixed(1), enterRange: 6.0, mode: s0.mode,
    hudBeforeE, hudAfterE: s0.hudText,
    onScreenFeedback: hudBeforeE === s0.hudText ? 'none — console only' : 'changed',
    consoleTail: logs.filter((l) => /nothing to get into/.test(l)).slice(-1),
  });

  /* --------- B. get in a car and drive to the first pickup ---------------- */
  for (let i = 0; i < 25; i++) {
    const r = await page.evaluate(() => {
      const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player'); const g = M.registry.get('gameplay');
      const c = v.drivableNear(p.position.x, p.position.z, 1e9)[0];
      const dx = c.v.x - p.position.x, dz = c.v.z - p.position.z;
      g.aim(Math.atan2(-dx, -dz));
      return { d: +c.d.toFixed(1), key: c.v.key };
    });
    if (r.d < 5.0) break;
    await hold(['KeyW', 'ShiftLeft'], 400);
  }
  await tap('KeyE');
  let st = await page.evaluate(READ);
  check('seated', { mode: st.mode, car: st.hero && st.hero.key });
  st = await drive({}, 120000, (s) => s.mission.carrying === true);
  check('reached the first pickup by driving', { carrying: st.mission.carrying, state: st.mission.state, elapsed: st.mission.elapsed, objective: st.mission.current, hudText: st.hudText });
  await shot('carrying');
  if (!st.mission.carrying) { fs.writeFileSync(OUT, JSON.stringify({ results, logs }, null, 1)); await browser.close(); await server.close(); return; }

  /* --------- C. abandon the car ON the way, take another ----------------- */
  const carA = st.hero.key;
  await tap('KeyE');
  let s2 = await page.evaluate(READ);
  const afterOut = { mode: s2.mode, carrying: s2.mission.carrying, player: s2.player, clockStillRunning: s2.mission.elapsed };
  await page.waitForTimeout(1500);
  let s3 = await page.evaluate(READ);
  // walk to the next nearest car and take it
  let walkTries = 0, gotCar = null;
  while (walkTries++ < 25) {
    const r = await page.evaluate(() => {
      const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player'); const g = M.registry.get('gameplay');
      const near = v.drivableNear(p.position.x, p.position.z, 1e9).filter((c) => c.v !== v.hero);
      if (!near.length) return { d: 1e9 };
      const c = near[0]; const dx = c.v.x - p.position.x, dz = c.v.z - p.position.z;
      g.aim(Math.atan2(-dx, -dz));
      return { d: +c.d.toFixed(1), key: c.v.key, speed: +(c.v.speed || 0).toFixed(1) };
    });
    if (r.d < 5.2) { await setKeys([]); await tap('KeyE'); gotCar = r; break; }
    await hold(['KeyW', 'ShiftLeft'], 400);
  }
  let s4 = await page.evaluate(READ);
  check('leave the car mid-leg and take a DIFFERENT one while carrying', {
    carA, afterOut, clockAfter1_5sOnFoot: s3.mission.elapsed, walkedTo: gotCar,
    modeNow: s4.mode, carNow: s4.hero && s4.hero.key, carryingStill: s4.mission.carrying,
    delivered: s4.mission.delivered, heat: s4.heat,
  });

  /* --------- D. busted() while seated: does the CAR move? ---------------- */
  let s5 = await page.evaluate(READ);
  const posBefore = s5.hero;
  const bust = await page.evaluate(() => window.__MIRAGE.registry.get('mission').busted());
  await page.waitForTimeout(250);
  let s6 = await page.evaluate(READ);
  await shot('after-bust-in-car');
  check('busted() while driving', {
    mode: s5.mode, posBefore, bust, posAfter: s6.hero, moved: +Math.hypot(s6.hero.x - posBefore.x, s6.hero.z - posBefore.z).toFixed(2),
    elapsedBefore: s5.mission.elapsed, elapsedAfter: s6.mission.elapsed, penalty: s6.mission.penalty,
    carryingBefore: s5.mission.carrying, carryingAfter: s6.mission.carrying, hudText: s6.hudText,
  });

  /* --------- E. park ON the beacon, get out, walk into it ---------------- */
  const goal = (await page.evaluate(READ)).mission.current;
  st = await drive({ stopShort: 16 }, 120000, (s, p) => p.dist != null && p.dist < 17);
  const near = await page.evaluate(READ);
  await hold(['Space'], 900);
  let s7 = await page.evaluate(READ);
  const stoppedAt = s7.hero;
  await tap('KeyE');
  let s8 = await page.evaluate(READ);
  const outAt = s8.player;
  await page.evaluate(() => {
    const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const m = M.registry.get('mission'); const p = M.registry.get('player');
    const s = m.current; g.aim(Math.atan2(-(s.x - p.position.x), -(s.z - p.position.z)));
  });
  await hold(['KeyW', 'ShiftLeft'], 5000);
  let s9 = await page.evaluate(READ);
  await shot('on-foot-into-the-beacon');
  check('stop short, get out, walk into the beacon', {
    goal, stoppedAt, distanceWhenStopped: +Math.hypot(stoppedAt.x - goal.x, stoppedAt.z - goal.z).toFixed(1),
    triggeredFromTheCar: near.mission.current.index !== goal.index,
    outAt, playerAfterWalk: s9.player, walked: +Math.hypot(s9.player.x - outAt.x, s9.player.z - outAt.z).toFixed(1),
    distanceNow: +Math.hypot(s9.player.x - goal.x, s9.player.z - goal.z).toFixed(1),
    objectiveNow: s9.mission.current, delivered: s9.mission.delivered, carrying: s9.mission.carrying,
    footRadius: 'documented 5.2 m',
  });

  /* --------- F. boost an occupied car: exit next to moving traffic ------- */
  let heat0 = (await page.evaluate(READ)).heat;
  let boosted = null;
  for (let i = 0; i < 40; i++) {
    const r = await page.evaluate(() => {
      const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player'); const g = M.registry.get('gameplay');
      const mv = v.moving.filter((c) => c !== v.hero && Math.abs(c.speed || 0) > 2.5);
      if (!mv.length) return { d: 1e9 };
      let best = mv[0], bd = 1e9;
      for (const c of mv) { const d = Math.hypot(c.x - p.position.x, c.z - p.position.z); if (d < bd) { bd = d; best = c; } }
      const dx = best.x - p.position.x, dz = best.z - p.position.z;
      g.aim(Math.atan2(-dx, -dz));
      return { d: +bd.toFixed(1), key: best.key, speed: +best.speed.toFixed(1) };
    });
    if (r.d < 5.0) { await setKeys([]); await tap('KeyE'); boosted = r; break; }
    await hold(['KeyW', 'ShiftLeft'], 300);
  }
  let s10 = await page.evaluate(READ);
  check('boost an occupied car (walk into moving traffic, press E)', {
    heatBefore: heat0, target: boosted, modeNow: s10.mode, carNow: s10.hero && s10.hero.key,
    heatAfter: s10.heat, hudText: s10.hudText,
    consoleTail: logs.filter((l) => /entered |wanted|heat/i.test(l)).slice(-4),
  });
  await shot('after-boost');

  /* --------- G. drive out of the district -------------------------------- */
  if ((await page.evaluate(READ)).mode !== 'car') await tap('KeyE');
  let s11 = await page.evaluate(READ);
  if (s11.mode === 'car') {
    const far = await page.evaluate(() => {
      const M = window.__MIRAGE; const v = M.registry.get('vehicles');
      v.place(0, 55, 0);           // x0 street, yaw 0 -> forward +z, straight at the north boundary
      return { at: { x: 0, z: 55 } };
    });
    await hold(['KeyW', 'ShiftLeft'], 6000);
    let s12 = await page.evaluate(READ);
    await shot('north-boundary');
    check('drive north at the district boundary (z max 72.4)', {
      ...far, after6s: s12.hero,
      inDistrict: await page.evaluate(() => { const t = window.__MIRAGE.registry.get('terrain'); const v = window.__MIRAGE.registry.get('vehicles'); return t.inDistrict(v.hero.x, v.hero.z); }),
      hudText: s12.hudText, errors: await page.evaluate(() => (window.__ERRORS || []).length),
    });
  }

  /* --------- H. R mid-run ------------------------------------------------ */
  let s13 = await page.evaluate(READ);
  const preR = { state: s13.mission.state, elapsed: s13.mission.elapsed, delivered: s13.mission.delivered, index: s13.mission.current && s13.mission.current.index, carrying: s13.mission.carrying, penalty: s13.mission.penalty, best: s13.mission.best };
  await tap('KeyR');
  await page.waitForTimeout(500);
  let s14 = await page.evaluate(READ);
  check('R in the middle of a run', { preR, postR: { state: s14.mission.state, elapsed: s14.mission.elapsed, delivered: s14.mission.delivered, index: s14.mission.current.index, carrying: s14.mission.carrying, penalty: s14.mission.penalty, best: s14.mission.best }, hudText: s14.hudText });

  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ results, errors: await page.evaluate(() => window.__ERRORS || []), console: logs }, null, 1));
  process.stdout.write(`\nwrote ${OUT}\n`);
  await browser.close(); await server.close();
}
main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
