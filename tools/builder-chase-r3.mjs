#!/usr/bin/env node
/**
 * tools/critic-chase-r2.mjs — INDEPENDENT critic, round 2. Drives the chase.
 *
 * Descended from tools/critic-chase-r1.mjs (same driving primitives — those are
 * a keyboard, not a verdict) with the two staging decisions that r1 made as
 * workarounds for the OLD pursuit taken back out, because five police/traffic
 * commits land after r1's traces and those workarounds now understate it:
 *
 *   • FLEE is provoked by BOOSTING AN OCCUPIED CAR, which is the crime the bar
 *     names. heat.raise is only a labelled fallback if a real boost draws
 *     nothing, and that fallback being needed is itself a finding.
 *   • ESCAPE no longer caps the player at 10 m/s to manufacture an acquisition.
 *     It flees flat out until a unit gets inside ACQUIRE_DIST on its own, and
 *     the escape clock starts from that contact, at speed.
 *
 *   node tools/critic-chase-r2.mjs --scenario gate
 *   node tools/critic-chase-r2.mjs --scenario flee   --out shots/r2-flee.json
 *   node tools/critic-chase-r2.mjs --scenario bust   --out shots/r2-bust.json
 *   node tools/critic-chase-r2.mjs --scenario escape --out shots/r2-escape.json
 *   node tools/critic-chase-r2.mjs --scenario traffic --out shots/r2-traffic.json
 *   node tools/critic-chase-r2.mjs --scenario careful --out shots/r2-careful.json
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
const SCENARIO = arg('--scenario', 'gate');
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', `r2-${SCENARIO}.json`));

const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

/* ------------------------------------------------------------- page reads */

const READ = () => {
  const R = window.__MIRAGE.registry;
  const g = R.get('gameplay'); const v = R.get('vehicles'); const m = R.get('mission');
  const heat = R.get('heat'); const pol = R.get('police'); const p = R.get('player');
  const h = v && v.hero;
  const px = h ? h.x : (p ? p.position.x : 0);
  const pz = h ? h.z : (p ? p.position.z : 0);
  let gap = Infinity, near = null;
  if (pol) for (const u of pol.units) {
    if (!u.pursuing) continue;
    const d = Math.hypot(u.x - px, u.z - pz);
    if (d < gap) { gap = d; near = u; }
  }
  return {
    wall: performance.now() / 1000,
    sim: window.__MIRAGE.time.elapsed,
    mode: g ? g.mode : null,
    x: +px.toFixed(2), z: +pz.toFixed(2),
    yaw: h ? h.yaw : null,
    speed: h ? +(h.speed || 0).toFixed(2) : 0,
    heat: heat ? heat.level : null,
    stars: heat ? heat.stars : null,
    chasing: pol ? pol.chasing : null,
    fleet: pol ? pol.fleet : null,
    gap: gap === Infinity ? null : +gap.toFixed(1),
    nearSpeed: near ? near.speed : null,
    nearStandoff: near ? !!near.standoff : null,
    nearRole: near ? near.role : null,
    units: pol ? pol.units.filter((u) => u.pursuing).map((u) => ({
      s: u.speed, d: +Math.hypot(u.x - px, u.z - pz).toFixed(1), so: u.standoff ? 1 : 0, r: u.role,
    })) : null,
    closing: pol ? pol.closing : null,
    escape: pol ? pol.escape : null,
    bust: pol ? pol.lastBust : null,
    mission: m ? { state: m.state, elapsed: +m.elapsed.toFixed(2), carrying: m.carrying, delivered: m.delivered, penalty: m.penalty, current: m.current } : null,
    moving: v ? v.all.filter((c) => Math.abs(c.speed || 0) > 0.5).length : null,
    cars: v ? v.all.length : null,
    errors: (window.__ERRORS || []).map((e) => String((e && e.message) || e)).slice(0, 8),
  };
};

const STATS = () => {
  const R = window.__MIRAGE.registry;
  const p = R.get('police');
  return p ? JSON.parse(JSON.stringify(p.stats)) : null;
};

/* ------------------------------------------------------------------ runner */

