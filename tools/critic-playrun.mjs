#!/usr/bin/env node
/**
 * tools/critic-playrun.mjs — an INDEPENDENT critic drives the delivery run with
 * real keyboard input and records what actually happened.
 *
 * Not a unit test. It boots the game the way a player does (bare URL, headed
 * window), presses W/A/S/D/Shift/Space/E/R as real key events, and reads the
 * world ONLY to decide where to steer — never to advance the run. Every pickup
 * and delivery in the log was earned by driving a car onto the beacon.
 *
 *   node tools/critic-playrun.mjs --out run.json [--headless] [--max 900]
 */
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const normalisePw = (m) => (m && m.chromium ? m : (m && m.default) || m);
async function loadPlaywright() {
  try { return normalisePw(await import('playwright')); } catch { /* fall through */ }
  return normalisePw(await import(`file://${path.join(__dirname, 'node_modules', 'playwright', 'index.js')}`));
}

const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf(k); return i >= 0 ? argv[i + 1] : d; };
const has = (k) => argv.includes(k);
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', 'critic-run.json'));
const SHOTDIR = arg('--shots', null);
const MAXS = Number(arg('--max', 900));
const URLQ = arg('--url', 'index.html');
const CLEARBEST = has('--clearbest');

/* ------------------------------------------------------------------ page fns */

/** Everything the controller needs, read in one round trip. */
const READ = () => {
  const M = window.__MIRAGE;
  const R = M.registry;
  const g = R.get('gameplay'); const v = R.get('vehicles');
  const m = R.get('mission'); const p = R.get('player');
  const heat = R.get('heat');
  const hud = document.getElementById('mission-hud');
  return {
    t: performance.now(),
    mode: g ? g.mode : null,
    active: g ? g.active : null,
    seated: v ? v.seated : null,
    hero: v && v.hero ? { x: v.hero.x, z: v.hero.z, yaw: v.hero.yaw, speed: v.hero.speed, key: v.hero.key } : null,
    player: p ? { x: p.position.x, y: p.position.y, z: p.position.z } : null,
    mission: m ? {
      state: m.state, elapsed: m.elapsed, delivered: m.delivered, carrying: m.carrying,
      current: m.current, best: m.bestTime, final: m.finalTime, penalty: m.penalty,
      awake: m.awake, hud: m.hud, pointer: m.pointer, beacon: m.beacon,
    } : null,
    heat: heat ? (heat.level != null ? heat.level : null) : null,
    hudText: hud ? hud.innerText : null,
    hudOpacity: hud ? Number(getComputedStyle(hud).opacity) : null,
  };
};

/**
 * The controller. Runs IN the page (cheap), returns the key set it wants.
 * It reads navgraph for a route — the same information the beacon and the
 * arrow give a human — and nothing from the mission but the target position.
 */
