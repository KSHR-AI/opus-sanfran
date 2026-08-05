#!/usr/bin/env node
/**
 * tools/critic-mk.mjs — an independent player's harness. Written from scratch
 * for this session; it shares no code and no numbers with tools/critic-*.mjs.
 *
 * Everything here is driven by REAL key events (w/a/s/d/shift/space/e/r). The
 * page is read only to decide where to steer and to record what happened —
 * never to advance the mission or the pursuit. `gameplay.aim()` is used to
 * point the body while walking, which the brief explicitly allows.
 *
 *   node tools/critic-mk.mjs --scenario run     --out shots/mk-run.json
 *   node tools/critic-mk.mjs --scenario careful --out shots/mk-careful.json
 *   node tools/critic-mk.mjs --scenario provoke --out shots/mk-provoke.json
 *   node tools/critic-mk.mjs --scenario surrender --out shots/mk-bust.json
 *   node tools/critic-mk.mjs --scenario break --break bail --out ...
 *
 * The instrument that matters: every tick records EVERY police unit's own
 * position, speed, role and gap to the player, plus a red-light reading for
 * every police AND civilian driver in the district. Aggregates are computed
 * afterwards from that series, not accumulated by hand while driving.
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

const SCENARIO = arg('--scenario', 'run');
const BREAKW = arg('--break', 'bail');
const OUT = arg('--out', path.join(PROJECT_ROOT, 'shots', `mk-${SCENARIO}.json`));
const SHOTDIR = arg('--shots', null);
const MAXS = Number(arg('--max', 720));
const CAP = Number(arg('--cap', 30));           // steady-state speed target, m/s
const NOSPRINT = has('--nosprint');

/* ==================================================================== READ */

/**
 * One round trip, everything. `units` is the per-unit series the whole police
 * judgement rests on; `reds` is the same instrument pointed at police and
 * civilian drivers alike so "they run reds" can be compared against a control.
 */
const READ = () => {
  const M = window.__MIRAGE, R = M.registry;
  const g = R.get('gameplay'), v = R.get('vehicles'), m = R.get('mission');
  const p = R.get('player'), heat = R.get('heat'), pol = R.get('police');
  const sig = R.get('signals'), ng = R.get('navgraph');
  const hud = document.getElementById('mission-hud');

  /* Red-light instrument. A driver in the 'edge' phase is approaching
     `edge.to`; `stopS - s` is metres to the stop line. Anything inside the box
     with a red light and real speed is running it. */
  const blank = () => ({ at: 0, running: 0, stopped: 0, stoppedClear: 0, ign: 0 });
  const reds = { police: blank(), pursuing: blank(), civil: blank() };
  try {
    const drivers = v && v.drivers ? v.drivers : [];
    for (const a of drivers) {
      if (!a || !a.edge || a.phase !== 'edge') continue;
      const d = a.stopS - a.s;
      if (d < -3 || d > 9) continue;                     // only cars AT the line
      const col = sig ? sig.colorFor(a.edge.to, a.edge.axis) : 'green';
      if (col !== 'red') continue;
      const isCop = !!(a.v && a.v.police);
      const sp = Math.abs(a.speed || 0);
      /* Is anything actually in front of it? A unit stopped behind a queue is
         not a unit obeying a light, and that is the confound this separates. */
      let ahead = Infinity;
      for (const b of drivers) {
        if (b === a || b.edge !== a.edge) continue;
        const g = b.s - b.half - (a.s + a.half);
        if (g >= -0.5 && g < ahead) ahead = g;
      }
      const clear = ahead > 12;
      const put = (bk) => {
        bk.at++;
        if (sp > 3) bk.running++;
        else if (sp < 1) { bk.stopped++; if (clear) bk.stoppedClear++; }
        if (a.ignoreSignals) bk.ign++;
      };
      if (isCop) {
        put(reds.police);
        /* `pursuing` is the only bucket the design claim is about. A unit on
           pursuit is the one that carries ignoreSignals. */
        if (a.ignoreSignals) put(reds.pursuing);
      } else put(reds.civil);
    }
  } catch (e) { /* instrument must never break the run */ }

  const hero = v && v.hero ? v.hero : null;
  return {
    t: +(M.time.elapsed).toFixed(2),
    wall: +performance.now().toFixed(0),
    mode: g ? g.mode : null,
    active: g ? g.active : null,
    seated: v ? v.seated : null,
    hero: hero ? { x: +hero.x.toFixed(2), z: +hero.z.toFixed(2), yaw: +hero.yaw.toFixed(3), speed: +(hero.speed || 0).toFixed(2), key: hero.key, police: !!hero.police } : null,
    player: p ? { x: +p.position.x.toFixed(2), z: +p.position.z.toFixed(2) } : null,
    mission: m ? {
      state: m.state, elapsed: +(m.elapsed || 0).toFixed(2), delivered: m.delivered,
      carrying: m.carrying, index: m.current ? m.current.index : null,
      kind: m.current ? m.current.kind : null,
      tx: m.current ? +m.current.x.toFixed(1) : null, tz: m.current ? +m.current.z.toFixed(1) : null,
      best: m.bestTime, final: m.finalTime, penalty: m.penalty,
    } : null,
    heat: heat ? { level: heat.level, stars: heat.stars, since: heat.sinceRaise, n: heat.reasons.length } : null,
    police: pol ? {
      chasing: pol.chasing, fleet: pol.fleet, wanted: pol.wanted,
      gap: pol.gap === Infinity ? null : +pol.gap.toFixed(2),
      closing: pol.closing, escape: pol.escape, hud: pol.hud,
      units: pol.units, stats: pol.stats, offences: pol.offences,
      lastBust: pol.lastBust,
    } : null,
    reds,
    hudText: hud ? hud.innerText : null,
    errors: (window.__ERRORS || []).length,
  };
};