async function boot() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({
    headless: !has('--headed'),
    args: ['--use-angle=metal', '--enable-gpu', '--window-size=1280,820'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });
  page.on('pageerror', (e) => process.stdout.write(`  !! pageerror ${e}\n`));
  page.on('console', (m) => { if (/police|mission|Error/i.test(m.text())) process.stdout.write(`  · ${m.text()}\n`); });
  await page.goto(`${server.url}/index.html`, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(600);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (code) => { await page.keyboard.down(KEYMAP[code]); await page.waitForTimeout(50); await page.keyboard.up(KEYMAP[code]); };
  const read = () => page.evaluate(READ);
  // wake the game — police dispatch is gated on gameplay being awake
  await tap('KeyW');
  await page.waitForTimeout(200);
  return { server, browser, page, setKeys, tap, read };
}

const t0 = Date.now();
const el = () => +((Date.now() - t0) / 1000).toFixed(2);
const say = (s) => process.stdout.write(`[${el().toFixed(1)}s] ${s}\n`);

/* ------------------------------------------- get into a car with real keys */

async function walkTo(H, x, z, stopAt = 4.0, budgetMs = 40000) {
  const t = Date.now();
  while (Date.now() - t < budgetMs) {
    const s = await H.page.evaluate(([tx, tz]) => {
      const R = window.__MIRAGE.registry;
      const g = R.get('gameplay'); const p = R.get('player');
      const dx = tx - p.position.x, dz = tz - p.position.z;
      g.aim(Math.atan2(-dx, -dz));
      return { d: Math.hypot(dx, dz), mode: g.mode };
    }, [x, z]);
    if (s.mode !== 'foot') return s;
    if (s.d <= stopAt) { await H.setKeys([]); return s; }
    await H.setKeys(s.d > 12 ? ['KeyW', 'ShiftLeft'] : ['KeyW']);
    await H.page.waitForTimeout(110);
  }
  await H.setKeys([]);
  return null;
}

const carList = (H) => H.page.evaluate(() => {
  const R = window.__MIRAGE.registry;
  const v = R.get('vehicles'); const p = R.get('player');
  return v.drivableNear(p.position.x, p.position.z, 1e9).slice(0, 30).map((c) => ({
    x: +c.v.x.toFixed(2), z: +c.v.z.toFixed(2), d: +c.d.toFixed(2),
    occupied: !!c.occupied, speed: +(c.speed || 0).toFixed(2), cop: !!c.v.police,
  }));
});

async function seat(H, kind, budgetMs = 90000) {
  const t = Date.now();
  let tries = 0;
  while (Date.now() - t < budgetMs && tries < 30) {
    tries++;
    const list = await carList(H);
    let want;
    if (kind === 'parked') want = list.find((c) => !c.occupied && Math.abs(c.speed) < 0.4);
    else want = list.find((c) => c.occupied);
    if (!want) { say(`no ${kind} car available`); return false; }
    await walkTo(H, want.x, want.z, kind === 'parked' ? 3.8 : 4.4, 30000);
    const near = await H.page.evaluate(() => {
      const R = window.__MIRAGE.registry;
      const v = R.get('vehicles'); const p = R.get('player');
      const n = v.drivableNear(p.position.x, p.position.z, 6.0);
      return n.length ? { occupied: !!n[0].occupied, speed: +(n[0].speed || 0).toFixed(2) } : null;
    });
    if (!near) continue;
    const ok = kind === 'parked' ? (!near.occupied && Math.abs(near.speed) < 1.0) : near.occupied;
    if (!ok) continue;
    await H.setKeys([]);
    await H.tap('KeyE');
    await H.page.waitForTimeout(180);
    const s = await H.read();
    if (s.mode === 'car') { say(`SEATED in a ${kind} car — heat ${s.heat}`); return true; }
  }
  return false;
}

/* ------------------------------------------------------- steering helpers */

/**
 * FLOOR IT AND FOLLOW THE ROAD. Always W, never brake, steer the minimum that
 * keeps the nose on the lane, and at a junction take the straightest exit.
 * This is "hold W in a straight line down the street" made survivable: the
 * only reason it ever turns is that the street has physically ended.
 */
const FLEE = () => {
  const R = window.__MIRAGE.registry;
  const ng = R.get('navgraph'); const v = R.get('vehicles');
  const h = v.hero;
  if (!h || !ng) return { keys: [] };
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
  const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
  // The lane going OUR way, not whichever centreline is nearest.
  let ne = ng.nearestEdge(h.x, h.z, (e) => (e.dir.x * fx + e.dir.z * fz) > 0.3);
  if (!ne || !ne.edge) ne = ng.nearestEdge(h.x, h.z);
  if (!ne || !ne.edge) return { keys: ['KeyW'], why: 'no edge' };

  // Walk forward through the straightest exits, collecting points.
  const pts = [];
  let e = ne.edge, s = ne.s;
  for (let hop = 0; hop < 4; hop++) {
    for (let q = s; q < e.length; q += 6) pts.push(ng.pointOn(e, q));
    pts.push(ng.pointOn(e, e.length));
    const exits = e.exits || [];
    let best = null;
    for (const c of exits) {
      const rank = c.kind === 'straight' ? (c.laneChange ? 1 : 0) : c.kind === 'uturn' ? 9 : 3;
      if (!best || rank < best.rank) best = { rank, c };
    }
    if (!best) break;
    e = best.c.to; s = 0;
    if (pts.length > 90) break;
  }
  const sp = Math.abs(h.speed || 0);
  const look = Math.max(9, Math.min(24, 8 + sp * 0.55));
  // nearest point on the chain, then look ahead `look` metres along it
  let bi = 0, bd = Infinity;
  for (let i = 0; i < pts.length; i++) {
    const d = Math.hypot(pts[i].x - h.x, pts[i].z - h.z);
    if (d < bd) { bd = d; bi = i; }
  }
  let acc = 0, li = bi;
  for (let i = bi; i < pts.length - 1; i++) {
    acc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    li = i + 1;
    if (acc >= look) break;
  }
  const aim = pts[li] || pts[pts.length - 1];
  let aimx = aim.x, aimz = aim.z;
  /* FULL THROTTLE, STEER ONLY. The throttle is never released and the brake is
     never touched; the one concession to reality is that a car directly in our
     path gets steered around rather than driven through, which is what a human
     holding W does. Without it the trace measures my crashes, not their chase. */
  let block = null;
  for (const c of v.all) {
    if (c === h) continue;
    const rx = c.x - h.x, rz = c.z - h.z;
    const ahead = rx * fx + rz * fz;
    if (ahead < 1 || ahead > Math.max(14, sp * 1.1)) continue;
    const lat = rx * fz - rz * fx;
    if (Math.abs(lat) > 2.6) continue;
    if (!block || ahead < block.ahead) block = { ahead: +ahead.toFixed(1), lat, speed: +(c.speed || 0).toFixed(1) };
  }
  if (block) {
    const side = block.lat >= 0 ? 1 : -1;
    const push = 4.4 * Math.max(0.4, 1 - block.ahead / 26);
    aimx += -fz * side * push; aimz += fx * side * push;
  }
  const err = wrap(Math.atan2(aimx - h.x, aimz - h.z) - h.yaw);
  const keys = ['KeyW'];
  const dead = 0.03;
  if (err > dead) keys.push('KeyA'); else if (err < -dead) keys.push('KeyD');
  return { keys, err: +err.toFixed(3), lim: ne.edge.speedLimit, toEnd: +(ne.edge.length - ne.s).toFixed(1),
    street: ne.edge.streetId, off: +ne.offset.toFixed(1), block: block ? block.ahead : null };
};

/**
 * DRIVE SOMEWHERE, SANELY. A route follower — used to get to a staging point,
 * to a mission site, and (with mem.hot) to drive WELL under pursuit.
 * Lifted in shape from tools/critic-police.mjs's own controller.
 */
const PLAN = (memIn) => {
  const R = window.__MIRAGE.registry;
  const ng = R.get('navgraph'); const v = R.get('vehicles'); const m = R.get('mission');
  const mem = memIn || {};
  const site = mem.goal || (m && m.current);
  if (!site || !v || !v.hero || !ng) return { keys: [], why: 'no target' };
  const h = v.hero;
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };
  let poly = window.__R1_POLY;
  const tag = `${site.x.toFixed(1)},${site.z.toFixed(1)}`;
  if (!poly || poly.tag !== tag || mem.replan) {
    const edges = ng.route({ x: h.x, z: h.z }, { x: site.x, z: site.z });
    const pts = [];
    if (edges && edges.length) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const near = i === 0 ? ng.nearestEdge(h.x, h.z) : null;
        const s0 = i === 0 && near && near.edge === e ? near.s : 0;
        const last = i === edges.length - 1;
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
    window.__R1_POLY = poly;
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
    if (!block || ahead < block.ahead) block = { ahead: +ahead.toFixed(1), lat: +lat.toFixed(1), speed: +(c.speed || 0).toFixed(1) };
  }
  let ped = null;
  const act = R.get('actors');
  if (act && act.peds) {
    for (const q of act.peds) {
      const rx = q.x - h.x, rz = q.z - h.z;
      const ahead = rx * fx + rz * fz;
      if (ahead < 0.5 || ahead > 14) continue;
      if (Math.abs(rx * fz - rz * fx) > 1.7) continue;
      if (!ped || ahead < ped.ahead) ped = { ahead: +ahead.toFixed(1) };
    }
  }
  let aimx = aim.x, aimz = aim.z;
  if (block && Math.abs(block.speed) < 3 && sp < 12) {
    const side = block.lat >= 0 ? 1 : -1;
    aimx += -fz * side * 4.2; aimz += fx * side * 4.2;
  }
  const err = wrap(Math.atan2(aimx - h.x, aimz - h.z) - h.yaw);
  let target = mem.hot ? 34 : 30;
  if (curve > 0.35) target = mem.hot ? 20 : 15;
  if (curve > 0.9) target = mem.hot ? 14 : 11;
  if (Math.abs(err) > 0.5) target = Math.min(target, mem.hot ? 13 : 10);
  if (!mem.goal && distToGoal < 30) target = Math.min(target, 18);
  if (mem.cap) target = Math.min(target, mem.cap);
  if (!mem.hot && block && block.ahead < 16 && Math.abs(block.speed) > 2) {
    target = Math.min(target, Math.max(3, Math.abs(block.speed) * (block.ahead < 9 ? 0.75 : 1.0)));
  }
  if (!mem.hot && block && block.ahead < 7 && Math.abs(block.speed) <= 2) target = Math.min(target, 4);
  if (!mem.hot && ped && !mem.ignorePed) target = Math.min(target, ped.ahead < 6 ? 0 : 6);
  if (mem.unstick) target = 6;
  const keys = [];
  const dead = 0.035;
  if (mem.halt) keys.push('Space');
  else if (mem.unstick) {
    keys.push('KeyS');
    if (mem.unstickSide ? mem.unstickSide > 0 : err > 0) keys.push('KeyD'); else keys.push('KeyA');
  } else if (target <= 0.5) {
    keys.push('Space');
    if (err > dead) keys.push('KeyA'); else if (err < -dead) keys.push('KeyD');
  } else {
    if (sp < target * 0.98) keys.push('KeyW');
    else if (sp > target * 1.16) keys.push('Space');
    if (err > dead) keys.push('KeyA'); else if (err < -dead) keys.push('KeyD');
    const sprintOk = mem.hot ? (sp > 14 && Math.abs(err) < 0.16 && curve < 0.3)
      : (target >= 28 && sp > 20 && Math.abs(err) < 0.08 && curve < 0.15 && distToGoal > 90);
    if (sprintOk) keys.push('ShiftLeft');
  }
  return { keys, err: +err.toFixed(3), curve: +curve.toFixed(2), sp: +sp.toFixed(1), target, distToGoal: +distToGoal.toFixed(1), block, ped };
};