const PLAN = (memIn) => {
  const M = window.__MIRAGE;
  const R = M.registry;
  const ng = R.get('navgraph'); const v = R.get('vehicles'); const m = R.get('mission');
  const mem = memIn || {};
  const site = m && m.current;
  if (!site || !v || !v.hero || !ng) return { keys: [], why: 'no target' };
  const h = v.hero;
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

  /* --- (re)plan the polyline when the target changed or we drifted off --- */
  let poly = window.__CRITIC_POLY;
  const tag = `${site.index}:${site.x.toFixed(1)},${site.z.toFixed(1)}`;
  const needNew = !poly || poly.tag !== tag || mem.replan;
  if (needNew) {
    const edges = ng.route({ x: h.x, z: h.z }, { x: site.x, z: site.z });
    const pts = [];
    if (edges && edges.length) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const last = i === edges.length - 1;
        // sample this edge from ~where we are (first edge) to its end
        const near = i === 0 ? ng.nearestEdge(h.x, h.z) : null;
        let s0 = i === 0 && near && near.edge === e ? near.s : 0;
        const s1 = last ? null : e.length;
        if (last) {
          // walk to the site's own projection on this edge
          const ns = ng.nearestEdge(site.x, site.z);
          const send = ns && ns.edge === e ? ns.s : e.length;
          for (let s = s0; s < send; s += 8) pts.push(ng.pointOn(e, s));
          pts.push({ x: site.x, z: site.z });
        } else {
          for (let s = s0; s <= s1; s += 8) pts.push(ng.pointOn(e, s));
          pts.push(ng.pointOn(e, e.length));
        }
      }
    } else {
      pts.push({ x: site.x, z: site.z });
    }
    poly = { tag, pts, i: 0 };
    window.__CRITIC_POLY = poly;
  }

  /* --- advance the index to the closest point ahead of us --- */
  const pts = poly.pts;
  let bi = poly.i, bd = Infinity;
  for (let i = poly.i; i < Math.min(pts.length, poly.i + 40); i++) {
    const d = Math.hypot(pts[i].x - h.x, pts[i].z - h.z);
    if (d < bd) { bd = d; bi = i; }
  }
  poly.i = bi;

  /* --- lookahead scaled with speed --- */
  const sp = Math.abs(h.speed || 0);
  const L = Math.max(9, Math.min(26, 7 + sp * 0.55));
  let acc = 0, li = bi;
  for (let i = bi; i < pts.length - 1; i++) {
    acc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    li = i + 1;
    if (acc >= L) break;
  }
  const aim = pts[li];
  const distToGoal = Math.hypot(site.x - h.x, site.z - h.z);

  /* --- curvature ahead: how sharp is the road in the next ~45 m --- */
  let curve = 0, cacc = 0;
  for (let i = bi; i < pts.length - 2 && cacc < 45; i++) {
    const a1 = Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    const a2 = Math.atan2(pts[i + 2].x - pts[i + 1].x, pts[i + 2].z - pts[i + 1].z);
    curve += Math.abs(wrap(a2 - a1));
    cacc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
  }

  const err = wrap(Math.atan2(aim.x - h.x, aim.z - h.z) - h.yaw);

  /* --- speed target --- */
  let target = 30;
  if (curve > 0.35) target = 15;
  if (curve > 0.9) target = 11;
  if (Math.abs(err) > 0.5) target = Math.min(target, 10);
  if (distToGoal < 30) target = Math.min(target, 18);
  if (mem.unstick) target = 6;

  const keys = [];
  const dead = 0.035;
  if (mem.unstick) {
    keys.push('KeyS');
    if (err > 0) keys.push('KeyD'); else keys.push('KeyA');   // reverse steer inverts
  } else {
    if (sp < target * 0.98) keys.push('KeyW');
    else if (sp > target * 1.16) keys.push('Space');
    if (err > dead) keys.push('KeyA');
    else if (err < -dead) keys.push('KeyD');
    if (target >= 28 && sp > 20 && Math.abs(err) < 0.08 && curve < 0.15 && distToGoal > 90) keys.push('ShiftLeft');
  }
  return {
    keys, why: '', err: +err.toFixed(3), curve: +curve.toFixed(2), sp: +sp.toFixed(1),
    target, distToGoal: +distToGoal.toFixed(1), aim, ptsLeft: pts.length - bi,
  };
};

/* ------------------------------------------------------------------- runner */

const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