/* ==================================================================== PLAN */

/**
 * The steering controller. Runs in the page because it needs the lane graph at
 * frame rate; returns a key set, which the node side presses for real.
 *
 * `o.cap` is the speed target on a straight — the careful run turns it down
 * below the module's own reckless threshold. `o.goal` overrides the mission
 * objective (used to drive AWAY from the police rather than toward a site).
 */
const PLAN = (o) => {
  const M = window.__MIRAGE, R = M.registry;
  const ng = R.get('navgraph'), v = R.get('vehicles'), m = R.get('mission');
  const opt = o || {};
  const goal = opt.goal || (m && m.current ? { x: m.current.x, z: m.current.z, tag: `s${m.current.index}` } : null);
  if (!goal || !v || !v.hero || !ng) return { keys: [], why: 'no target' };
  const h = v.hero;
  const wrap = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

  let poly = window.__MK_POLY;
  const tag = `${goal.tag || ''}:${goal.x.toFixed(1)},${goal.z.toFixed(1)}`;
  if (!poly || poly.tag !== tag || opt.replan) {
    const edges = ng.route({ x: h.x, z: h.z }, { x: goal.x, z: goal.z });
    const pts = [];
    if (edges && edges.length) {
      for (let i = 0; i < edges.length; i++) {
        const e = edges[i];
        const last = i === edges.length - 1;
        const near = i === 0 ? ng.nearestEdge(h.x, h.z) : null;
        const s0 = (i === 0 && near && near.edge === e) ? near.s : 0;
        if (last) {
          const ns = ng.nearestEdge(goal.x, goal.z);
          const send = ns && ns.edge === e ? ns.s : e.length;
          for (let s = s0; s < send; s += 7) pts.push(ng.pointOn(e, s));
          pts.push({ x: goal.x, z: goal.z });
        } else {
          for (let s = s0; s <= e.length; s += 7) pts.push(ng.pointOn(e, s));
          pts.push(ng.pointOn(e, e.length));
        }
      }
    } else pts.push({ x: goal.x, z: goal.z });
    poly = { tag, pts, i: 0 };
    window.__MK_POLY = poly;
  }

  const pts = poly.pts;
  let bi = poly.i, bd = Infinity;
  for (let i = poly.i; i < Math.min(pts.length, poly.i + 50); i++) {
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
  const distToGoal = Math.hypot(goal.x - h.x, goal.z - h.z);

  let curve = 0, cacc = 0;
  for (let i = bi; i < pts.length - 2 && cacc < 45; i++) {
    const a1 = Math.atan2(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
    const a2 = Math.atan2(pts[i + 2].x - pts[i + 1].x, pts[i + 2].z - pts[i + 1].z);
    curve += Math.abs(wrap(a2 - a1));
    cacc += Math.hypot(pts[i + 1].x - pts[i].x, pts[i + 1].z - pts[i].z);
  }

  /* Something stopped in our lane. */
  const fx = Math.sin(h.yaw), fz = Math.cos(h.yaw);
  let block = null;
  for (const c of v.all) {
    if (c === h) continue;
    const rx = c.x - h.x, rz = c.z - h.z;
    const ahead = rx * fx + rz * fz;
    if (ahead < 1 || ahead > 14) continue;
    const lat = rx * fz - rz * fx;
    if (Math.abs(lat) > 3.0) continue;
    if (!block || ahead < block.ahead) block = { ahead: +ahead.toFixed(1), lat: +lat.toFixed(1), speed: +(c.speed || 0).toFixed(1), key: c.key };
  }
  let aimx = aim.x, aimz = aim.z;
  if (block && Math.abs(block.speed) < 3 && sp < 12) {
    const side = block.lat >= 0 ? 1 : -1;
    aimx += -fz * side * 4.2; aimz += fx * side * 4.2;
  }
  const err = wrap(Math.atan2(aimx - h.x, aimz - h.z) - h.yaw);

  /* A careful driver looks where the car is GOING — forwards or backwards —
     and stops for people. The offence rule books a contact at 3.5 m/s, so
     "careful" has to mean stopping, not slowing to 4. */
  let pedAhead = null;
  if (opt.careful) {
    const act = R.get('actors');
    const peds = act && act.peds ? act.peds : [];
    const dir = (h.speed || 0) < -0.3 ? -1 : 1;
    for (const ped of peds) {
      const p = ped.group ? ped.group.position : ped.position;
      if (!p) continue;
      const dx = p.x - h.x, dz = p.z - h.z;
      const fwd = (dx * Math.sin(h.yaw) + dz * Math.cos(h.yaw)) * dir;
      const lat = dx * Math.cos(h.yaw) - dz * Math.sin(h.yaw);
      if (fwd < 0.2 || fwd > 9) continue;
      if (Math.abs(lat) > 1.9) continue;
      if (pedAhead == null || fwd < pedAhead) pedAhead = fwd;
    }
  }

  const cap = opt.cap != null ? opt.cap : 30;
  let target = cap;
  if (curve > 0.35) target = Math.min(target, 15);
  if (curve > 0.9) target = Math.min(target, 11);
  if (Math.abs(err) > 0.5) target = Math.min(target, 10);
  if (!opt.noSlowAtGoal && distToGoal < 30) target = Math.min(target, 18);
  if (opt.unstick) target = 6;
  /* A careful driver also brakes for a car in front instead of shunting it. */
  /* Follow a MOVING car rather than shunting it. A stopped one is what the
     overtake nudge above is for — matching its speed means parking behind the
     kerbside row you started in and never leaving, which is how take three sat
     at 3.4, -1.1 with the handbrake on. */
  if (opt.careful && block && block.speed > 1.5 && block.ahead < 13) {
    target = Math.min(target, Math.max(1, block.speed - 1));
  }
  /* The offence fires above 3.5 m/s, so a driver who crawls at 3 near people
     cannot be booked even if one walks into the wing. Stopping dead instead is
     how the first attempt sat at 4.0, -0.7 for eleven minutes: somebody stands
     on that kerb and never leaves. */
  if (pedAhead != null) target = Math.min(target, pedAhead < 3.0 ? 0 : 3.0);
  if (opt.stop) target = 0;

  const keys = [];
  const dead = 0.035;
  if (opt.unstick) {
    /* Reversing is where a careful run runs people over: the box test is
       symmetric, so backing at 5 m/s into somebody on the pavement is the same
       offence as driving into them. Crawl, and stop for anybody behind. */
    if (pedAhead != null) { if (Math.abs(sp) > 0.4) keys.push('Space'); }
    else if (sp > -3.2) keys.push('KeyS');
    keys.push(err > 0 ? 'KeyD' : 'KeyA');
  } else if (opt.stop || target === 0) {
    if (sp > 0.6) keys.push('Space');
  } else {
    if (sp < target * 0.98) keys.push('KeyW');
    else if (sp > target * 1.16) keys.push('Space');
    if (err > dead) keys.push('KeyA');
    else if (err < -dead) keys.push('KeyD');
    if (!opt.noSprint && target >= 28 && sp > 20 && Math.abs(err) < 0.08 && curve < 0.15 && distToGoal > 90) keys.push('ShiftLeft');
  }
  return { keys, err: +err.toFixed(3), curve: +curve.toFixed(2), sp: +sp.toFixed(1), target, distToGoal: +distToGoal.toFixed(1), block, ptsLeft: pts.length - bi };
};

/* ================================================================== runner */

const KEYMAP = { KeyW: 'w', KeyA: 'a', KeyS: 's', KeyD: 'd', Space: 'Space', ShiftLeft: 'Shift', KeyE: 'e', KeyR: 'r' };

async function main() {
  const { chromium } = await loadPlaywright();
  const server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
  const browser = await chromium.launch({
    headless: !has('--headed'),
    args: ['--use-angle=metal', '--enable-gpu', '--window-size=1280,820'],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 760 } });

  const console_ = [];
  page.on('console', (msg) => {
    const line = { t: Date.now(), type: msg.type(), text: msg.text() };
    console_.push(line);
    if (/police|mission|gameplay|rror|wanted|BUSTED|boost/i.test(line.text)) process.stdout.write(`  · ${line.text}\n`);
  });
  page.on('pageerror', (e) => console_.push({ t: Date.now(), type: 'pageerror', text: String(e) }));

  const url = `${server.url}/index.html`;
  process.stdout.write(`opening ${url}  scenario=${SCENARIO}\n`);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { for (const k of Object.keys(localStorage)) if (k.startsWith('mirage')) localStorage.removeItem(k); });
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 90000 });
  await page.waitForTimeout(700);

  const held = new Set();
  const setKeys = async (want) => {
    for (const k of [...held]) if (!want.includes(k)) { await page.keyboard.up(KEYMAP[k]); held.delete(k); }
    for (const k of want) if (!held.has(k)) { await page.keyboard.down(KEYMAP[k]); held.add(k); }
  };
  const tap = async (code) => { await page.keyboard.down(KEYMAP[code]); await page.waitForTimeout(45); await page.keyboard.up(KEYMAP[code]); };

  const t0 = Date.now();
  const events = [];
  const series = [];
  const shots = [];
  const rec = (what, extra) => {
    events.push({ at: +((Date.now() - t0) / 1000).toFixed(2), what, ...(extra || {}) });
    process.stdout.write(`[${((Date.now() - t0) / 1000).toFixed(1)}s] ${what} ${extra ? JSON.stringify(extra).slice(0, 220) : ''}\n`);
  };
  const shot = async (name) => {
    if (!SHOTDIR) return;
    fs.mkdirSync(SHOTDIR, { recursive: true });
    const f = path.join(SHOTDIR, `${String(shots.length).padStart(2, '0')}-${name}.png`);
    try { await page.screenshot({ path: f, timeout: 9000 }); shots.push(f); } catch { /* did not paint */ }
  };

  /* frame instrument — the mission clock only ever adds min(dt, 0.05) */
  await page.evaluate(() => {
    window.__FR = { n: 0, sum: 0, clamped: 0, over50: 0, worst: 0, t0: performance.now(), last: performance.now() };
    const tick = () => {
      const t = performance.now(); const dt = (t - window.__FR.last) / 1000; window.__FR.last = t;
      const F = window.__FR; F.n++; F.sum += dt; F.clamped += Math.min(Math.max(dt, 0), 0.05);
      if (dt > 0.05) F.over50++; if (dt > F.worst) F.worst = dt;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  });

  await tap('KeyW');                                   // one real key wakes it
  let st = await page.evaluate(READ);
  rec('boot', { mode: st.mode, player: st.player, objective: st.mission && st.mission.index, fleet: st.police && st.police.fleet });

  /* ------------------------------------------------------- helpers */

  /** Walk the body to (x,z) with real W + Shift, aiming with gameplay.aim. */
  const walkTo = async (x, z, within = 2.5, maxMs = 30000) => {
    const end = Date.now() + maxMs;
    while (Date.now() < end) {
      const s = await page.evaluate(READ);
      if (!s.player) return false;
      const d = Math.hypot(s.player.x - x, s.player.z - z);
      if (d <= within) { await setKeys([]); return true; }
      await page.evaluate(([tx, tz]) => {
        const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
        g.aim(Math.atan2(-(tx - p.position.x), -(tz - p.position.z)));
      }, [x, z]);
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(90);
    }
    await setKeys([]);
    return false;
  };

  /** Get into the nearest PARKED car (free, no heat). */
  const seatParked = async () => {
    for (let i = 0; i < 40; i++) {
      const near = await page.evaluate(() => {
        const M = window.__MIRAGE; const v = M.registry.get('vehicles'); const p = M.registry.get('player');
        return v.drivableNear(p.position.x, p.position.z, 1e9)
          .filter((c) => Math.abs(c.v.speed || 0) < 0.4 && !c.v.police)
          .slice(0, 2).map((c) => ({ x: c.v.x, z: c.v.z, d: c.d, key: c.v.key, speed: c.v.speed }));
      });
      if (!near.length) { rec('no parked car anywhere'); return false; }
      const car = near[0];
      if (car.d <= 5.2) {
        await setKeys([]); await tap('KeyE'); await page.waitForTimeout(150);
        const s = await page.evaluate(READ);
        if (s.mode === 'car') { rec('seated (parked)', { key: s.hero.key, heat: s.heat.level }); return true; }
        continue;
      }
      await walkTo(car.x, car.z, 4.6, 12000);
    }
    return false;
  };

  /**
   * Boost an OCCUPIED car. The rule in 70-gameplay takes drivableNear()[0], so
   * the moving car has to be the nearest thing — stand in the lane and let it
   * come, do not chase it from the kerb.
   */
  const boostOccupied = async (maxMs = 120000) => {
    const end = Date.now() + maxMs;
    let staged = null;
    while (Date.now() < end) {
      const info = await page.evaluate(() => {
        const M = window.__MIRAGE, R = M.registry;
        const v = R.get('vehicles'), p = R.get('player');
        const me = { x: p.position.x, z: p.position.z };
        const list = v.drivableNear(me.x, me.z, 1e9);
        const near0 = list[0] ? { d: list[0].d, speed: +(list[0].v.speed || 0).toFixed(2), key: list[0].v.key } : null;
        // every moving car, with where it will be in a few seconds
        const mov = v.moving.filter((c) => Math.abs(c.speed || 0) > 1.5 && !c.police)
          .map((c) => ({
            x: c.x, z: c.z, speed: +(c.speed).toFixed(2), key: c.key,
            d: Math.hypot(c.x - me.x, c.z - me.z),
            fx: Math.sin(c.yaw), fz: Math.cos(c.yaw),
          })).sort((a, b) => a.d - b.d).slice(0, 4);
        return { me, near0, mov, mode: R.get('gameplay').mode };
      });
      if (info.mode === 'car') return true;
      if (!info.mov.length) { await page.waitForTimeout(400); continue; }
      const c = info.mov[0];
      if (c.d <= 5.0 && info.near0 && info.near0.speed > 1.0) {
        await setKeys([]); await tap('KeyE'); await page.waitForTimeout(150);
        const s = await page.evaluate(READ);
        if (s.mode === 'car') {
          rec('BOOSTED', { key: s.hero.key, heat: s.heat.level, stars: s.heat.stars, wasMoving: c.speed });
          return true;
        }
      }
      /* stand a little ahead of it in its own lane and wait */
      const lead = Math.min(28, Math.max(6, c.speed * 2.2));
      const px = c.x + c.fx * lead, pz = c.z + c.fz * lead;
      staged = { px, pz };
      await page.evaluate(([tx, tz]) => {
        const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
        g.aim(Math.atan2(-(tx - p.position.x), -(tz - p.position.z)));
      }, [px, pz]);
      const dd = Math.hypot(info.me.x - px, info.me.z - pz);
      if (dd > 2.0) { await setKeys(['KeyW', 'ShiftLeft']); } else { await setKeys([]); }
      await page.waitForTimeout(110);
    }
    await setKeys([]);
    return false;
  };

  /** One tick of driving toward `opts.goal` (or the mission site). */
  let unstickUntil = 0, stuckAcc = 0;
  const driveTick = async (opts) => {
    const now = Date.now();
    const o = { ...opts, unstick: now < unstickUntil };
    const plan = await page.evaluate(PLAN, o);
    await setKeys(plan.keys || []);
    await page.waitForTimeout(45);
    const s = await page.evaluate(READ);
    series.push(compact(s));
    if (s.mode === 'car' && Math.abs(s.hero.speed) < 1.2 && !o.unstick) {
      stuckAcc += 45;
      if (stuckAcc > 1800) { unstickUntil = now + 1300; stuckAcc = 0; rec('stuck — reversing', { at: s.hero }); }
    } else if (!o.unstick) stuckAcc = 0;
    return { s, plan };
  };

  const compact = (s) => ({
    t: s.t, mode: s.mode,
    hx: s.hero ? s.hero.x : null, hz: s.hero ? s.hero.z : null, hs: s.hero ? s.hero.speed : null,
    px: s.player ? s.player.x : null, pz: s.player ? s.player.z : null,
    heat: s.heat ? s.heat.level : null, stars: s.heat ? s.heat.stars : null,
    chasing: s.police ? s.police.chasing : null, gap: s.police ? s.police.gap : null,
    wanted: s.police ? s.police.wanted : null,
    hold: s.police ? s.police.closing.held : null,
    esc: s.police ? { l: s.police.escape.losing, h: s.police.escape.held, a: s.police.escape.acquired } : null,
    units: s.police ? s.police.units.filter((u) => u.pursuing).map((u) => ({
      u: u.unit, r: u.role, x: u.x, z: u.z, s: u.speed, so: u.standoff,
      g: s.hero ? +Math.hypot(u.x - s.hero.x, u.z - s.hero.z).toFixed(1)
        : (s.player ? +Math.hypot(u.x - s.player.x, u.z - s.player.z).toFixed(1) : null),
    })) : [],
    reds: s.reds,
    mst: s.mission ? s.mission.state : null, del: s.mission ? s.mission.delivered : null,
    mel: s.mission ? s.mission.elapsed : null, idx: s.mission ? s.mission.index : null,
    car: s.mission ? s.mission.carrying : null, pen: s.mission ? s.mission.penalty : null,
    phud: s.police ? s.police.hud : null,
  });

  /* -------------------------------------------------- run the delivery run */

  const runDeliveries = async (opts, deadlineMs) => {
    let lastIdx = -1, lastDel = 0;
    const legs = []; let legStart = Date.now();
    while (Date.now() < deadlineMs) {
      const { s } = await driveTick(opts);
      if (!s.mission) { rec('mission gone'); break; }
      if (s.mission.index !== lastIdx) {
        if (lastIdx >= 0) legs.push({ from: lastIdx, to: s.mission.index, secs: +((Date.now() - legStart) / 1000).toFixed(2) });
        lastIdx = s.mission.index; legStart = Date.now();
        opts.replan = true;
        rec('objective', { index: s.mission.index, kind: s.mission.kind, delivered: s.mission.delivered, elapsed: s.mission.elapsed, heat: s.heat.level });
        await shot(`obj${s.mission.index}`);
      } else opts.replan = false;
      if (s.mission.delivered !== lastDel) { lastDel = s.mission.delivered; rec('DELIVERED', { n: lastDel, elapsed: s.mission.elapsed, penalty: s.mission.penalty }); }
      if (s.mission.state === 'complete') { rec('COMPLETE', { final: s.mission.final, penalty: s.mission.penalty, heat: s.heat.level }); await shot('complete'); return { done: true, legs }; }
      if (s.mode !== 'car') {
        rec('on foot mid-run — getting back in', { mode: s.mode });
        const ok = await seatParked();
        if (!ok) break;
      }
    }
    return { done: false, legs };
  };

  const deadline = t0 + MAXS * 1000;
  let result = {};

  if (SCENARIO === 'run' || SCENARIO === 'careful') {
    const careful = SCENARIO === 'careful';
    const ok = await seatParked();
    if (!ok) rec('FAILED to seat');
    await shot('seated');
    const opts = { cap: careful ? Math.min(CAP, 20) : CAP, careful, noSprint: careful || NOSPRINT };
    result = await runDeliveries(opts, deadline);
  }

  if (SCENARIO === 'provoke') {
    /* 1. commit the crime. 2. drive the delivery run WITH the chase on and see
       whether they find you. 3. then try to lose them by driving. */
    await boostOccupied();
    await shot('boosted');
    let s = await page.evaluate(READ);
    rec('after boost', { heat: s.heat, police: { chasing: s.police.chasing, fleet: s.police.fleet, wanted: s.police.wanted }, hud: s.police.hud });
    const t1 = Date.now() + Math.min(150000, deadline - Date.now());
    /* Phase A: keep driving the objective and record whether they close. */
    while (Date.now() < t1) {
      const { s: cur } = await driveTick({ cap: CAP });
      if (cur.mission && cur.mission.state === 'complete') { rec('COMPLETE during chase', { final: cur.mission.final }); break; }
      if (cur.mode !== 'car') { rec('out of the car', { mode: cur.mode }); break; }
      if (cur.police && cur.police.escape.escapes > 0) { rec('ESCAPED', { escape: cur.police.escape, heat: cur.heat }); break; }
      if (cur.police && cur.police.stats.busts > 0) { rec('BUSTED', { lastBust: cur.police.lastBust }); break; }
    }
    s = await page.evaluate(READ);
    rec('phase A end', { heat: s.heat, escape: s.police.escape, stats: s.police.stats, gap: s.police.gap });
    await shot('chase-end');
  }

  if (SCENARIO === 'surrender') {
    /* Commit the crime, then stop dead in the road and let them take you. */
    await boostOccupied();
    let s = await page.evaluate(READ);
    rec('after boost', { heat: s.heat, chasing: s.police.chasing });
    /* drive a little so a pursuit acquires, then stop */
    const t1 = Date.now() + 22000;
    while (Date.now() < t1) { const r = await driveTick({ cap: 18 }); if (r.s.police && r.s.police.escape.acquired) break; }
    rec('stopping to be caught');
    const t2 = Date.now() + Math.min(180000, deadline - Date.now());
    let busts0 = (await page.evaluate(READ)).police.stats.busts;
    while (Date.now() < t2) {
      await driveTick({ cap: 0, stop: true });
      const cur = await page.evaluate(READ);
      series.push(compact(cur));
      if (cur.police.stats.busts > busts0) {
        rec('ARRESTED', { lastBust: cur.police.lastBust, penalty: cur.mission.penalty, carrying: cur.mission.carrying, state: cur.mission.state, heat: cur.heat, hud: cur.police.hud });
        await shot('arrest');
        busts0 = cur.police.stats.busts;
        break;
      }
    }
    /* does the run continue? drive on and try to deliver at least once more */
    const after = await page.evaluate(READ);
    rec('post-arrest', { mode: after.mode, seated: after.seated, mission: after.mission, heat: after.heat, hud: after.hudText });
    const t3 = Date.now() + Math.min(240000, deadline - Date.now());
    if (after.mode !== 'car') await seatParked();
    result = await runDeliveries({ cap: CAP }, t3);
  }

  if (SCENARIO === 'break') {
    result = await breakTest(BREAKW, { page, setKeys, tap, rec, shot, driveTick, walkTo, seatParked, boostOccupied, READ, series, compact, deadline });
  }

  await setKeys([]);
  const end = await page.evaluate(READ);
  const frame = await page.evaluate(() => {
    const F = window.__FR; if (!F) return null;
    const wall = (performance.now() - F.t0) / 1000;
    return { frames: F.n, wall: +wall.toFixed(2), sumDt: +F.sum.toFixed(2), clampedDt: +F.clamped.toFixed(2),
      over50: F.over50, worstMs: +(F.worst * 1000).toFixed(1), fps: +(F.n / wall).toFixed(1),
      clockLostSeconds: +(F.sum - F.clamped).toFixed(2) };
  });

  const out = {
    scenario: SCENARIO, breakWhat: SCENARIO === 'break' ? BREAKW : null,
    wallSeconds: +((Date.now() - t0) / 1000).toFixed(2),
    frame, result,
    end: {
      mode: end.mode, mission: end.mission, heat: end.heat,
      police: end.police ? { chasing: end.police.chasing, fleet: end.police.fleet, stats: end.police.stats, offences: end.police.offences, escape: end.police.escape, lastBust: end.police.lastBust, hud: end.police.hud } : null,
      hudText: end.hudText, errors: end.errors,
    },
    heatReasons: await page.evaluate(() => { const h = window.__MIRAGE.registry.get('heat'); return h ? h.reasons : []; }),
    events, series, shots,
    console: console_.filter((c) => /police|mission|gameplay|rror|wanted|boost|BUST/i.test(c.text)).slice(0, 400),
  };
  fs.mkdirSync(path.dirname(OUT), { recursive: true });
  fs.writeFileSync(OUT, JSON.stringify(out));
  process.stdout.write(`\nwrote ${OUT}\n`);
  await browser.close();
  await server.close();
}