/* ---------------------------------------------------------- drive helpers */

function diffStats(a, b) {
  if (!a || !b) return null;
  const out = {};
  for (const k of Object.keys(b)) {
    if (typeof b[k] === 'number') { if (b[k] - (a[k] || 0)) out[k] = +(b[k] - (a[k] || 0)).toFixed(2); }
    else if (b[k] && typeof b[k] === 'object') {
      const sub = {};
      for (const j of Object.keys(b[k])) if (b[k][j] - ((a[k] || {})[j] || 0)) sub[j] = b[k][j] - ((a[k] || {})[j] || 0);
      if (Object.keys(sub).length) out[k] = sub;
    }
  }
  return out;
}

/** Drive with the route follower until done(st) or the budget runs out. */
async function drive(H, done, mem, budgetMs) {
  const t = Date.now();
  let stuckAcc = 0, unstickUntil = 0, stuckN = 0;
  while (Date.now() - t < budgetMs) {
    const now = Date.now();
    mem.unstick = now < unstickUntil;
    /* `mem.flee` swaps the route follower for the flat-out one but keeps this
       loop's unstick recovery, which is the only thing that stops a wedged car
       from being reported as a chase result. */
    const plan = (mem.flee && !mem.unstick)
      ? await H.page.evaluate(FLEE, {})
      : await H.page.evaluate(PLAN, mem);
    mem.replan = false;
    await H.setKeys(plan.keys || []);
    await H.page.waitForTimeout(60);
    const st = await H.read();
    const r = await done(st, plan, mem);
    if (r) { await H.setKeys([]); return r; }
    if (st.mode !== 'car') { await H.setKeys([]); return 'onfoot'; }
    if (Math.abs(st.speed) < 1.2 && !mem.unstick && !mem.halt && !(plan.ped) && !(plan.block && Math.abs(plan.block.speed) > 2)) {
      stuckAcc += 60;
      if (stuckAcc > 1600) {
        stuckAcc = 0; stuckN++; mem.replan = true;
        mem.unstickSide = stuckN % 2 ? 1 : -1;
        unstickUntil = now + (stuckN < 3 ? 1400 : 2600);
      }
    } else if (!mem.unstick) stuckAcc = 0;
  }
  await H.setKeys([]);
  return 'timeout';
}

/** Drive to a point and stop there. */
async function driveTo(H, x, z, within = 12, budgetMs = 120000, cap = null) {
  const mem = { goal: { x, z }, replan: true, cap };
  return drive(H, (st) => (Math.hypot(st.x - x, st.z - z) < within ? 'arrived' : null), mem, budgetMs);
}

/* --------------------------------------------------------------- scenarios */

async function scGate(H) {
  const ok = await seat(H, 'parked');
  if (!ok) return { pass: false, why: 'could not seat' };
  const a = await H.read();
  const trace = [];
  let peak = 0;
  for (let i = 0; i < 80; i++) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    const s = await H.read();
    if (s.speed > peak) peak = s.speed;
    if (i % 5 === 4) trace.push({ t: +(s.wall - a.wall).toFixed(2), sim: +(s.sim - a.sim).toFixed(2), speed: s.speed });
  }
  const b = await H.read();
  await H.setKeys([]);
  const wallS = b.wall - a.wall, simS = b.sim - a.sim;
  say(`GATE: over ${wallS.toFixed(2)}s wall / ${simS.toFixed(2)}s sim, peak heroSpeed = ${peak} m/s`);
  return { pass: peak > 20 && simS > wallS * 0.9, peak, wallS: +wallS.toFixed(2), simS: +simS.toFixed(2), trace };
}

