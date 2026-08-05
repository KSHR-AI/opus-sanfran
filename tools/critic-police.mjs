#!/usr/bin/env node
/**
 * tools/critic-police.mjs — an INDEPENDENT player drives the delivery run with
 * real keyboard input, WITH THE POLICE ON, and records what actually happened.
 *
 * Every pickup, delivery, boost, bust and escape in the log was earned by
 * pressing W/A/S/D/Shift/Space/E/R as real key events. The world is READ (to
 * decide where to steer, the same information the beacon gives a human, and to
 * instrument the pursuit) but never DRIVEN: no mission.* or police.* call ever
 * advances anything.
 *
 *   node tools/critic-police.mjs --scenario careful --out shots/careful.json
 *
 * Scenarios
 *   careful   full 3-delivery run, PARKED cars only, sane speeds. Zero heat?
 *   provoke   boost an OCCUPIED car, then try to outdrive the pursuit.
 *   bust      boost, then stop and let them take you. Then keep running.
 *   break     bust twice running, bust while carrying, restart mid-chase,
 *             bail out on foot mid-chase, steal a police car.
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
const SCENARIO = arg('--scenario', 'careful');
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', `critic-police-${SCENARIO}.json`));
const SHOTDIR = arg('--shots', null);
const MAXS = Number(arg('--max', 900));
const CLEARBEST = has('--clearbest');

/* ------------------------------------------------------------------ page fns */

const READ = () => {
  const M = window.__MIRAGE; const R = M.registry;
  const g = R.get('gameplay'); const v = R.get('vehicles');
  const m = R.get('mission'); const p = R.get('player');
  const heat = R.get('heat'); const pol = R.get('police');
  const hud = document.getElementById('mission-hud');
  return {
    t: performance.now(),
    mode: g ? g.mode : null,
    seated: v ? !!v.seated : null,
    hero: v && v.hero ? { x: +v.hero.x.toFixed(2), z: +v.hero.z.toFixed(2), yaw: v.hero.yaw, speed: +(v.hero.speed || 0).toFixed(2), key: v.hero.key } : null,
    player: p ? { x: +p.position.x.toFixed(2), z: +p.position.z.toFixed(2) } : null,
    mission: m ? {
      state: m.state, elapsed: +m.elapsed.toFixed(2), delivered: m.delivered, carrying: m.carrying,
      current: m.current, best: m.bestTime, final: m.finalTime, penalty: m.penalty,
    } : null,
    heat: heat ? { level: heat.level, stars: heat.stars, sinceRaise: heat.sinceRaise, reasons: heat.reasons } : null,
    police: pol ? {
      chasing: pol.chasing, fleet: pol.fleet, wanted: pol.wanted, gap: pol.gap === Infinity ? null : +pol.gap.toFixed(1),
      units: pol.units, closing: pol.closing, escape: pol.escape, stats: pol.stats,
      offences: pol.offences, lastBust: pol.lastBust, hud: pol.hud,
    } : null,
    carsTotal: v ? v.all.length : null,
    errors: (window.__ERRORS || []).map((e) => String(e && e.message || e)).slice(0, 20),
    hudText: hud ? hud.innerText : null,
  };
};

