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
const ALL_PRESETS = ['onfoot-day', 'chase-day', 'dusk', 'overcast-combat'];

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

async function hold(page, key, ms) {
  await page.keyboard.down(key);
  await page.waitForTimeout(ms);
  await page.keyboard.up(key);
  await page.waitForTimeout(120);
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

  await page.goto(`${baseUrl}/index.html?preset=${preset}`, { waitUntil: 'domcontentloaded', timeout });
  await page.waitForFunction('window.__READY === true', null, { timeout });
  await page.waitForTimeout(200);

  const s0 = await page.evaluate(SNAP);
  check('world booted with no module errors', s0.errors === 0, `errors=${s0.errors}`);
  check('gameplay module installed', s0.mode !== null, `mode=${s0.mode}`);
  check('control hint hidden before any input', !s0.hudShown);
  check('gameplay dormant before any input', s0.active === false);

  await page.click('#app canvas', { position: { x: 512, y: 320 } });

  if (s0.mode === 'foot') {
    /* ---- 1. walk ---------------------------------------------------------- */
    await hold(page, 'w', 900);
    const s1 = await page.evaluate(SNAP);
    check('W walks the character', fin(s1.player) && dist(s0.player, s1.player) > 0.8,
      `moved ${dist(s0.player, s1.player).toFixed(2)} m`);
    check('camera follows the character', dist(s0.camera, s1.camera) > 0.5,
      `camera moved ${dist(s0.camera, s1.camera).toFixed(2)} m`);
    check('control hint revealed by input', s1.hudShown);

    /* ---- 2. sprint is faster than walk ------------------------------------ */
    const a = await page.evaluate(SNAP);
    await page.keyboard.down('Shift');
    await hold(page, 'w', 900);
    await page.keyboard.up('Shift');
    const b = await page.evaluate(SNAP);
    check('SHIFT sprints', dist(a.player, b.player) > dist(s0.player, s1.player) * 1.3,
      `${dist(b.player, a.player).toFixed(2)} m vs ${dist(s1.player, s0.player).toFixed(2)} m`);

    /* ---- 3. walk back to the car and get in ------------------------------- */
    // Walking moved us off the hero; drive the state machine directly by walking
    // back is fragile, so approach it the way a player would: reverse out.
    await hold(page, 's', 2200);
  }

  /* ---- 4. enter -------------------------------------------------------- */
  let sBefore = await page.evaluate(SNAP);
  if (sBefore.mode === 'foot') {
    const gap = dist(sBefore.player, sBefore.hero);
    if (gap > 6) {
      // Close the last few metres so the enter test is about the seat change,
      // not about pathfinding.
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

  await hold(page, 'a', 700);
  const sSteer = await page.evaluate(SNAP);
  check('A steers', Math.abs(sSteer.hero.x - sDrive.hero.x) > 0.3,
    `lateral ${(sSteer.hero.x - sDrive.hero.x).toFixed(2)} m`);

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