/** Raise the wanted level and wait for units to be on us. Returns what it did. */
async function stageChase(H, stars) {
  const before = await H.read();
  await H.page.evaluate((n) => window.__MIRAGE.registry.get('heat').raise('critic-r1', n, 'staging the chase'),
    Math.max(0.2, stars - (before.heat || 0)));
  const after = await H.read();
  say(`staged: heat ${before.heat} -> ${after.heat} (${after.stars} stars) via heat.raise`);
  return { method: 'heat.raise', from: before.heat, to: after.heat };
}

/**
 * PROVOKE THE CHASE THE WAY THE BAR SAYS TO: BOOST AN OCCUPIED CAR.
 *
 * r1 raised heat through the registry. That is a legitimate shortcut for the
 * items that are not ABOUT heat, but item 1 literally reads "boost a car, then
 * hold W", and a boost that draws no dispatch is the exact failure item 5 is
 * the mirror of. So: take an occupied car with the E key, assert heat went up
 * on its own, and only top up through the registry if a higher star count is
 * asked for — labelled, in the trace, as topped up.
 */
async function provokeByBoost(H, stars) {
  const note = [];
  const before = await H.read();
  if (!(await seat(H, 'moving'))) return { ok: false, why: 'no occupied car to boost' };
  const after = await H.read();
  const rose = (after.heat || 0) > (before.heat || 0);
  note.push(`boosted an occupied car with E: heat ${before.heat} -> ${after.heat}${rose ? '' : ' (NO RISE — reportable)'}`);
  say(note[note.length - 1]);
  let topped = null;
  if (stars > 1 && (after.heat || 0) < stars) {
    const add = stars - (after.heat || 0);
    await H.page.evaluate((n) => window.__MIRAGE.registry.get('heat').raise('critic-r2', n, 'topping the boost up to N stars'), add);
    const t = await H.read();
    topped = { add: +add.toFixed(2), to: t.heat };
    note.push(`TOPPED UP through heat.raise(+${add.toFixed(2)}) to heat ${t.heat} / ${t.stars} stars — disclosed`);
    say(note[note.length - 1]);
  }
  return { ok: true, rose, note, topped, heat0: before.heat, heatAfterBoost: after.heat };
}

/**
 * ITEM 1 — BOOST A CAR AND HOLD W. Never lift, never brake.
 *
 * The trace starts at the frame `chasing` first goes >= 1, so `gap0` is the
 * distance the pursuit actually STARTS from, and the closing rate is measured
 * against that rather than against wherever the player happened to be.
 *
 * "Hold W in a straight line" is not literally available: the hero street is
 * ~390 m, i.e. 16 s at the car's 24.4 m/s terminal speed, so a 30 s straight
 * line does not exist in this district. FLEE holds full throttle and steers the
 * minimum that keeps the car on the road, taking the straightest exit at every
 * junction. It also steers around a car standing directly in its path, which is
 * what a human holding W does — otherwise the trace measures my crashes.
 */
async function scFleeBoost(H) {
  const note = ['staged by BOOSTING AN OCCUPIED CAR (E key) — no registry poke unless labelled'];
  const stars = +arg('--stars', '1');
  const prov = await provokeByBoost(H, stars);
  if (!prov.ok) return { error: prov.why };
  note.push(...prov.note);

  const stats0 = await H.page.evaluate(STATS);
  // Floor it from the instant the car is ours. Wait (at full throttle) for a
  // unit to actually be pursuing, then start the clock.
  let s = null, waited = 0;
  while (waited < 400) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    s = await H.read();
    waited++;
    if (s.chasing >= 1 && s.gap != null) break;
    if (s.mode !== 'car') break;
  }
  const start = await H.read();
  say(`chase up after ${(waited / 10).toFixed(1)}s of flooring it: chasing=${start.chasing} fleet=${start.fleet} GAP0=${start.gap} me=${start.speed}`);

  const trace = [];
  let contactAt = null, mode = 'car';
  const T = 30;
  for (let i = 0; i < T * 10 + 20; i++) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    if (i % 10 === 9) {
      const q = await H.read();
      const row = {
        t: +(q.wall - start.wall).toFixed(1), gap: q.gap, me: q.speed, cop: q.nearSpeed,
        chasing: q.chasing, so: q.nearStandoff ? 1 : 0, held: q.closing && q.closing.held,
        x: q.x, z: q.z, street: k.street, lim: k.lim, units: q.units, stars: q.stars,
      };
      trace.push(row);
      say(`  t=${row.t}s gap=${row.gap} me=${row.me} cop=${row.cop} n=${row.chasing} st=${row.street} all=${JSON.stringify((q.units || []).map((u) => `${u.d}@${u.s}`))}`);
      if (q.gap != null && q.gap < 8 && contactAt == null) contactAt = row.t;
      mode = q.mode;
      if (q.mode !== 'car') { say('  no longer in the car — BUSTED while flooring it'); break; }
      if (row.t > T) break;
    }
  }
  await H.setKeys([]);
  const stats1 = await H.page.evaluate(STATS);
  const end = await H.read();
  const gaps = trace.filter((r) => r.gap != null).map((r) => r.gap);
  const cops = trace.filter((r) => r.cop != null).map((r) => r.cop);
  const lastT = trace.length ? trace[trace.length - 1].t : 0;
  const minGap = gaps.length ? Math.min(...gaps) : null;
  return {
    note, stars, gap0: start.gap, secsToChase: +(waited / 10).toFixed(1), trace, contactAt, mode,
    minGap,
    closingRate: (start.gap != null && minGap != null && lastT > 0)
      ? +((start.gap - minGap) / lastT).toFixed(2) : null,
    meanMe: +(trace.reduce((a, r) => a + r.me, 0) / Math.max(1, trace.length)).toFixed(2),
    meanCop: cops.length ? +(cops.reduce((a, b) => a + b, 0) / cops.length).toFixed(2) : null,
    maxCop: cops.length ? Math.max(...cops) : null,
    bust: end.bust, statsDelta: diffStats(stats0, stats1),
    pass: contactAt != null && contactAt <= 30,
  };
}