/** Per-frame recorder — the pursuit numbers, sampled at frame rate, not poll rate. */
const RECORDER = () => {
  if (window.__REC) return;
  const R = window.__MIRAGE.registry;
  window.__REC = { rows: [], t0: performance.now(), last: performance.now(), n: 0, sum: 0, clamped: 0, worst: 0 };
  const wrapNear = (ng, x, z) => { try { return ng.nearestEdge(x, z); } catch { return null; } };
  const tick = () => {
    const F = window.__REC;
    const now = performance.now(); const dt = (now - F.last) / 1000; F.last = now;
    F.n++; F.sum += dt; F.clamped += Math.min(Math.max(dt, 0), 0.05); if (dt > F.worst) F.worst = dt;
    try {
      const pol = R.get('police'); const heat = R.get('heat'); const v = R.get('vehicles');
      const ng = R.get('navgraph'); const sig = R.get('signals'); const g = R.get('gameplay');
      const pl = R.get('player');
      const hero = v && v.hero ? v.hero : null;
      const px = hero ? hero.x : (pl ? pl.position.x : 0);
      const pz = hero ? hero.z : (pl ? pl.position.z : 0);
      const units = [];
      if (pol) {
        for (const u of pol.units) {
          const d = Math.hypot(u.x - px, u.z - pz);
          let red = null, toNode = null;
          if (u.pursuing && ng && sig) {
            const ne = wrapNear(ng, u.x, u.z);
            if (ne && ne.edge) {
              try {
                const s = sig.forEdge(ne.edge);
                red = s ? s.color : null;
                toNode = +(ne.edge.length - ne.s).toFixed(1);
              } catch { /* no signal on this edge */ }
            }
          }
          units.push({ u: u.unit, p: u.pursuing ? 1 : 0, s: u.speed, d: +d.toFixed(1), so: u.standoff ? 1 : 0, hd: u.hasDriver ? 1 : 0, c: red, tn: toNode });
        }
      }
      F.rows.push({
        t: +((now - F.t0) / 1000).toFixed(2),
        hl: heat ? heat.level : null,
        ch: pol ? pol.chasing : null,
        gap: pol ? (pol.gap === Infinity ? null : +pol.gap.toFixed(1)) : null,
        ps: hero ? +(hero.speed || 0).toFixed(2) : null,
        md: g ? g.mode : null,
        px: +px.toFixed(1), pz: +pz.toFixed(1),
        ev: pol ? pol.escape.held : null, ac: pol ? (pol.escape.acquired ? 1 : 0) : null,
        bh: pol ? pol.closing.held : null,
        units,
      });
      if (F.rows.length > 60000) F.rows.splice(0, 20000);
    } catch (e) { /* keep the loop alive */ }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
};

/** Route-following controller. Returns the key set it wants. `goal` overrides
 *  the mission objective (used to flee, and to walk to a chosen car). */
const PLAN = (memIn) => {
  const M = window.__MIRAGE; const R = M.registry;
  const ng = R.get('navgraph'); const v = R.get('vehicles'); const m = R.get('mission');
  const mem = memIn || {};
  const site = mem.goal || (m && m.current);
  if (!site || !v || !v.hero || !ng) return { keys: [], why: 'no target' };
  const h = v.hero;
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

  let poly = window.__CRITIC_POLY;
  const tag = `${site.index != null ? site.index : 'g'}:${site.x.toFixed(1)},${site.z.toFixed(1)}`;
  const needNew = !poly || poly.tag !== tag || mem.replan;
  if (needNew) {
    const edges = ng.route({ x: h.x, z: h.z }, { x: site.x, z: site.z });
    const pts = [];
    if (edges && edges.length) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const last = i === edges.length - 1;
        const near = i === 0 ? ng.nearestEdge(h.x, h.z) : null;
        const s0 = i === 0 && near && near.edge === e ? near.s : 0;
        if (last) {
          const ns = ng.nearestEdge(site.x, site.z);
          const send = ns && ns.edge === e ? ns.s : e.length;
          for (let s = s0; s < send; s += 8) pts.push(ng.pointOn(e, s));
          pts.push({ x: site.x, z: site.z });
        } else {
          for (let s = s0; s <= e.length; s += 8) pts.push(ng.pointOn(e, s));
          pts.push(ng.pointOn(e, e.length));
        }
      }
    } else pts.push({ x: site.x, z: site.z });
    poly = { tag, pts, i: 0 };
    window.__CRITIC_POLY = poly;
  }

  const pts = poly.pts;
  let bi = poly.i, bd = Infinity;
  for (let i = poly.i; i < Math.min(pts.length, poly.i + 40); i++) {
    const d = Math.hypot(pts[i].x - h.x, pts[i].z - h.z);
    if (d < bd) { bd = d; bi = i; }
  }
  poly.i = bi;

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

  let curve = 0, cacc = 0;
  for (let i = bi; i < pts.length - 2 && cacc < 45; i++) {
    const a1 = Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    const a2 = Math.atan2(pts[i + 2].x - pts[i + 1].x, pts[i + 2].z - pts[i + 1].z);
    curve += Math.abs(wrap(a2 - a1));
    cacc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
  }

  const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
  let block = null;
  for (const c of v.all) {
    if (c === h) continue;
    const rx = c.x - h.x, rz = c.z - h.z;
    const ahead = rx * fx + rz * fz;
    if (ahead < 1 || ahead > 22) continue;
    const lat = rx * fz - rz * fx;
    if (Math.abs(lat) > 3.0) continue;
    if (!block || ahead < block.ahead) block = { ahead: +ahead.toFixed(1), lat: +lat.toFixed(1), speed: +(c.speed || 0).toFixed(1), key: c.key };
  }
  /* Anybody on foot in front of us? A careful driver brakes for them. */
  let ped = null;
  const act = R.get('actors');
  if (act && act.peds) {
    for (const q of act.peds) {
      const rx = q.x - h.x, rz = q.z - h.z;
      const ahead = rx * fx + rz * fz;
      if (ahead < 0.5 || ahead > 14) continue;
      const lat = rx * fz - rz * fx;
      /* The car's own half width plus a margin, not the whole pavement: a
         careful driver slows for somebody IN THE ROAD, not for everyone
         standing at a kerb — which is what stopped the second run dead. */
      if (Math.abs(lat) > 1.7) continue;
      if (!ped || ahead < ped.ahead) ped = { ahead: +ahead.toFixed(1), lat: +lat.toFixed(1) };
    }
  }
  let aimx = aim.x, aimz = aim.z;
  if (block && Math.abs(block.speed) < 3 && sp < 12) {
    const side = block.lat >= 0 ? 1 : -1;
    aimx += -fz * side * 4.2; aimz += fx * side * 4.2;
  }
  const err = wrap(Math.atan2(aimx - h.x, aimz - h.z) - h.yaw);

  let target = mem.hot ? 34 : 30;
  if (curve > 0.35) target = mem.hot ? 18 : 15;
  if (curve > 0.9) target = mem.hot ? 13 : 11;
  if (Math.abs(err) > 0.5) target = Math.min(target, mem.hot ? 12 : 10);
  if (!mem.goal && distToGoal < 30) target = Math.min(target, 18);
  if (mem.cap) target = Math.min(target, mem.cap);
  /* Follow, don't ram: match the car in front rather than driving through it.
     Only a genuinely stopped car gets overtaken (the nudge above). */
  if (!mem.hot && block && block.ahead < 16 && Math.abs(block.speed) > 2) {
    target = Math.min(target, Math.max(3, Math.abs(block.speed) * (block.ahead < 9 ? 0.75 : 1.0)));
  }
  if (!mem.hot && block && block.ahead < 7 && Math.abs(block.speed) <= 2) target = Math.min(target, 4);
  if (!mem.hot && ped && !mem.ignorePed) target = Math.min(target, ped.ahead < 6 ? 0 : 6);
  if (mem.unstick) target = 6;

  const keys = [];
  const dead = 0.035;
  if (mem.halt) {
    keys.push('Space');
  } else if (mem.unstick) {
    keys.push('KeyS');
    /* Reverse steer inverts. `mem.unstickSide` pins the direction for the whole
       recovery so we do not saw back and forth into the same hydrant. */
    if (mem.unstickSide ? mem.unstickSide > 0 : err > 0) keys.push('KeyD'); else keys.push('KeyA');
  } else if (target <= 0.5) {
    keys.push('Space');
    if (err > dead) keys.push('KeyA'); else if (err < -dead) keys.push('KeyD');
  } else {
    if (sp < target * 0.98) keys.push('KeyW');
    else if (sp > target * 1.16) keys.push('Space');
    if (err > dead) keys.push('KeyA');
    else if (err < -dead) keys.push('KeyD');
    const sprintOk = mem.hot ? (sp > 14 && Math.abs(err) < 0.16 && curve < 0.3)
      : (target >= 28 && sp > 20 && Math.abs(err) < 0.08 && curve < 0.15 && distToGoal > 90);
    if (sprintOk) keys.push('ShiftLeft');
  }
  return { keys, err: +err.toFixed(3), curve: +curve.toFixed(2), sp: +sp.toFixed(1), target, distToGoal: +distToGoal.toFixed(1), block, ped };
};

/* ------------------------------------------------------------------- runner */

const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