async function main() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({
    headless: has('--headless'),
    args: ['--use-angle=metal', '--enable-gpu', '--window-size=1280,820'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const console_ = [];
  page.on('console', (msg) => {
    const line = { t: Date.now(), type: msg.type(), text: msg.text() };
    console_.push(line);
    if (/\[80-mission\]|\[70-gameplay\]|error|Error/.test(line.text)) process.stdout.write(`  · ${line.text}\n`);
  });
  page.on('pageerror', (e) => { console_.push({ t: Date.now(), type: 'pageerror', text: String(e) }); });

  const url = `${server.url}/${URLQ}`;
  process.stdout.write(`opening ${url}\n`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (CLEARBEST) {
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('mirage.mission')) localStorage.removeItem(k); });
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(700);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (code) => { await page.keyboard.down(KEYMAP[code]); await page.waitForTimeout(40); await page.keyboard.up(KEYMAP[code]); };

  const shots = [];
  const shot = async (name) => {
    if (!SHOTDIR) return;
    fs.mkdirSync(SHOTDIR, { recursive: true });
    const f = path.join(SHOTDIR, `${String(shots.length).padStart(2, '0')}-${name}.png`);
    await page.screenshot({ path: f });
    shots.push(f);
  };

  const log = [];
  const rec = (what, extra) => { log.push({ wall: Date.now(), what, ...extra }); process.stdout.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${what} ${extra ? JSON.stringify(extra).slice(0, 160) : ''}\n`); };

  const t0 = Date.now();
  /* --- wake: one real key press --- */
  await tap('KeyW');
  let st = await page.evaluate(READ);
  rec('boot', { mode: st.mode, active: st.active, awake: st.mission && st.mission.awake, player: st.player, objective: st.mission && st.mission.current });
  await shot('boot');

  /* --- get into a car: walk to the nearest drivable one, press E --- */
  let seatTries = 0;
  while (st.mode !== 'car' && seatTries < 40) {
    seatTries++;
    const near = await page.evaluate(() => {
      const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
      const list = v.drivableNear(p.position.x, p.position.z, 1e9);
      return list.slice(0, 3).map((c) => ({ x: c.v.x, z: c.v.z, d: c.d, key: c.v.key, speed: c.v.speed }));
    });
    if (!near.length) { rec('no drivable car at all'); break; }
    const car = near[0];
    if (car.d <= 5.4) {
      await setKeys([]);
      await tap('KeyE');
      await page.waitForTimeout(120);
      st = await page.evaluate(READ);
      rec('pressed E', { mode: st.mode, car: st.hero && st.hero.key, d: +car.d.toFixed(1), wasMoving: +car.speed.toFixed(1) });
      continue;
    }
    // aim the body at the car and run
    await page.evaluate(([tx, tz]) => {
      const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
      const dx = tx - p.position.x, dz = tz - p.position.z;
      g.aim(Math.atan2(-dx, -dz));
    }, [car.x, car.z]);
    await setKeys(['KeyW', 'ShiftLeft']);
    await page.waitForTimeout(Math.min(900, Math.max(150, (car.d - 4) / 5.1 * 1000)));
    st = await page.evaluate(READ);
  }
  await setKeys([]);
  st = await page.evaluate(READ);
  rec('seated', { mode: st.mode, seated: st.seated, hero: st.hero, heat: st.heat });
  await shot('seated');
  if (st.mode !== 'car') { rec('FAILED to get in a car'); }

  /* --- the run --- */
  let mem = { replan: false, unstick: false };
  let stuckAcc = 0, unstickUntil = 0;
  let lastDelivered = 0, lastIndex = -1;
  let firstPickupWall = null, finishWall = null;
  const legs = [];
  let legStart = Date.now();
  const deadline = t0 + MAXS * 1000;
  let ticks = 0;
  let lastShot = 0;

  while (Date.now() < deadline) {
    ticks++;
    const now = Date.now();
    mem.unstick = now < unstickUntil;
    let plan;
    try { plan = await page.evaluate(PLAN, mem); } catch (e) { rec('plan threw', { e: String(e) }); break; }
    mem.replan = false;
    await setKeys(plan.keys || []);
    await page.waitForTimeout(45);
    st = await page.evaluate(READ);
    if (!st.mission) { rec('mission gone'); break; }

    // progress events
    if (st.mission.current && st.mission.current.index !== lastIndex) {
      if (lastIndex >= 0) {
        legs.push({ from: lastIndex, to: st.mission.current.index, secs: +((now - legStart) / 1000).toFixed(2) });
      }
      if (lastIndex >= 0 && firstPickupWall === null) firstPickupWall = now;
      lastIndex = st.mission.current.index;
      legStart = now;
      mem.replan = true;
      rec('objective', { index: st.mission.current.index, kind: st.mission.current.kind, delivered: st.mission.delivered, elapsed: st.mission.elapsed, carrying: st.mission.carrying });
      await shot(`obj${st.mission.current.index}-${st.mission.current.kind}`);
    }
    if (st.mission.delivered !== lastDelivered) {
      lastDelivered = st.mission.delivered;
      rec('DELIVERED', { n: lastDelivered, elapsed: st.mission.elapsed });
    }
    if (st.mission.state === 'complete') {
      finishWall = now;
      rec('COMPLETE', { final: st.mission.final, best: st.mission.best, penalty: st.mission.penalty });
      await shot('complete');
      break;
    }

    // periodic screenshot for the "can you tell where to go" judgement
    if (SHOTDIR && now - lastShot > 12000) { lastShot = now; await shot(`t${Math.round((now - t0) / 1000)}`); }

    // stuck detection
    if (st.mode === 'car' && Math.abs(st.hero.speed) < 1.2 && !mem.unstick) {
      stuckAcc += 45;
      if (stuckAcc > 1500) { unstickUntil = now + 1200; stuckAcc = 0; mem.replan = true; rec('stuck — reversing', { at: { x: +st.hero.x.toFixed(1), z: +st.hero.z.toFixed(1) }, obj: st.mission.current }); await shot('stuck'); }
    } else if (!mem.unstick) stuckAcc = 0;

    // fell out of the car somehow
    if (st.mode !== 'car') { rec('not in a car any more', { mode: st.mode }); break; }
  }
  await setKeys([]);
  const end = await page.evaluate(READ);

  const out = {
    url, wallSecondsTotal: +((Date.now() - t0) / 1000).toFixed(2),
    firstPickupWall, finishWall,
    wallRunSeconds: firstPickupWall && finishWall ? +((finishWall - firstPickupWall) / 1000).toFixed(2) : null,
    missionElapsed: end.mission ? end.mission.final || end.mission.elapsed : null,
    state: end.mission && end.mission.state,
    delivered: end.mission && end.mission.delivered,
    best: end.mission && end.mission.best,
    penalty: end.mission && end.mission.penalty,
    ticks, legs, log, shots,
    hudText: end.hudText,
    console: console_,
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
  process.stdout.write(`\nwrote ${OUT}\nstate=${out.state} delivered=${out.delivered} missionElapsed=${out.missionElapsed} wallRun=${out.wallRunSeconds}\n`);

  if (!has('--keep')) { await browser.close(); await server.close(); }
  else process.stdout.write('browser left open (--keep)\n');
}

main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