/** r1's flee, kept for comparison: heat.raise staging on the hero street. */
async function scFlee(H) {
  const note = [];
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  // Stage at the NORTH end of the hero street (z0, limit 9.0, x ~ 0) so the run
  // south has the longest straight the district offers — 456 m, which is all
  // there is. Then get pointed SOUTH and up to speed before the chase starts,
  // so the trace is a flee and not an acceleration curve.
  // The player spawns on the hero street (z0, x ~ 0, limit 9.0) near z = -4,
  // and it runs south to z = -394. That 390 m is the longest straight in the
  // district: at 24.4 m/s it is 16 s, so a literal 30 s straight line does not
  // exist here and the run has to carry on round the end.
  const mem = { goal: { x: 1.7, z: -380 }, replan: true, hot: true };
  let s = null;
  for (let i = 0; i < 170; i++) {
    const p = await H.page.evaluate(PLAN, mem); mem.replan = false;
    await H.setKeys(p.keys || []);
    await H.page.waitForTimeout(80);
    s = await H.read();
    if (s.z < -60 && s.speed > 19 && Math.abs(s.x) < 6) break;
  }
  say(`running south on the hero street at ${s.x.toFixed(1)},${s.z.toFixed(1)} doing ${s.speed} m/s`);
  const how = await stageChase(H, 3.0);
  note.push('heat raised via registry heat.raise (disclosed) — item 5 tests heat honestly');

  const stats0 = await H.page.evaluate(STATS);
  // wait (flooring it already) until a unit is actually pursuing
  let waited = 0;
  while (waited < 200) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    s = await H.read();
    waited++;
    if (s.chasing >= 1) break;
  }
  const start = await H.read();
  say(`chase up: chasing=${s.chasing} fleet=${s.fleet} gap0=${s.gap} after ${(waited / 10).toFixed(1)}s`);

  const trace = [];
  let contactAt = null, mode = 'car';
  for (let i = 0; i < 400; i++) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    if (i % 10 === 9) {
      const q = await H.read();
      const row = {
        t: +(q.wall - start.wall).toFixed(1), gap: q.gap, me: q.speed, cop: q.nearSpeed,
        chasing: q.chasing, so: q.nearStandoff ? 1 : 0, held: q.closing && q.closing.held,
        x: q.x, z: q.z, street: k.street, lim: k.lim, units: q.units,
      };
      trace.push(row);
      say(`  t=${row.t}s gap=${row.gap} me=${row.me} cop=${row.cop} n=${row.chasing} st=${row.street} all=${JSON.stringify((q.units || []).map((u) => `${u.d}@${u.s}`))}`);
      if (q.gap != null && q.gap < 8 && contactAt == null) contactAt = row.t;
      mode = q.mode;
      if (q.mode !== 'car') { say('  no longer in the car — busted'); break; }
      if (row.t > 40) break;
    }
  }
  await H.setKeys([]);
  const stats1 = await H.page.evaluate(STATS);
  const end = await H.read();
  const gaps = trace.filter((r) => r.gap != null).map((r) => r.gap);
  const cops = trace.filter((r) => r.cop != null).map((r) => r.cop);
  return {
    note, how, gap0: start.gap, trace, contactAt, mode,
    minGap: gaps.length ? Math.min(...gaps) : null,
    meanMe: +(trace.reduce((a, r) => a + r.me, 0) / Math.max(1, trace.length)).toFixed(2),
    meanCop: cops.length ? +(cops.reduce((a, b) => a + b, 0) / cops.length).toFixed(2) : null,
    maxCop: cops.length ? Math.max(...cops) : null,
    bust: end.bust, statsDelta: diffStats(stats0, stats1),
  };
}

/**
 * WHY IS A PURSUER NOT DOING 30? Same straight-line flee as scFlee, but every
 * sample also cracks open the traffic.js driver behind each cruiser: what it
 * was entitled to (cruise), what it was doing (speed), and what was holding it.
 */
const DIAG = () => {
  const R = window.__MIRAGE.registry;
  const v = R.get('vehicles'); const pol = R.get('police');
  const act = R.get('actors');
  const peds = (act && act.peds) || [];
  const h = v.hero;
  const out = [];
  for (const c of v.all) {
    if (!c.police) continue;
    const a = v.driverOf(c);
    if (!a) continue;
    const d = Math.hypot(c.x - h.x, c.z - h.z);
    out.push({
      d: +d.toFixed(1), sp: +(a.speed || 0).toFixed(1),
      role: (pol.units.find((z) => Math.abs(z.x - c.x) < 0.01 && Math.abs(z.z - c.z) < 0.01) || {}).role || null,
      cruise: +(a.cruise || 0).toFixed(1), ls: +(a.limitScale || 0).toFixed(2),
      lim: a.edge ? a.edge.speedLimit : null, st: a.edge ? a.edge.streetId : null,
      ph: a.phase, hold: a.holdWhy || null, holding: !!a.holding,
      blocked: a.blockedBy ? +(Math.hypot(a.blockedBy.x - c.x, a.blockedBy.z - c.z)).toFixed(1) : null,
      blkSp: a.blockedBy ? +Math.abs(a.blockedBy.speed || 0).toFixed(1) : null,
      blkCop: a.blockedBy ? !!a.blockedBy.police : null,
      blkHero: a.blockedBy ? a.blockedBy === h : null,
      lat: +(a.passLat || 0).toFixed(2),
      toEnd: a.edge && a.s != null ? +(a.edge.length - a.s).toFixed(1) : null,
      rt: a.route ? a.route.length : null,
      nk: a.next ? (a.next.laneChange ? 'lc' : a.next.kind) : null,
      toStop: a.stopS != null && a.s != null ? +(a.stopS - a.s).toFixed(1) : null,
      acc: +(a.accelScale || 1).toFixed(1),
      ped: (() => {
        const p2 = a.pos || a.pose(); const sy = Math.sin(p2.yaw), cy = Math.cos(p2.yaw);
        let best = null;
        for (const q of peds) {
          const qx = q.x != null ? q.x : (q.position ? q.position.x : null);
          const qz = q.z != null ? q.z : (q.position ? q.position.z : null);
          if (qx == null) continue;
          const dx = qx - p2.x, dz = qz - p2.z;
          const f = dx * sy + dz * cy; if (f < 0 || f > 16) continue;
          if (Math.abs(dx * cy - dz * sy) > 1.6) continue;
          if (best == null || f < best) best = +f.toFixed(1);
        }
        return best;
      })(),
    });
  }
  out.sort((p, q) => p.d - q.d);
  return { units: out, chasing: pol.chasing, gap: pol.gap === Infinity ? null : +pol.gap.toFixed(1) };
};