async function main() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({ headless: !has('--headed'), args: ['--use-angle=metal', '--enable-gpu', '--window-size=1280,820'] });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  const console_ = [];
  page.on('console', (msg) => {
    const line = { t: Date.now(), type: msg.type(), text: msg.text() };
    console_.push(line);
    if (/\[90-police\]|\[80-mission\]|\[70-gameplay\]|Error/.test(line.text)) process.stdout.write(`  · ${line.text}\n`);
  });
  page.on('pageerror', (e) => { console_.push({ t: Date.now(), type: 'pageerror', text: String(e) }); process.stdout.write(`  !! pageerror ${e}\n`); });

  const url = `${server.url}/index.html`;
  process.stdout.write(`opening ${url}  scenario=${SCENARIO}\n`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (CLEARBEST) {
    await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('mirage')) localStorage.removeItem(k); });
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(700);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (code) => { await page.keyboard.down(KEYMAP[code]); await page.waitForTimeout(45); await page.keyboard.up(KEYMAP[code]); };

  const shots = [];
  const shot = async (name) => {
    if (!SHOTDIR) return;
    fs.mkdirSync(SHOTDIR, { recursive: true });
    const f = path.join(SHOTDIR, `${SCENARIO}-${String(shots.length).padStart(2, '0')}-${name}.png`);
    try { await page.screenshot({ path: f, timeout: 8000 }); shots.push(f); } catch { /* did not paint */ }
  };

  const t0 = Date.now();
  const log = [];
  const rec = (what, extra) => {
    log.push({ at: +((Date.now() - t0) / 1000).toFixed(2), what, ...extra });
    process.stdout.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${what} ${extra ? JSON.stringify(extra).slice(0, 220) : ''}\n`);
  };

  await tap('KeyW');
  await page.evaluate(RECORDER);
  let st = await page.evaluate(READ);
  rec('boot', { mode: st.mode, heat: st.heat && st.heat.level, police: st.police && { fleet: st.police.fleet, chasing: st.police.chasing }, objective: st.mission && st.mission.current });

  /* --------------------------------------------------------- car selection */

  /** List candidate cars, tagged occupied/parked. */
  const cars = () => page.evaluate(() => {
    const M = window.__MIRAGE; const R = M.registry;
    const v = R.get('vehicles'); const p = R.get('player');
    /* `v.police` is set on the vehicle itself by buildCruiser. Matching on
       rounded coordinates instead does not work: police.units already rounds,
       so "86.1" never equals "86.10". */
    return v.drivableNear(p.position.x, p.position.z, 1e9).slice(0, 24).map((c) => ({
      x: +c.v.x.toFixed(2), z: +c.v.z.toFixed(2), d: +c.d.toFixed(2), key: c.v.key,
      occupied: !!c.occupied, speed: +(c.speed || 0).toFixed(2),
      cop: !!c.v.police,
    }));
  });

  /** Walk (real W + Shift) toward a point, re-aiming as we go. */
  const walkTo = async (x, z, stopAt = 4.2, budgetMs = 30000) => {
    const t = Date.now();
    while (Date.now() - t < budgetMs) {
      const s = await page.evaluate(([tx, tz]) => {
        const M = window.__MIRAGE; const R = M.registry;
        const g = R.get('gameplay'); const p = R.get('player');
        const dx = tx - p.position.x, dz = tz - p.position.z;
        g.aim(Math.atan2(-dx, -dz));
        return { d: Math.hypot(dx, dz), mode: g.mode };
      }, [x, z]);
      if (s.mode !== 'foot') return s;
      if (s.d <= stopAt) { await setKeys([]); return s; }
      await setKeys(s.d > 12 ? ['KeyW', 'ShiftLeft'] : ['KeyW']);
      await page.waitForTimeout(120);
    }
    await setKeys([]);
    return null;
  };

  /**
   * Get into a car of the requested kind by walking to it and pressing E.
   * kind: 'parked' (unoccupied, stationary) | 'occupied' (has an AI driver) | 'cop'
   */
  const seat = async (kind, budgetMs = 90000) => {
    const t = Date.now();
    let tries = 0;
    while (Date.now() - t < budgetMs && tries < 40) {
      tries++;
      const list = await cars();
      if (!list.length) { rec('no drivable cars'); return false; }
      let want;
      if (kind === 'parked') want = list.find((c) => !c.occupied && Math.abs(c.speed) < 0.4);
      else if (kind === 'cop') want = list.find((c) => c.cop);
      else want = list.find((c) => c.occupied);
      if (!want) { rec(`no ${kind} car in range`, { sample: list.slice(0, 4) }); return false; }
      await walkTo(want.x, want.z, kind === 'parked' ? 4.0 : 4.6, 25000);
      // Only press E if the car we want is genuinely the nearest drivable —
      // toggleSeat takes near[0] and nothing else.
      const near = await page.evaluate(() => {
        const M = window.__MIRAGE; const R = M.registry;
        const v = R.get('vehicles'); const p = R.get('player');
        const n = v.drivableNear(p.position.x, p.position.z, 6.0);
        return n.length ? { d: +n[0].d.toFixed(2), occupied: !!n[0].occupied, key: n[0].v.key, cop: !!n[0].v.police, speed: +(n[0].speed || 0).toFixed(2) } : null;
      });
      if (!near) continue;
      const okKind = kind === 'parked' ? (!near.occupied && Math.abs(near.speed) < 1.0)
        : kind === 'cop' ? near.cop : near.occupied;
      if (!okKind) { rec('nearest car is the wrong kind, moving on', { near, want: kind }); continue; }
      await setKeys([]);
      await tap('KeyE');
      await page.waitForTimeout(160);
      const s = await page.evaluate(READ);
      if (s.mode === 'car') {
        rec('SEATED', { kind, car: s.hero.key, wasOccupied: near.occupied, heat: s.heat.level, reasons: s.heat.reasons.slice(-1) });
        return true;
      }
    }
    return false;
  };

  /* --------------------------------------------------------- the drive loop */

  /**
   * Drive with real keys until `done(st)` returns truthy or the budget runs out.
   * mem.goal, mem.hot, mem.cap, mem.halt shape the controller.
   */
  const drive = async (done, mem, budgetMs) => {
    const t = Date.now();
    let stuckAcc = 0, unstickUntil = 0, lastIndex = -1, stuckN = 0, pedWait = 0;
    while (Date.now() - t < budgetMs) {
      const now = Date.now();
      mem.unstick = now < unstickUntil;
      let plan;
      try { plan = await page.evaluate(PLAN, mem); } catch (e) { rec('plan threw', { e: String(e) }); return 'threw'; }
      mem.replan = false;
      await setKeys(plan.keys || []);
      await page.waitForTimeout(45);
      st = await page.evaluate(READ);
      const r = await done(st, plan, mem);
      if (r) { await setKeys([]); return r; }
      if (st.mission && st.mission.current && st.mission.current.index !== lastIndex) {
        if (lastIndex >= 0) mem.replan = true;
        lastIndex = st.mission.current.index;
        if (!mem.goal) {
          rec('objective', { index: st.mission.current.index, kind: st.mission.current.kind, delivered: st.mission.delivered, elapsed: st.mission.elapsed, carrying: st.mission.carrying, heat: st.heat.level });
          await shot(`obj${st.mission.current.index}`);
        }
      }
      /* Waiting behind a pedestrian is not being stuck — but only for so long.
         Somebody who has not moved out of the way in five seconds is standing
         on the kerb inside our lane box, and we go round. */
      if (plan.ped && Math.abs(st.hero ? st.hero.speed : 0) < 1.2) pedWait += 45; else pedWait = 0;
      mem.ignorePed = pedWait > 5000;
      if (mem.ignorePed && pedWait > 9000) { pedWait = 0; mem.ignorePed = false; }
      if (st.mode === 'car' && Math.abs(st.hero.speed) < 1.2 && !mem.unstick && !mem.halt
          && !(plan.ped && !mem.ignorePed) && !(plan.block && Math.abs(plan.block.speed) > 2)) {
        stuckAcc += 45;
        if (stuckAcc > 1600) {
          stuckAcc = 0; stuckN++;
          mem.replan = true;
          /* Escalate. Sawing forwards and backwards into the same hydrant for
             four minutes is what the first run did; a player would not. */
          mem.unstickSide = stuckN % 2 ? 1 : -1;
          unstickUntil = now + (stuckN < 3 ? 1400 : 2600);
          rec('stuck — reversing', { n: stuckN, at: st.hero, chasing: st.police.chasing });
          if (stuckN >= 4 && !mem.goal) {
            // Back out to a lane point well behind us and drive that first.
            const back = await page.evaluate((n) => {
              /* Not 45 m back down the SAME street — that is how the third run
                 spent four minutes wedging on the same block over and over.
                 Go to a junction a couple of blocks off, on a different
                 street, and drive the route again from there. */
              const R = window.__MIRAGE.registry; const ng = R.get('navgraph'); const v = R.get('vehicles');
              const h = v.hero;
              const cand = ng.nodes
                .map((q) => ({ q, d: Math.hypot(q.x - h.x, q.z - h.z) }))
                .filter((c) => c.d > 70 && c.d < 220)
                .sort((a, b) => a.d - b.d);
              if (!cand.length) return null;
              const pick = cand[Math.min(cand.length - 1, (n * 3) % cand.length)];
              return { x: pick.q.x, z: pick.q.z };
            }, stuckN);
            if (back) { mem.detour = { ...back, until: now + 20000 }; rec('detour — driving back down the lane', back); }
          }
          if (stuckN >= 7 && !mem.noBail) {
            rec('WEDGED — abandoning the car and taking another, the way a player would', { at: st.hero });
            await setKeys([]); await tap('KeyE'); await page.waitForTimeout(300);
            await walkTo(st.hero.x + 14, st.hero.z + 14, 3, 12000);
            let got = await seat('parked', 60000);
            if (!got) {
              // Nothing within reach here — walk a block and try again rather
              // than ending a run that is still perfectly winnable.
              await walkTo(st.hero.x - 25, st.hero.z - 25, 3, 20000);
              got = await seat('parked', 60000);
            }
            rec('bailed to another car', { got });
            stuckN = 0; mem.detour = null; mem.replan = true;
          }
        }
      } else if (!mem.unstick) stuckAcc = 0;
      if (mem.detour) {
        if (Date.now() > mem.detour.until || (st.hero && Math.hypot(st.hero.x - mem.detour.x, st.hero.z - mem.detour.z) < 12)) {
          mem.detour = null; mem.goal = mem.baseGoal || null; mem.replan = true;
        } else if (mem.goal !== mem.detour) { mem.baseGoal = mem.goal || null; mem.goal = mem.detour; mem.replan = true; }
      }
      if (st.mode !== 'car' && !mem.allowFoot) { await setKeys([]); return 'onfoot'; }
    }
    await setKeys([]);
    return 'timeout';
  };

  const dumpRec = () => page.evaluate(() => {
    const F = window.__REC; if (!F) return null;
    const rows = F.rows; F.rows = [];
    const wall = (performance.now() - F.t0) / 1000;
    return { rows, frames: F.n, wall: +wall.toFixed(2), sumDt: +F.sum.toFixed(2), clampedDt: +F.clamped.toFixed(2), worstMs: +(F.worst * 1000).toFixed(1) };
  });

  const out = { scenario: SCENARIO, url, log, shots, phases: {}, console: console_ };
  const finish = async (extra) => {
    Object.assign(out, extra || {});
    out.wallSeconds = +((Date.now() - t0) / 1000).toFixed(2);
    out.final = await page.evaluate(READ);
    fs.mkdirSync(path.dirname(OUT), { recursive: true });
    fs.writeFileSync(OUT, JSON.stringify(out, null, 1));
    process.stdout.write(`\nwrote ${OUT}\n`);
    await browser.close(); await server.close();
  };

  /* ================================================================ CAREFUL */

  if (SCENARIO === 'careful') {
    const ok = await seat('parked');
    if (!ok) { rec('could not seat in a parked car'); await finish({ failed: 'seat' }); return; }
    await shot('seated');
    const mem = { cap: Number(arg('--cap', 26)) };   // sane driving: no sprint, capped speed
    const res = await drive(async (s) => {
      if (s.mission.state === 'complete') return 'complete';
      if (s.heat.level > 0 && !out.phases.firstHeat) {
        out.phases.firstHeat = { at: s.mission.elapsed, level: s.heat.level, reasons: s.heat.reasons };
        rec('HEAT RAISED on the careful run', out.phases.firstHeat);
      }
      return null;
    }, mem, MAXS * 1000);
    rec('careful run ended', { res, state: st.mission.state, delivered: st.mission.delivered, elapsed: st.mission.elapsed, final: st.mission.final, heat: st.heat.level });
    await shot('end');
    const R1 = await dumpRec();
    await finish({ result: res, frame: R1 ? { frames: R1.frames, wall: R1.wall, sumDt: R1.sumDt, clampedDt: R1.clampedDt, clockLost: +(R1.sumDt - R1.clampedDt).toFixed(2), worstMs: R1.worstMs } : null, samples: R1 ? R1.rows.filter((_, i) => i % 10 === 0) : null });
    return;
  }

  /* ============================================== PROVOKE / BUST / BREAK ==== */

  // Everything below starts the same way: get in a parked car, drive a leg to
  // wake the run, then boost an occupied car to bring the law down.
  const startRun = async () => {
    if (!await seat('parked')) { rec('no parked car'); return false; }
    // drive toward the objective for a bit so the run is genuinely under way
    await drive(async (s) => (s.mission.delivered > 0 || s.mission.carrying ? 'carrying' : null), { cap: 28 }, 120000);
    return true;
  };

  /** Get out (E), find an occupied car, boost it. Returns true if heat rose. */
  const boost = async () => {
    const before = (await page.evaluate(READ)).heat.level;
    if (st.mode === 'car') { await tap('KeyE'); await page.waitForTimeout(250); }
    const ok = await seat('occupied', 120000);
    const s = await page.evaluate(READ);
    const rose = s.heat.level > before;
    rec('boost attempt', { ok, heatBefore: before, heatAfter: s.heat.level, reasons: s.heat.reasons.slice(-2), chasing: s.police.chasing });
    return ok && rose;
  };

  if (SCENARIO === 'provoke' || SCENARIO === 'bust') {
    if (!await startRun()) { await finish({ failed: 'start' }); return; }
    rec('run under way', { delivered: st.mission.delivered, carrying: st.mission.carrying, elapsed: st.mission.elapsed });
    if (!await boost()) { rec('BOOST DID NOT RAISE HEAT'); }
    await shot('boosted');
    const t1 = Date.now();
    /* Phase A: watch them come. Short for the bust — heat from a single boost
       is 1.0 and decays at 0.037/s, so a player who wants to be caught has
       about twenty-seven seconds of wanted level to be caught IN. */
    const watchFor = SCENARIO === 'bust' ? 6000 : 25000;
    await drive(async (s) => (Date.now() - t1 > watchFor ? 'watched' : null), { hot: true }, watchFor + 5000);
    const approach = await dumpRec();
    out.phases.approach = summarise(approach);
    rec('approach', out.phases.approach.head);
    await shot('approach');

    if (SCENARIO === 'provoke') {
      // Phase B: try to lose them by driving. Flee to the far corner.
      const t2 = Date.now();
      const far = await page.evaluate(() => {
        const v = window.__MIRAGE.registry.get('vehicles');
        const h = v.hero; return { x: h.z > -160 ? -88 : 88, z: h.z > -160 ? -394 : 62 };
      });
      const res = await drive(async (s) => {
        if (s.police.escape.escapes > 0 || s.heat.level === 0) return 'escaped';
        if (s.police.lastBust) return 'busted';
        return Date.now() - t2 > 150000 ? 'flee-timeout' : null;
      }, { hot: true, goal: far, replan: true }, 160000);
      const flee = await dumpRec();
      out.phases.flee = summarise(flee);
      out.phases.fleeResult = res;
      rec('flee', { res, ...out.phases.flee.head, escape: st.police.escape, heat: st.heat.level });
      await shot('flee-end');
      // Finish the run if it is still alive.
      const res2 = await drive(async (s) => (s.mission.state === 'complete' ? 'complete' : null), { hot: true }, 200000);
      rec('after chase', { res2, state: st.mission.state, delivered: st.mission.delivered, elapsed: st.mission.elapsed, final: st.mission.final });
      await finish({ result: res2 });
      return;
    }

    // BUST: stop dead and let them take you.
    const before = await page.evaluate(READ);
    const t3 = Date.now();
    const res = await drive(async (s) => (s.police.lastBust ? 'busted' : (Date.now() - t3 > 90000 ? 'never-busted' : null)), { halt: true }, 95000);
    const bustRec = await dumpRec();
    out.phases.bust = {
      result: res, summary: summarise(bustRec).head,
      before: { elapsed: before.mission.elapsed, carrying: before.mission.carrying, delivered: before.mission.delivered, penalty: before.mission.penalty, state: before.mission.state, heat: before.heat.level },
      after: null,
    };
    st = await page.evaluate(READ);
    out.phases.bust.after = { elapsed: st.mission.elapsed, carrying: st.mission.carrying, delivered: st.mission.delivered, penalty: st.mission.penalty, state: st.mission.state, heat: st.heat.level, mode: st.mode, lastBust: st.police.lastBust, hud: st.police.hud };
    rec('BUST', out.phases.bust);
    await shot('busted');
    // Does the run continue?
    await page.waitForTimeout(1500);
    st = await page.evaluate(READ);
    rec('post-bust state', { mode: st.mode, seated: st.seated, hero: st.hero, carrying: st.mission.carrying, heat: st.heat.level, chasing: st.police.chasing });
    if (st.mode !== 'car') { await seat('parked', 60000); }
    const res2 = await drive(async (s) => (s.mission.state === "complete" ? "complete" : null), { cap: 28 }, 200000);
    rec('after bust, run continued', { res2, state: st.mission.state, delivered: st.mission.delivered, elapsed: st.mission.elapsed, final: st.mission.final, penalty: st.mission.penalty });
    await finish({ result: res2 });
    return;
  }

  /* ================================================================== BREAK */

  if (SCENARIO === 'break') {
    if (!await startRun()) { await finish({ failed: 'start' }); return; }
    const carrying0 = st.mission.carrying;
    rec('break: run under way', { carrying: carrying0, delivered: st.mission.delivered });

    /* --- 1 + 2: busted while CARRYING, twice running --- */
    for (let i = 0; i < 2; i++) {
      if (!await boost()) rec(`boost ${i} did not raise heat`);
      const t = Date.now();
      const before = await page.evaluate(READ);
      const res = await drive(async (s, p, m) => {
        // Drive for twelve seconds so they have to come and find us, THEN stop
        // and take it. `mem` is live — setting it here is what makes the halt
        // happen at all (a value computed in the object literal never changes).
        if (Date.now() - t > 12000) { m.halt = true; m.hot = false; }
        if (s.police.lastBust && (!before.police.lastBust || s.police.lastBust.at !== before.police.lastBust.at)) return 'busted';
        return Date.now() - t > 100000 ? 'never' : null;
      }, { halt: false, hot: true }, 105000);
      st = await page.evaluate(READ);
      out.phases[`bust${i}`] = {
        res,
        before: { elapsed: before.mission.elapsed, carrying: before.mission.carrying, penalty: before.mission.penalty, heat: before.heat.level },
        after: { elapsed: st.mission.elapsed, carrying: st.mission.carrying, penalty: st.mission.penalty, heat: st.heat.level, mode: st.mode, delivered: st.mission.delivered, state: st.mission.state },
        lastBust: st.police.lastBust, errors: st.errors,
      };
      rec(`bust ${i}`, out.phases[`bust${i}`]);
      await shot(`bust${i}`);
      if (st.mode !== 'car') await seat('parked', 60000);
      await page.waitForTimeout(500);
    }

    /* --- 3: restart mid-chase --- */
    if (!await boost()) rec('boost for restart test did not raise heat');
    await drive(async () => null, { hot: true }, 8000);
    st = await page.evaluate(READ);
    const preRestart = { heat: st.heat.level, chasing: st.police.chasing, fleet: st.police.fleet, elapsed: st.mission.elapsed, penalty: st.mission.penalty };
    await setKeys([]);
    await tap('KeyR');
    await page.waitForTimeout(1500);
    st = await page.evaluate(READ);
    out.phases.restartMidChase = { pre: preRestart, post: { heat: st.heat.level, chasing: st.police.chasing, fleet: st.police.fleet, elapsed: st.mission.elapsed, delivered: st.mission.delivered, penalty: st.mission.penalty, state: st.mission.state, mode: st.mode }, errors: st.errors };
    rec('restart mid-chase', out.phases.restartMidChase);
    await shot('restart');

    /* --- 4: bail out on foot mid-chase --- */
    if (st.mode !== 'car') await seat('parked', 60000);
    if (!await boost()) rec('boost for bail-out test did not raise heat');
    await drive(async (s) => (s.police.gap != null && s.police.gap < 40 ? 'close' : null), { hot: true }, 45000);
    st = await page.evaluate(READ);
    const preBail = { gap: st.police.gap, chasing: st.police.chasing, heat: st.heat.level, mode: st.mode };
    await setKeys([]);
    await tap('KeyE');                      // out of the car, on foot, wanted
    await page.waitForTimeout(400);
    const bail = [];
    for (let i = 0; i < 60; i++) {          // ~30 s of running away on foot
      await page.evaluate(() => {
        const R = window.__MIRAGE.registry; const g = R.get('gameplay'); const p = R.get('player');
        const pol = R.get('police');
        let bx = 0, bz = 0, bd = Infinity;
        for (const u of pol.units) { if (!u.pursuing) continue; const d = Math.hypot(u.x - p.position.x, u.z - p.position.z); if (d < bd) { bd = d; bx = u.x; bz = u.z; } }
        const dx = bd === Infinity ? 1 : p.position.x - bx, dz = bd === Infinity ? 0 : p.position.z - bz;
        g.aim(Math.atan2(-dx, -dz));
      });
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(450);
      const s = await page.evaluate(READ);
      bail.push({ t: i * 0.45, mode: s.mode, gap: s.police.gap, heat: s.heat.level, chasing: s.police.chasing, closing: s.police.closing, bust: s.police.lastBust ? s.police.lastBust.at : null });
      if (s.police.lastBust && (!preBail.lastBust || true) && s.mode !== 'car' && s.police.lastBust.at != null && i > 2 && s.police.lastBust.at > (preBail.bustAt || -1)) { /* keep going, record */ }
    }
    await setKeys([]);
    st = await page.evaluate(READ);
    out.phases.bailOut = { pre: preBail, trace: bail, post: { mode: st.mode, heat: st.heat.level, chasing: st.police.chasing, lastBust: st.police.lastBust }, errors: st.errors };
    rec('bail out on foot', { pre: preBail, post: out.phases.bailOut.post, firstGap: bail[0] && bail[0].gap, lastGap: bail[bail.length - 1] && bail[bail.length - 1].gap });
    await shot('bailout');

    /* --- 5: steal a police car --- */
    const copOk = await seat('cop', 90000);
    st = await page.evaluate(READ);
    out.phases.stealCop = { seated: copOk, mode: st.mode, hero: st.hero, heat: st.heat.level, reasons: st.heat.reasons.slice(-2), fleet: st.police.fleet, units: st.police.units, chasing: st.police.chasing, errors: st.errors };
    rec('steal a police car', out.phases.stealCop);
    await shot('stolen-cruiser');
    if (st.mode === 'car') {
      await drive(async () => null, { hot: true }, 12000);
      st = await page.evaluate(READ);
      out.phases.stealCopAfter = { hero: st.hero, heat: st.heat.level, chasing: st.police.chasing, units: st.police.units, fleet: st.police.fleet, carsTotal: st.carsTotal, errors: st.errors };
      rec('driving the stolen cruiser', out.phases.stealCopAfter);
    }
    const R2 = await dumpRec();
    await finish({ result: 'break-done', frame: R2 ? { frames: R2.frames, wall: R2.wall, clockLost: +(R2.sumDt - R2.clampedDt).toFixed(2) } : null });
    return;
  }

  /* ================================================================= BREAK2
   *
   * Five independent tests, each of which re-establishes its own conditions.
   * The first version chained them and every failure poisoned the next test:
   * two of the five ran with heat 0 and nobody chasing.
   */
  if (SCENARIO === 'break2') {
    /** Boost an occupied car until heat is actually up. Returns true if it is. */
    const wanted = async (tries = 3) => {
      for (let i = 0; i < tries; i++) {
        let s = await page.evaluate(READ);
        if (s.heat.level >= 1) return true;
        if (s.mode === 'car') { await setKeys([]); await tap('KeyE'); await page.waitForTimeout(300); }
        await seat('occupied', 90000);
        s = await page.evaluate(READ);
        if (s.heat.level >= 1) { rec('wanted', { level: s.heat.level, why: s.heat.reasons.slice(-1) }); return true; }
        // Not in a car at all? Take any parked one and try again from there.
        if (s.mode !== 'car') await seat('parked', 60000);
      }
      return false;
    };
    /** Drive hot until `cond(st)` or the budget runs out. */
    const until = (cond, ms, mem = { hot: true }) => drive(async (s) => (cond(s) ? 'hit' : null), mem, ms);

    if (!await startRun()) { await finish({ failed: 'start' }); return; }
    rec('break2: run under way', { carrying: st.mission.carrying, delivered: st.mission.delivered });

    /* --- 1 & 2: busted twice running, while carrying --------------------- */
    for (let i = 0; i < 2; i++) {
      if (st.mode !== 'car') await seat('parked', 60000);
      const got = await wanted();
      const before = await page.evaluate(READ);
      const bust0 = before.police.lastBust ? before.police.lastBust.at : null;
      const t = Date.now();
      // Drive for four seconds so they have to come to us, then stop and take it.
      const res = await drive(async (s, p, m) => {
        if (Date.now() - t > 4000) { m.halt = true; m.hot = false; }
        if (s.police.lastBust && s.police.lastBust.at !== bust0) return 'busted';
        if (s.heat.level === 0 && Date.now() - t > 8000) return 'heat-expired';
        return null;
      }, { hot: true, halt: false }, 90000);
      st = await page.evaluate(READ);
      out.phases[`bust${i}`] = {
        res, boosted: got,
        before: { elapsed: before.mission.elapsed, carrying: before.mission.carrying, delivered: before.mission.delivered, penalty: before.mission.penalty, heat: before.heat.level, gap: before.police.gap },
        after: { elapsed: st.mission.elapsed, carrying: st.mission.carrying, delivered: st.mission.delivered, penalty: st.mission.penalty, heat: st.heat.level, mode: st.mode, state: st.mission.state, gap: st.police.gap },
        lastBust: st.police.lastBust, hud: st.police.hud, errors: st.errors,
        secondsFromWantedToOutcome: +((Date.now() - t) / 1000).toFixed(1),
      };
      rec(`BUST TEST ${i}`, out.phases[`bust${i}`]);
      await shot(`bust${i}`);
    }

    /* --- 3: restart mid-chase, with a unit genuinely on us --------------- */
    if (st.mode !== 'car') await seat('parked', 60000);
    const w3 = await wanted();
    const r3 = await until((s) => s.police.chasing > 0 && s.police.gap != null && s.police.gap < 90, 60000);
    st = await page.evaluate(READ);
    const pre3 = { boosted: w3, waited: r3, heat: st.heat.level, chasing: st.police.chasing, gap: st.police.gap, fleet: st.police.fleet, elapsed: st.mission.elapsed, penalty: st.mission.penalty, delivered: st.mission.delivered };
    await setKeys([]); await tap('KeyR'); await page.waitForTimeout(1600);
    st = await page.evaluate(READ);
    out.phases.restartMidChase = { pre: pre3, post: { heat: st.heat.level, chasing: st.police.chasing, gap: st.police.gap, fleet: st.police.fleet, elapsed: st.mission.elapsed, delivered: st.mission.delivered, penalty: st.mission.penalty, state: st.mission.state, mode: st.mode }, errors: st.errors };
    rec('RESTART MID-CHASE', out.phases.restartMidChase);
    await shot('restart');

    /* --- 4: bail out on foot with a unit on us --------------------------- */
    if (st.mode !== 'car') await seat('parked', 60000);
    const w4 = await wanted();
    const r4 = await until((s) => s.police.chasing > 0 && s.police.gap != null && s.police.gap < 60, 60000);
    st = await page.evaluate(READ);
    const pre4 = { boosted: w4, waited: r4, gap: st.police.gap, chasing: st.police.chasing, heat: st.heat.level, mode: st.mode };
    await setKeys([]);
    if (st.mode === 'car') { await tap('KeyE'); await page.waitForTimeout(400); }
    const bail = [];
    for (let i = 0; i < 50; i++) {
      await page.evaluate(() => {
        const R = window.__MIRAGE.registry; const g = R.get('gameplay'); const p = R.get('player'); const pol = R.get('police');
        let bx = 0, bz = 0, bd = Infinity;
        for (const u of pol.units) { if (!u.pursuing) continue; const d = Math.hypot(u.x - p.position.x, u.z - p.position.z); if (d < bd) { bd = d; bx = u.x; bz = u.z; } }
        const dx = bd === Infinity ? 1 : p.position.x - bx, dz = bd === Infinity ? 0 : p.position.z - bz;
        g.aim(Math.atan2(-dx, -dz));
      });
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(450);
      const s = await page.evaluate(READ);
      bail.push({ t: +(i * 0.45).toFixed(1), mode: s.mode, gap: s.police.gap, heat: s.heat.level, chasing: s.police.chasing, held: s.police.closing.held, bustAt: s.police.lastBust ? s.police.lastBust.at : null });
      if (s.errors.length) break;
    }
    await setKeys([]);
    st = await page.evaluate(READ);
    out.phases.bailOut = { pre: pre4, trace: bail, post: { mode: st.mode, heat: st.heat.level, chasing: st.police.chasing, gap: st.police.gap, lastBust: st.police.lastBust }, errors: st.errors };
    rec('BAIL OUT ON FOOT', { pre: pre4, post: out.phases.bailOut.post, gaps: bail.map((b) => b.gap).filter((g) => g != null).slice(0, 12) });
    await shot('bailout');

    /* --- 5: steal a police car ------------------------------------------ */
    const copSeen = await page.evaluate(() => {
      const R = window.__MIRAGE.registry; const v = R.get('vehicles'); const p = R.get('player');
      const list = v.drivableNear(p.position.x, p.position.z, 1e9);
      return { total: list.length, cops: list.filter((c) => c.v.police).map((c) => ({ d: +c.d.toFixed(1), occupied: !!c.occupied })) };
    });
    const copOk = await seat('cop', 120000);
    st = await page.evaluate(READ);
    out.phases.stealCop = { copSeen, seated: copOk, mode: st.mode, hero: st.hero, heat: st.heat.level, reasons: st.heat.reasons.slice(-2), fleet: st.police.fleet, units: st.police.units, chasing: st.police.chasing, errors: st.errors };
    rec('STEAL A POLICE CAR', { copSeen, seated: copOk, hero: st.hero, heat: st.heat.level, fleet: st.police.fleet });
    await shot('stolen-cruiser');
    if (copOk && st.mode === 'car') {
      await drive(async () => null, { hot: true }, 15000);
      st = await page.evaluate(READ);
      out.phases.stealCopAfter = { hero: st.hero, heat: st.heat.level, chasing: st.police.chasing, units: st.police.units, fleet: st.police.fleet, carsTotal: st.carsTotal, errors: st.errors };
      rec('driving the stolen cruiser', out.phases.stealCopAfter);
      await shot('stolen-cruiser-driving');
    }
    const R2 = await dumpRec();
    out.phases.overall = summarise(R2).head;
    await finish({ result: 'break2-done' });
    return;
  }

  /* ================================================================= BREAK3
   *
   * Bailing out on foot mid-chase, and stealing a cruiser — which are the same
   * setup, because the only cruiser that ever comes within walking distance is
   * one that is chasing you. Standing on a street corner waiting for a patrol
   * car to drive past does not work: the two in the world were 116 m and 137 m
   * away and moving.
   */
  if (SCENARIO === 'break3') {
    const wanted = async (tries = 4) => {
      for (let i = 0; i < tries; i++) {
        let s = await page.evaluate(READ);
        if (s.heat.level >= 1) return true;
        if (s.mode === 'car') { await setKeys([]); await tap('KeyE'); await page.waitForTimeout(300); }
        await seat('occupied', 90000);
        s = await page.evaluate(READ);
        if (s.heat.level >= 1) return true;
        if (s.mode !== 'car') await seat('parked', 60000);
      }
      return false;
    };

    if (!await seat('parked')) { await finish({ failed: 'seat' }); return; }
    await drive(async (s) => (s.mission.carrying ? 'carrying' : null), { cap: 28 }, 120000);
    const w = await wanted();
    rec('wanted up', { got: w });
    /* Let them come, but keep moving so the pursuit is real, then stop and let
       the unit close to standoff range — that is a cruiser parked next to you. */
    const t0w = Date.now();
    await drive(async (s, p, m) => {
      if (Date.now() - t0w > 6000) { m.halt = true; m.hot = false; }
      return (s.police.gap != null && s.police.gap < 22) ? 'close' : null;
    }, { hot: true, halt: false }, 70000);
    st = await page.evaluate(READ);
    const pre = { gap: st.police.gap, chasing: st.police.chasing, heat: st.heat.level, mode: st.mode, closing: st.police.closing };
    rec('unit is on us', pre);
    await shot('unit-on-us');

    /* --- bail out on foot --- */
    if (st.mode === 'car') { await setKeys([]); await tap('KeyE'); await page.waitForTimeout(400); }
    const bail = [];
    for (let i = 0; i < 45; i++) {
      await page.evaluate(() => {
        const R = window.__MIRAGE.registry; const g = R.get('gameplay'); const p = R.get('player'); const pol = R.get('police');
        let bx = 0, bz = 0, bd = Infinity;
        for (const u of pol.units) { if (!u.pursuing) continue; const d = Math.hypot(u.x - p.position.x, u.z - p.position.z); if (d < bd) { bd = d; bx = u.x; bz = u.z; } }
        const dx = bd === Infinity ? 1 : p.position.x - bx, dz = bd === Infinity ? 0 : p.position.z - bz;
        g.aim(Math.atan2(-dx, -dz));
      });
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(450);
      const s = await page.evaluate(READ);
      bail.push({ t: +(i * 0.45).toFixed(1), mode: s.mode, gap: s.police.gap, heat: s.heat.level, chasing: s.police.chasing, held: s.police.closing.held, bustAt: s.police.lastBust ? s.police.lastBust.at : null });
      if (i === 20) await shot('on-foot-chased');
    }
    await setKeys([]);
    st = await page.evaluate(READ);
    out.phases.bailOut = { pre, trace: bail, post: { mode: st.mode, heat: st.heat.level, chasing: st.police.chasing, gap: st.police.gap, lastBust: st.police.lastBust }, errors: st.errors };
    rec('BAIL OUT ON FOOT', { pre, post: out.phases.bailOut.post, gaps: bail.map((b) => b.gap) });

    /* --- steal the cruiser that came for us --- */
    const copSeen = await page.evaluate(() => {
      const R = window.__MIRAGE.registry; const v = R.get('vehicles'); const p = R.get('player');
      return v.drivableNear(p.position.x, p.position.z, 1e9).filter((c) => c.v.police)
        .map((c) => ({ d: +c.d.toFixed(1), occupied: !!c.occupied, x: +c.v.x.toFixed(1), z: +c.v.z.toFixed(1) }));
    });
    const copOk = await seat('cop', 150000);
    st = await page.evaluate(READ);
    out.phases.stealCop = { copSeen, seated: copOk, mode: st.mode, hero: st.hero, heat: st.heat.level, reasons: st.heat.reasons.slice(-2), fleet: st.police.fleet, units: st.police.units, chasing: st.police.chasing, errors: st.errors };
    rec('STEAL A POLICE CAR', { copSeen: copSeen.slice(0, 3), seated: copOk, hero: st.hero, heat: st.heat.level });
    await shot('stolen-cruiser');
    if (copOk && st.mode === 'car') {
      await drive(async () => null, { hot: true }, 15000);
      st = await page.evaluate(READ);
      out.phases.stealCopAfter = { hero: st.hero, heat: st.heat.level, chasing: st.police.chasing, units: st.police.units, fleet: st.police.fleet, carsTotal: st.carsTotal, mission: st.mission.state, errors: st.errors };
      rec('driving the stolen cruiser', out.phases.stealCopAfter);
      await shot('stolen-cruiser-driving');
    }
    const R3 = await dumpRec();
    out.phases.overall = summarise(R3).head;
    await finish({ result: 'break3-done' });
    return;
  }

  /* =================================================================== AUDIT
   * Three runs wedged a car at x ~ -80 against a corner. Is the lane the
   * navgraph hands out actually drivable? Sample every lane and ask the
   * collision world whether a car-sized circle on the lane centre is inside
   * something solid. */
  if (SCENARIO === 'audit') {
    const audit = await page.evaluate(() => {
      const R = window.__MIRAGE.registry;
      const ng = R.get('navgraph'); const col = R.get('collision');
      const bad = []; let pts = 0;
      for (const e of ng.edges) {
        for (let s = 0; s <= e.length; s += 3) {
          const p = ng.pointOn(e, s); pts++;
          // 1.0 m is roughly a car's half width; a hit here is a car's flank
          // inside a wall, a hydrant or a pole while driving its own lane.
          if (col.overlaps(p.x, p.z, 1.0, { dynamic: false })) {
            bad.push({ edge: e.id || e.streetId, s: +s.toFixed(0), x: +p.x.toFixed(1), z: +p.z.toFixed(1) });
          }
        }
      }
      return { pts, bad: bad.slice(0, 400), badCount: bad.length, stats: col.stats };
    });
    out.phases.laneAudit = audit;
    rec('lane audit', { sampled: audit.pts, blocked: audit.badCount, first: audit.bad.slice(0, 8) });
    await finish({ result: 'audit' });
    return;
  }

  rec('unknown scenario', { SCENARIO });
  await finish({ failed: 'unknown-scenario' });
}

/** Reduce a per-frame recording to the numbers the judgement needs. */
function summarise(R) {
  if (!R || !R.rows.length) return { head: null, rows: 0 };
  const rows = R.rows;
  let chFrames = 0, unitFrames = 0, slow = 0, stopped = 0, atRedStopped = 0, atRed = 0;
  let sumSpeed = 0, minGap = Infinity, maxGap = 0, sumGap = 0, gapN = 0;
  const gapSeries = [];
  /* How far away a unit was on the frame it joined the chase. SPAWN_MAX is
     190 m; a recycled unit is chosen for being the FARTHEST one available. */
  const wasPursuing = new Map(); const joinGaps = [];
  for (const r of rows) {
    for (const u of r.units || []) {
      if (u.p && !wasPursuing.get(u.u)) joinGaps.push(u.d);
      wasPursuing.set(u.u, u.p);
    }
  }
  for (const r of rows) {
    if (r.ch > 0) chFrames++;
    if (r.gap != null) { sumGap += r.gap; gapN++; if (r.gap < minGap) minGap = r.gap; if (r.gap > maxGap) maxGap = r.gap; }
    for (const u of r.units || []) {
      if (!u.p) continue;
      unitFrames++; sumSpeed += u.s;
      if (Math.abs(u.s) < 1) slow++;
      if (Math.abs(u.s) < 0.2) stopped++;
      if (u.c === 'red' && u.tn != null && u.tn < 10) { atRed++; if (Math.abs(u.s) < 1) atRedStopped++; }
    }
  }
  for (let i = 0; i < rows.length; i += Math.max(1, Math.floor(rows.length / 60))) gapSeries.push([rows[i].t, rows[i].gap, rows[i].ps, rows[i].ch, rows[i].hl]);
  return {
    head: {
      frames: rows.length, wall: R.wall, chasingFrames: chFrames,
      pursuingUnitFrames: unitFrames,
      meanUnitSpeed: unitFrames ? +(sumSpeed / unitFrames).toFixed(2) : null,
      pctUnder1ms: unitFrames ? +(100 * slow / unitFrames).toFixed(1) : null,
      pctStopped: unitFrames ? +(100 * stopped / unitFrames).toFixed(1) : null,
      framesApproachingRed: atRed, pctOfRedFramesStopped: atRed ? +(100 * atRedStopped / atRed).toFixed(1) : null,
      minGap: minGap === Infinity ? null : minGap, maxGap, meanGap: gapN ? +(sumGap / gapN).toFixed(1) : null,
      joinGaps,
    },
    gapSeries,
  };
}

main().catch((e) => { process.stderr.write(String(e && e.stack || e) + '\n'); process.exit(1); });