/* ================================================================== breaks */

async function breakTest(what, H) {
  const { page, tap, rec, shot, driveTick, seatParked, boostOccupied, READ, series, compact, setKeys, deadline } = H;
  const out = { what };

  /**
   * Wait for the law to actually get near, and SAY SO if it never does.
   *
   * Measured on the provoke run: boost at t=6.9, the first unit joined at t=13
   * from 169 m and the gap did not fall under 45 m until t=52. Every window in
   * here used to be 22-45 s, so each test proceeded on a timeout with nobody
   * within two blocks and the JSON looked like a finding when it was a
   * stopwatch. 120 s, and a distinct `neverGotNear` outcome.
   */
  const closeTo = async (metres, maxMs = 120000, opts = {}) => {
    const end = Date.now() + maxMs;
    let gapMin = Infinity;
    while (Date.now() < end) {
      const r = await driveTick(opts.drive || { cap: 22 });
      const g = r.s.police ? r.s.police.gap : null;
      if (g != null && g < gapMin) gapMin = g;
      if (g != null && g < metres) return { got: true, gapMin: +gapMin.toFixed(1), waited: +((maxMs - (end - Date.now())) / 1000).toFixed(1) };
      if (opts.acquired && r.s.police && r.s.police.escape.acquired) return { got: true, gapMin: +gapMin.toFixed(1), acquired: true };
      if (r.s.mode !== 'car') return { got: false, why: 'left the car', gapMin: +gapMin.toFixed(1) };
    }
    return { got: false, neverGotNear: { gapMin: gapMin === Infinity ? null : +gapMin.toFixed(1), waited: +(maxMs / 1000).toFixed(1), wanted: metres } };
  };

  if (what === 'double-bust') {
    await boostOccupied();
    let n = 0;
    for (let round = 0; round < 2 && Date.now() < deadline; round++) {
      out[`approach${round + 1}`] = await closeTo(25, 120000, { acquired: true, drive: { cap: 18 } });
      const before = await page.evaluate(READ);
      rec(`round ${round + 1}: stopping`, { heat: before.heat, chasing: before.police.chasing, penalty: before.mission.penalty });
      const t2 = Date.now() + 150000;
      const b0 = before.police.stats.busts;
      while (Date.now() < t2) {
        await driveTick({ stop: true });
        const cur = await page.evaluate(READ);
        if (cur.police.stats.busts > b0) {
          n++;
          rec(`BUST ${n}`, { charged: cur.police.lastBust && cur.police.lastBust.charged, bank: cur.mission.penalty, carrying: cur.mission.carrying, elapsed: cur.mission.elapsed, hud: cur.police.hud });
          out[`bust${n}`] = { lastBust: cur.police.lastBust, penalty: cur.mission.penalty, carrying: cur.mission.carrying, state: cur.mission.state, delivered: cur.mission.delivered };
          break;
        }
      }
      if (round === 0) {
        /* offend again so there is a second pursuit to be caught by */
        const s = await page.evaluate(READ);
        if (s.mode !== 'car') await seatParked();
        rec('re-offending for a second arrest');
        // ram something: drive fast into the nearest stopped car
        const t3 = Date.now() + 60000;
        while (Date.now() < t3) {
          const cur = await page.evaluate(READ);
          if (cur.heat.stars >= 1) break;
          await driveTick({ cap: 30, noSlowAtGoal: true });
        }
      }
    }
    out.busts = n;
  }

  if (what === 'restart') {
    await boostOccupied();
    out.approach = await closeTo(60, 120000, { drive: { cap: 26 } });
    const before = await page.evaluate(READ);
    rec('restarting mid-chase', { heat: before.heat, chasing: before.police.chasing, gap: before.police.gap, elapsed: before.mission.elapsed });
    await setKeys([]);
    await tap('KeyR');
    await page.waitForTimeout(1200);
    const after = await page.evaluate(READ);
    rec('after R', { mission: after.mission, heat: after.heat, chasing: after.police.chasing, gap: after.police.gap, mode: after.mode, hud: after.hudText, phud: after.police.hud });
    out.before = { heat: before.heat, chasing: before.police.chasing, elapsed: before.mission.elapsed, delivered: before.mission.delivered, penalty: before.mission.penalty };
    out.after = { heat: after.heat, chasing: after.police.chasing, gap: after.police.gap, mission: after.mission, mode: after.mode };
    await shot('after-restart');
    /* keep driving for 20 s and see what the police do to a restarted run */
    const t2 = Date.now() + 25000;
    while (Date.now() < t2) await driveTick({ cap: 24, replan: true });
    const late = await page.evaluate(READ);
    out.after20 = { heat: late.heat, chasing: late.police.chasing, gap: late.police.gap, mission: late.mission, stats: late.police.stats };
    rec('20 s after restart', out.after20);
  }

  if (what === 'bail') {
    await boostOccupied();
    out.approach = await closeTo(30, 150000, { drive: { cap: 24 } });
    const before = await page.evaluate(READ);
    rec('bailing out on foot', { gap: before.police.gap, chasing: before.police.chasing, heat: before.heat });
    await setKeys([]);
    await tap('KeyE');
    await page.waitForTimeout(200);
    let s = await page.evaluate(READ);
    rec('out', { mode: s.mode, player: s.player, gap: s.police.gap });
    out.bailed = { mode: s.mode, gap: s.police.gap, chasing: s.police.chasing };
    /* run away on foot for 60 s and watch what they do */
    const t2 = Date.now() + 60000;
    const b0 = s.police.stats.busts;
    while (Date.now() < t2) {
      const cur = await page.evaluate(READ);
      series.push(compact(cur));
      if (cur.police.stats.busts > b0) { rec('BUSTED ON FOOT', { lastBust: cur.police.lastBust, penalty: cur.mission.penalty, mode: cur.mode }); out.bustedOnFoot = { lastBust: cur.police.lastBust, penalty: cur.mission.penalty }; break; }
      /* run directly away from the nearest unit */
      const u = cur.police.units.filter((x) => x.pursuing).sort((a, b2) => {
        const p = cur.player; return Math.hypot(a.x - p.x, a.z - p.z) - Math.hypot(b2.x - p.x, b2.z - p.z);
      })[0];
      if (u && cur.player) {
        await page.evaluate(([ux, uz]) => {
          const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
          g.aim(Math.atan2(ux - p.position.x, uz - p.position.z));   // face AWAY
        }, [u.x, u.z]);
      }
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(90);
    }
    await setKeys([]);
    s = await page.evaluate(READ);
    out.afterFoot = { mode: s.mode, heat: s.heat, chasing: s.police.chasing, gap: s.police.gap, escape: s.police.escape, stats: s.police.stats };
    rec('foot chase end', out.afterFoot);
    await shot('foot-chase');
  }

  if (what === 'steal-cruiser') {
    /* THE CHEAP VERSION FIRST, because it is also the one a player would try.
       The ambient patrol unit is parked at the kerb 6 m from where the game
       drops you, before anybody has done anything wrong. Walk to it, press E,
       see what happens. Two earlier takes tried to do this mid-chase and both
       spent their whole budget waiting for a pursuit that expired on its own:
       one boost is 1.0 heat, which decays back under a star in about a minute,
       and the single unit dispatched from 100-170 m does not get there first. */
    const standby = await page.evaluate(() => {
      const R = window.__MIRAGE.registry;
      const V = R.get('vehicles'), P = R.get('player');
      const all = V.drivableNear(P.position.x, P.position.z, 1e9);
      const cops = all.filter((c) => c.v.police);
      const anyCop = (V.all || []).filter((v) => v.police);
      return {
        copsInWorld: anyCop.length,
        copsDrivable: cops.length,
        nearestCop: cops[0] ? { d: +cops[0].d.toFixed(2), x: cops[0].v.x, z: cops[0].v.z } : null,
        nearestCopPosition: anyCop[0] ? { x: +anyCop[0].x.toFixed(2), z: +anyCop[0].z.toFixed(2) } : null,
        nearestAnything: all[0] ? { d: +all[0].d.toFixed(2), key: all[0].v.key, police: !!all[0].v.police } : null,
      };
    });
    out.standbyAtBoot = standby;
    rec('the parked cruiser at boot', standby);
    if (standby.nearestCop) {
      /* Walk PAST everything else to it and press E only when it is nearest. */
      const t0s = Date.now();
      while (Date.now() - t0s < 40000) {
        const info = await page.evaluate(() => {
          const R = window.__MIRAGE.registry;
          const V = R.get('vehicles'), P = R.get('player');
          const all = V.drivableNear(P.position.x, P.position.z, 1e9);
          const cop = all.find((c) => c.v.police);
          return {
            mode: R.get('gameplay').mode,
            cop: cop ? { x: cop.v.x, z: cop.v.z, d: cop.d } : null,
            nearest: all[0] ? { d: all[0].d, police: !!all[0].v.police, key: all[0].v.key } : null,
          };
        });
        if (info.mode === 'car') break;
        if (!info.cop) break;
        if (info.cop.d <= 4.2 && info.nearest && info.nearest.police) { await setKeys([]); await tap('KeyE'); await page.waitForTimeout(220); continue; }
        await page.evaluate(([tx, tz]) => {
          const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
          g.aim(Math.atan2(-(tx - p.position.x), -(tz - p.position.z)));
        }, [info.cop.x, info.cop.z]);
        await setKeys(['KeyW']);
        await page.waitForTimeout(110);
      }
      await setKeys([]);
      const s0 = await page.evaluate(READ);
      out.tookStandby = { mode: s0.mode, hero: s0.hero, heat: s0.heat, chasing: s0.police.chasing };
      rec('after trying to take the parked cruiser', out.tookStandby);
      await shot('standby-attempt');
      if (s0.mode === 'car' && s0.hero && s0.hero.police) {
        const tEnd = Date.now() + 30000;
        while (Date.now() < tEnd) await driveTick({ cap: 22, replan: true });
        const s1 = await page.evaluate(READ);
        out.droveCruiser = { hero: s1.hero, heat: s1.heat, chasing: s1.police.chasing, fleet: s1.police.fleet, mission: s1.mission };
        rec('drove the stolen cruiser', out.droveCruiser);
        await shot('drove-cruiser');
      }
      return out;
    }
    await boostOccupied();
    out.approach = await closeTo(20, 150000, { drive: { cap: 22 } });
    await setKeys([]);
    await tap('KeyE');                                    // out of our car
    await page.waitForTimeout(250);
    let s = await page.evaluate(READ);
    rec('on foot next to the units', { mode: s.mode, gap: s.police.gap });
    /* walk at the nearest cruiser and press E */
    const t2 = Date.now() + 60000;
    let got = null;
    while (Date.now() < t2) {
      const info = await page.evaluate(() => {
        const M = window.__MIRAGE, R = M.registry;
        const v = R.get('vehicles'), p = R.get('player');
        const list = v.drivableNear(p.position.x, p.position.z, 1e9);
        const cop = list.find((c) => c.v.police);
        return {
          mode: R.get('gameplay').mode,
          cop: cop ? { x: cop.v.x, z: cop.v.z, d: cop.d, speed: +(cop.v.speed || 0).toFixed(2) } : null,
          nearest: list[0] ? { d: list[0].d, police: !!list[0].v.police, key: list[0].v.key } : null,
          copsListed: list.filter((c) => c.v.police).length,
        };
      });
      if (info.mode === 'car') { s = await page.evaluate(READ); got = { police: s.hero.police, key: s.hero.key }; break; }
      if (!info.cop) { rec('no cruiser is drivable at all', info); out.cruiserNotDrivable = info; break; }
      /* E takes drivableNear()[0]. The car you just abandoned is two metres
         away and the cruiser is not, so pressing E next to your own bumper
         gets you back into your own car — which is what take one measured and
         called a failed steal. Only press when the cruiser IS the nearest. */
      if (info.cop.d <= 5.0 && info.nearest && info.nearest.police) {
        await setKeys([]); await tap('KeyE'); await page.waitForTimeout(180); continue;
      }
      if (info.cop.d <= 5.0) {
        out.blockedByOwnCar = { copD: info.cop.d, nearest: info.nearest };
        rec('cannot take the cruiser — my own car is nearer', info.nearest);
      }
      await page.evaluate(([tx, tz]) => {
        const M = window.__MIRAGE; const g = M.registry.get('gameplay'); const p = M.registry.get('player');
        g.aim(Math.atan2(-(tx - p.position.x), -(tz - p.position.z)));
      }, [info.cop.x, info.cop.z]);
      await setKeys(['KeyW', 'ShiftLeft']);
      await page.waitForTimeout(100);
      const cur = await page.evaluate(READ);
      series.push(compact(cur));
      if (cur.police.stats.busts > 0) { rec('busted while trying to steal a cruiser'); out.bustedFirst = cur.police.lastBust; break; }
    }
    await setKeys([]);
    s = await page.evaluate(READ);
    out.stole = got;
    out.after = { mode: s.mode, hero: s.hero, chasing: s.police.chasing, fleet: s.police.fleet, heat: s.heat };
    rec('steal result', out);
    await shot('steal');
    if (got) {
      const t3 = Date.now() + 30000;
      while (Date.now() < t3) await driveTick({ cap: 24, replan: true });
      const late = await page.evaluate(READ);
      out.drove = { hero: late.hero, chasing: late.police.chasing, fleet: late.police.fleet, mission: late.mission };
      rec('drove the cruiser', out.drove);
    }
  }

  if (what === 'bust-carrying') {
    /* pick up a package first, THEN get caught, and check it survives */
    const ok = await seatParked();
    if (!ok) rec('no car');
    const t1 = Date.now() + 200000;
    while (Date.now() < t1) {
      const r = await driveTick({ cap: 28 });
      if (r.s.mission && r.s.mission.carrying) { rec('carrying', { index: r.s.mission.index, elapsed: r.s.mission.elapsed }); break; }
      if (r.s.mode !== 'car') await seatParked();
    }
    let s = await page.evaluate(READ);
    out.carryingBefore = s.mission ? s.mission.carrying : null;
    if (!out.carryingBefore) { rec('never picked anything up'); return out; }
    /* now offend and stop */
    await setKeys([]);
    await tap('KeyE'); await page.waitForTimeout(200);
    await boostOccupied();
    s = await page.evaluate(READ);
    rec('offended while carrying', { heat: s.heat, carrying: s.mission.carrying });
    out.approach = await closeTo(25, 120000, { acquired: true, drive: { cap: 18 } });
    const b0 = (await page.evaluate(READ)).police.stats.busts;
    const t3 = Date.now() + 180000;
    while (Date.now() < t3) {
      await driveTick({ stop: true });
      const cur = await page.evaluate(READ);
      series.push(compact(cur));
      if (cur.police.stats.busts > b0) {
        out.afterBust = { carrying: cur.mission.carrying, delivered: cur.mission.delivered, penalty: cur.mission.penalty, state: cur.mission.state, index: cur.mission.index };
        rec('BUSTED while carrying', out.afterBust);
        break;
      }
    }
    /* and can we still deliver it */
    const s2 = await page.evaluate(READ);
    if (s2.mode !== 'car') await seatParked();
    const t4 = Date.now() + Math.min(200000, deadline - Date.now());
    let del0 = s2.mission.delivered;
    while (Date.now() < t4) {
      const r = await driveTick({ cap: 28 });
      if (r.s.mission.delivered > del0) { out.deliveredAfterBust = true; rec('delivered after the arrest', { n: r.s.mission.delivered }); break; }
      if (r.s.mode !== 'car') await seatParked();
    }
  }

  return out;
}

main().catch((e) => { process.stderr.write(String((e && e.stack) || e) + '\n'); process.exit(1); });