async function scDiag(H) {
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  const mem = { goal: { x: 1.7, z: -380 }, replan: true, hot: true };
  let s = null;
  for (let i = 0; i < 170; i++) {
    const p = await H.page.evaluate(PLAN, mem); mem.replan = false;
    await H.setKeys(p.keys || []);
    await H.page.waitForTimeout(80);
    s = await H.read();
    if (s.z < -60 && s.speed > 19 && Math.abs(s.x) < 6) break;
  }
  await stageChase(H, +arg('--stars', '3'));
  const stats0 = await H.page.evaluate(STATS);
  const rows = [];
  for (let i = 0; i < 300; i++) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
    if (i % 5 === 4) {
      const d = await H.page.evaluate(DIAG);
      const q = await H.read();
      rows.push({ t: +(i / 10).toFixed(1), me: q.speed, street: k.street, ...d });
      if (i % 20 === 19) say(`  t=${(i / 10).toFixed(1)}s me=${q.speed} gap=${d.gap} :: ${d.units.slice(0, 3).map((u) => `${u.d}m sp${u.sp}/cr${u.cruise} ${u.ph}${u.hold ? '/' + u.hold : ''}${u.blocked ? '/blk' + u.blocked : ''}`).join(' | ')}`);
    }
  }
  await H.setKeys([]);
  // Roll it up: for the pursuing units only, how much of the time was each
  // limiter the reason they were not at cruise?
  const all = [];
  for (const r of rows) for (const u of r.units) if (u.cruise > 20) all.push(u);
  const n = all.length || 1;
  const roll = {
    samples: all.length,
    meanSpeed: +(all.reduce((a, u) => a + u.sp, 0) / n).toFixed(2),
    meanCruise: +(all.reduce((a, u) => a + u.cruise, 0) / n).toFixed(2),
    fracAtCruise: +(all.filter((u) => u.sp > u.cruise * 0.85).length / n).toFixed(3),
    fracCorner: +(all.filter((u) => u.ph === 'corner').length / n).toFixed(3),
    fracHolding: +(all.filter((u) => u.holding).length / n).toFixed(3),
    fracBlocked: +(all.filter((u) => u.blocked != null && u.blocked < 25).length / n).toFixed(3),
    fracUnder1: +(all.filter((u) => u.sp < 1).length / n).toFixed(3),
    fracNearEnd: +(all.filter((u) => u.toEnd != null && u.toEnd < 60).length / n).toFixed(3),
    holdWhy: all.reduce((acc, u) => { if (u.hold) acc[u.hold] = (acc[u.hold] || 0) + 1; return acc; }, {}),
    maxSpeed: Math.max(...all.map((u) => u.sp)),
  };
  const stats1 = await H.page.evaluate(STATS);
  const bl = all.filter((u) => u.blocked != null && u.blocked < 25);
  roll.blockedByStopped = +(bl.filter((u) => u.blkSp < 1).length / n).toFixed(3);
  roll.blockedByHero = +(bl.filter((u) => u.blkHero).length / n).toFixed(3);
  roll.blockedByCop = +(bl.filter((u) => u.blkCop).length / n).toFixed(3);
  roll.stalledAndBlocked = +(all.filter((u) => u.sp < 1 && u.blocked != null && u.blocked < 25).length / n).toFixed(3);
  // ...and the same question asked of the NEAREST unit only, which is the one
  // whose speed decides whether a gap closes. A mean over four units is mostly
  // a statement about the two that are 200 m away.
  const near = rows.map((r) => r.units.filter((u) => u.cruise > 20)[0]).filter(Boolean);
  const m = near.length || 1;
  const why = (u) => (u.ph === 'corner' ? 'corner'
    : u.hold ? 'hold:' + u.hold
    : (u.blocked != null && u.blocked < 25) ? 'cone'
    : (u.nk && u.nk !== 'straight' && u.nk !== 'lc' && u.toStop != null && u.toStop < 60) ? 'cornerApproach'
    : u.sp > u.cruise * 0.85 ? 'atCruise' : 'accel');
  roll.near = {
    samples: near.length,
    meanSpeed: +(near.reduce((a, u) => a + u.sp, 0) / m).toFixed(2),
    meanDist: +(near.reduce((a, u) => a + u.d, 0) / m).toFixed(1),
    fracAtCruise: +(near.filter((u) => u.sp > u.cruise * 0.85).length / m).toFixed(3),
    why: near.reduce((acc, u) => { const k = why(u); acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
    slowWhy: near.filter((u) => u.sp < 15).reduce((acc, u) => { const k = why(u); acc[k] = (acc[k] || 0) + 1; return acc; }, {}),
  };
  say(`DIAG roll-up: ${JSON.stringify(roll)}`);
  say(`STATS delta: ${JSON.stringify(diffStats(stats0, stats1))}`);
  return { roll, rows, statsDelta: diffStats(stats0, stats1) };
}


/* ------------------------------------------------------------------- snap
 * A 60 Hz in-page sampler. The 0.5 s DIAG grid cannot see a car go from 29 m/s
 * to 0.3 m/s, which is not a deceleration any rate in traffic.js allows — it is
 * an assignment. This records every frame of every pursuing driver.
 */
const SNAP_INSTALL = () => {
  const R = window.__MIRAGE.registry;
  const v = R.get('vehicles');
  window.__SNAP = [];
  const prev = new Map();
  const tick = () => {
    const h = v.hero;
    for (const c of v.all) {
      if (!c.police) continue;
      const a = v.driverOf(c);
      if (!a || !a.pursuit) { prev.delete(c); continue; }
      const p = prev.get(c);
      const sp = a.speed || 0;
      if (p != null && p - sp > 5) {
        window.__SNAP.push({
          from: +p.toFixed(1), to: +sp.toFixed(1), ph: a.phase,
          hold: a.holdWhy || null, holding: !!a.holding,
          blk: a.blockedBy ? +Math.hypot(a.blockedBy.x - c.x, a.blockedBy.z - c.z).toFixed(1) : null,
          blkSp: a.blockedBy ? +Math.abs(a.blockedBy.speed || 0).toFixed(1) : null,
          nk: a.next ? (a.next.laneChange ? 'lc' : a.next.kind) : null,
          toStop: a.stopS != null ? +(a.stopS - a.s).toFixed(1) : null,
          d: h ? +Math.hypot(c.x - h.x, c.z - h.z).toFixed(1) : null,
          rt: a.route ? a.route.length : null,
        });
      }
      prev.set(c, sp);
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return true;
};

async function scSnap(H) {
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  const mem = { goal: { x: 1.7, z: -380 }, replan: true, hot: true };
  for (let i = 0; i < 170; i++) {
    const p = await H.page.evaluate(PLAN, mem); mem.replan = false;
    await H.setKeys(p.keys || []);
    await H.page.waitForTimeout(80);
    const s = await H.read();
    if (s.z < -60 && s.speed > 19 && Math.abs(s.x) < 6) break;
  }
  await stageChase(H, +arg('--stars', '3'));
  await H.page.evaluate(SNAP_INSTALL);
  for (let i = 0; i < 300; i++) {
    const k = await H.page.evaluate(FLEE, {});
    await H.setKeys(k.keys);
    await H.page.waitForTimeout(100);
  }
  await H.setKeys([]);
  const snaps = await H.page.evaluate(() => window.__SNAP);
  const by = {};
  for (const s of snaps) {
    const k = s.ph === 'corner' ? 'corner' : s.hold ? 'hold:' + s.hold
      : (s.blk != null && s.blk < 14) ? 'cone' : 'unexplained';
    by[k] = by[k] || { n: 0, lost: 0 };
    by[k].n++; by[k].lost += s.from - s.to;
  }
  say(`SNAP: ${snaps.length} drops >5 m/s in one frame :: ${JSON.stringify(by)}`);
  say(`worst: ${JSON.stringify(snaps.slice().sort((a, b) => (b.from - b.to) - (a.from - a.to)).slice(0, 10))}`);
  return { n: snaps.length, by, snaps };
}

/** Item 2 — carry a package, get cornered, confirm the bust. */
async function scBust(H) {
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  // Pick the package up first — "package kept" is untestable without one.
  let s = await H.read();
  const site = s.mission && s.mission.current;
  say(`driving to objective 0 at ${site && site.x.toFixed(1)},${site && site.z.toFixed(1)}`);
  await drive(H, (st) => (st.mission && st.mission.carrying ? 'got it' : null), { replan: true }, 180000);
  s = await H.read();
  say(`carrying=${s.mission.carrying} elapsed=${s.mission.elapsed} penalty=${s.mission.penalty}`);
  if (!s.mission.carrying) return { error: 'never picked the package up', mission: s.mission };

  const before = { penalty: s.mission.penalty, elapsed: s.mission.elapsed, delivered: s.mission.delivered, state: s.mission.state };
  await stageChase(H, 3.0);
  // Stop dead and wait to be taken.
  const trace = [];
  let bust = null;
  for (let i = 0; i < 900; i++) {
    await H.setKeys(['Space']);
    await H.page.waitForTimeout(100);
    if (i % 10 === 9) {
      const q = await H.read();
      trace.push({ t: +(i / 10).toFixed(1), gap: q.gap, me: q.speed, cop: q.nearSpeed, held: q.closing && q.closing.held, chasing: q.chasing });
      say(`  t=${(i / 10).toFixed(0)}s gap=${q.gap} me=${q.me || q.speed} held=${q.closing && q.closing.held} chasing=${q.chasing}`);
      if (q.bust) { bust = q.bust; break; }
    }
  }
  await H.setKeys([]);
  await H.page.waitForTimeout(500);
  const after = await H.read();
  return {
    before, bust, trace,
    after: after.mission, mode: after.mode,
    penaltyDelta: after.mission ? +(after.mission.penalty - before.penalty).toFixed(2) : null,
    carryingKept: after.mission ? after.mission.carrying : null,
    stillRunning: after.mission ? after.mission.state : null,
    heatAfter: after.heat, chasingAfter: after.chasing,
  };
}

/** Item 3 — can good driving still lose them? */
async function scEscape(H) {
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  await driveTo(H, 1.7, 20, 16, 90000);
  await stageChase(H, 3.0);
  let s = await H.read();
  /* R2: NO SPEED CAP. r1 held the player to 10 m/s here because flooring it
     never let a unit inside ACQUIRE_DIST at all (its measurement: 40 s flat
     out, closest 174 m) — a workaround for the pursuit as it was five commits
     ago, and one that turns item 3 into "escape from a crawl". This flees FLAT
     OUT until a unit gets on us on its own; the escape clock then starts from
     a real contact at speed, which is what the bar asks. drive() is used rather
     than a raw key loop so its unstick recovery is in play — a wedged car
     measures nothing. */
  const acq = { replan: true, flee: true, hot: true, goal: { x: 1.7, z: -200 } };
  const seenAcq = await drive(H, (st) => {
    if (st.escape && st.escape.acquired) return 'acquired';
    if (st.mode !== 'car') return 'lost the car';
    return null;
  }, acq, 120000);
  s = await H.read();
  say(`${seenAcq}: gap=${s.gap} chasing=${s.chasing} acquired=${s.escape && s.escape.acquired} — timing the escape from here`);
  if (!s.escape || !s.escape.acquired) return { error: 'never acquired', s, seenAcq };

  const t0e = await H.read();
  const trace = [];
  let escapedAt = null, busted = null, i = 0, lastPick = 0;
  /* Drive WELL: a fresh target every few seconds, chosen to be away from the
     pack, which on a grid means corner after corner. mem.hot lets the follower
     carry speed through them. */
  const pickCorner = () => H.page.evaluate(() => {
    const R = window.__MIRAGE.registry; const ng = R.get('navgraph'); const v = R.get('vehicles');
    const pol = R.get('police'); const h = v.hero;
    let bx = 0, bz = 0, n = 0;
    for (const u of pol.units) if (u.pursuing) { bx += u.x; bz += u.z; n++; }
    if (n) { bx /= n; bz /= n; }
    let best = null;
    for (const q of ng.nodes) {
      const d = Math.hypot(q.x - h.x, q.z - h.z);
      if (d < 60 || d > 230) continue;
      const away = n ? Math.hypot(q.x - bx, q.z - bz) : d;
      const score = away - d * 0.2;
      if (!best || score > best.score) best = { score, x: q.x, z: q.z };
    }
    return best;
  });
  const mem = { hot: true, replan: true, goal: await pickCorner(), flee: has('--floor') };
  const res = await drive(H, async (st) => {
    i++;
    if (i - lastPick > 55) { const g = await pickCorner(); if (g) { mem.goal = g; mem.replan = true; lastPick = i; } }
    if (i % 14 === 0) {
      const row = { t: +(st.wall - t0e.wall).toFixed(1), gap: st.gap, me: st.speed, cop: st.nearSpeed,
        chasing: st.chasing, losing: st.escape.losing ? 1 : 0, held: st.escape.held, stars: st.stars, x: st.x, z: st.z };
      trace.push(row);
      say(`  t=${row.t}s gap=${row.gap} me=${row.me} cop=${row.cop} losing=${row.losing} held=${row.held} stars=${row.stars} chasing=${row.chasing}`);
    }
    if (st.escape.escapes > 0) { escapedAt = +(st.wall - t0e.wall).toFixed(1); return 'escaped'; }
    if (st.mode !== 'car') { busted = st.bust; return 'busted'; }
    return null;
  }, mem, 100000);
  await H.setKeys([]);
  const end = await H.read();
  const gaps = trace.filter((r) => r.gap != null).map((r) => r.gap);
  return { res, escapedAt, busted, trace,
    maxGap: gaps.length ? Math.max(...gaps) : null,
    meanMe: +(trace.reduce((a, r) => a + r.me, 0) / Math.max(1, trace.length)).toFixed(2),
    end: { chasing: end.chasing, stars: end.stars, escape: end.escape, bust: end.bust } };
}

/** Item 4 — does the city seize with police out? */
async function scTraffic(H) {
  const sample = async (secs, label) => {
    const rows = [];
    for (let i = 0; i < secs * 4; i++) {
      await H.page.waitForTimeout(250);
      const q = await H.read();
      rows.push({ moving: q.moving, cars: q.cars, chasing: q.chasing });
    }
    const mean = +(rows.reduce((a, r) => a + r.moving, 0) / rows.length).toFixed(1);
    const min = Math.min(...rows.map((r) => r.moving));
    say(`${label}: moving mean=${mean} min=${min} of ${rows[0].cars} cars, chasing=${rows[rows.length - 1].chasing}`);
    return { label, mean, min, cars: rows[0].cars, rows: rows.length };
  };
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  const before = await sample(10, 'before');
  await stageChase(H, 3.0);
  // drive around normally while the pursuit is on, so the city is exercised
  const mem = { hot: true, replan: true, goal: { x: -86, z: -160 } };
  const t = Date.now();
  const during = [];
  while (Date.now() - t < 45000) {
    const plan = await H.page.evaluate(PLAN, mem);
    await H.setKeys(plan.keys || []);
    await H.page.waitForTimeout(250);
    const q = await H.read();
    during.push({ moving: q.moving, chasing: q.chasing });
    if (q.mode !== 'car') break;
  }
  await H.setKeys([]);
  const dMean = +(during.reduce((a, r) => a + r.moving, 0) / during.length).toFixed(1);
  const dMin = Math.min(...during.map((r) => r.moving));
  const maxChase = Math.max(...during.map((r) => r.chasing));
  say(`during: moving mean=${dMean} min=${dMin}, peak chasing=${maxChase}`);
  /* DISCLOSED: the recovery phase is ended with police.standDown() and
     heat.clear() rather than by waiting out the decay. Nothing about the
     "during" measurement is touched by it — it only defines when "after"
     starts, and "after" is the only claim it could bias. */
  await H.page.evaluate(() => { window.__MIRAGE.registry.get('police').standDown(); window.__MIRAGE.registry.get('heat').clear('critic'); });
  await H.page.waitForTimeout(3000);
  const after = await sample(10, 'after');
  return { note: ['during: heat staged with heat.raise(3); after: police.standDown() + heat.clear()'],
    before, during: { mean: dMean, min: dMin, peakChasing: maxChase, rows: during.length }, after };
}

/** Item 5 — a careful run draws nothing. */
async function scCareful(H) {
  const s0 = await H.read();
  const fleet0 = s0.fleet;
  if (!(await seat(H, 'parked'))) return { error: 'no car' };
  const worst = { heat: 0, chasing: 0, fleet: fleet0, speed: 0 };
  const seen = [];
  /* Sane driving: well under SPEED_OVER (23.2), and the cap is low enough that
     the route follower is not the thing that generates the offences. The bar
     asks for parked cars + sane driving + zero heat; it does not ask for the
     run to be finished, so this is timed rather than scored. */
  const mem = { replan: true, cap: 13 };
  const t = Date.now();
  let legs = 0;
  const res = await drive(H, (st) => {
    if (st.heat > worst.heat) worst.heat = st.heat;
    if (st.chasing > worst.chasing) worst.chasing = st.chasing;
    if (st.fleet > worst.fleet) worst.fleet = st.fleet;
    if (st.speed > worst.speed) worst.speed = st.speed;
    if (st.mission && st.mission.delivered !== legs) { legs = st.mission.delivered; say(`  delivered ${legs}, heat ${st.heat}`); }
    if (Date.now() - t > 130000) return 'time';
    return null;
  }, mem, 140000);
  const end = await H.read();
  say(`careful: ${res} — worst heat ${worst.heat}, chasing ${worst.chasing}, fleet ${fleet0}->${worst.fleet}, peak speed ${worst.speed}`);
  return { res, fleet0, worst, end: { heat: end.heat, chasing: end.chasing, fleet: end.fleet, mission: end.mission },
    reasons: await H.page.evaluate(() => window.__MIRAGE.registry.get('heat').reasons) };
}

async function main() {
  const H = await boot();
  let result;
  try {
    if (SCENARIO === 'probe') result = await H.page.evaluate(() => {
      const R = window.__MIRAGE.registry; const ng = R.get('navgraph');
      const byStreet = {};
      for (const e of ng.edges) {
        const k = e.streetId || e.id || '?';
        (byStreet[k] = byStreet[k] || []).push({ len: +e.length.toFixed(1), lim: e.speedLimit });
      }
      const out = {};
      for (const k of Object.keys(byStreet)) out[k] = { n: byStreet[k].length, total: +byStreet[k].reduce((s, e) => s + e.len, 0).toFixed(0), lim: byStreet[k][0].lim };
      return { edges: ng.edges.length, streets: out };
    });
    else if (SCENARIO === 'gate') result = await scGate(H);
    else if (SCENARIO === 'flee') result = await scFleeBoost(H);
    else if (SCENARIO === 'flee-r1') result = await scFlee(H);
    else if (SCENARIO === 'diag') result = await scDiag(H);
    else if (SCENARIO === 'snap') result = await scSnap(H);
    else if (SCENARIO === 'bust') result = await scBust(H);
    else if (SCENARIO === 'escape') result = await scEscape(H);
    else if (SCENARIO === 'traffic') result = await scTraffic(H);
    else if (SCENARIO === 'careful') result = await scCareful(H);
    else result = { error: `unknown scenario ${SCENARIO}` };
  } catch (e) {
    result = { error: String((e && e.stack) || e) };
  }
  const final = await H.read().catch(() => null);
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify({ scenario: SCENARIO, result, final }, null, 2));
  say(`wrote ${OUT}`);
  await H.browser.close();
  await H.server.close();
}

main().catch((e) => { console.error(e); process.exit(1); });
