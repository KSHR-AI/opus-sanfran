#!/usr/bin/env node
/**
 * tools/shot.mjs — headless screenshot of the running game.
 *
 *   node tools/shot.mjs --preset onfoot-day --out shots/foo.png
 *
 * Options
 *   --preset <name>   onfoot-day | chase-day | dusk | overcast-combat | cross-street
 *                     (default onfoot-day). `cross-street` is the density
 *                     instrument: same light as onfoot-day, camera turned 90
 *                     degrees to look ACROSS the hero street and down a cross
 *                     street. If that frame is bare ground, the city is one
 *                     street wide and every other preset is lying to you.
 *   --out <path>      output PNG (default shots/<preset>.png). Dirs auto-created.
 *   --t <hours>       optional ?t= time-of-day override
 *   --seed <string>   optional ?seed= override
 *   --url <query>     extra raw query string appended, e.g. --url "only=00-placeholder"
 *   --width/--height  viewport, default 1280x720
 *   --timeout <ms>    wait for window.__READY, default 45000
 *   --settle <ms>     extra wait after __READY before the shot, default 250
 *   --realtime        use wall-clock frame time (default is a fixed 1/60s step, so
 *                     repeated shots of one preset are byte-identical)
 *   --strict          also exit 2 when the page logged module errors. By default
 *                     module errors are reported loudly on stderr but exit 0,
 *                     because one builder's broken module must not fail every
 *                     other critic's screenshot.
 *
 * CONCURRENCY SAFETY: boots its own static server on port 0 (OS-assigned), uses
 * a fresh Playwright browser (isolated profile), writes only to --out. No fixed
 * ports, no shared temp files. Safe to run in parallel with other agents.
 *
 * Exits non-zero with a clear stderr message on any failure.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const VALID_PRESETS = ['onfoot-day', 'chase-day', 'dusk', 'overcast-combat', 'cross-street'];

function parseArgs(argv) {
  const out = {
    preset: 'onfoot-day', out: null, t: null, seed: null, url: null,
    width: 1280, height: 720, timeout: 45000, settle: 250, strict: false, realtime: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => {
      const v = argv[++i];
      if (v === undefined) fail(`missing value for ${a}`);
      return v;
    };
    switch (a) {
      case '--preset': out.preset = val(); break;
      case '--out': case '-o': out.out = val(); break;
      case '--t': case '--time': out.t = val(); break;
      case '--seed': out.seed = val(); break;
      case '--url': case '--query': out.url = val(); break;
      case '--width': out.width = Number(val()); break;
      case '--height': out.height = Number(val()); break;
      case '--timeout': out.timeout = Number(val()); break;
      case '--settle': out.settle = Number(val()); break;
      case '--strict': out.strict = true; break;
      case '--realtime': out.realtime = true; break;
      case '--keep-going': break; // accepted and ignored: this is now the default
      case '--help': case '-h': printHelp(); process.exit(0); break;
      default: fail(`unknown argument: ${a}`);
    }
  }
  return out;
}

function printHelp() {
  process.stdout.write(
    'usage: node tools/shot.mjs --preset <name> --out <path.png>\n' +
    `presets: ${VALID_PRESETS.join(' | ')}\n`,
  );
}

function fail(msg) {
  process.stderr.write(`\n[shot] ERROR: ${msg}\n`);
  process.exit(1);
}

// playwright is CommonJS; importing it by file: URL yields a namespace whose
// only useful member is `default`, so both paths get normalised here.
const normalisePw = (m) => (m && m.chromium ? m : (m && m.default) || m);

async function loadPlaywright() {
  try {
    return normalisePw(await import('playwright'));
  } catch {
    try {
      const req = path.join(__dirname, 'node_modules', 'playwright', 'index.js');
      return normalisePw(await import(`file://${req}`));
    } catch (err) {
      fail(
        'playwright is not installed.\n' +
        '  cd tools && npm install && npx playwright install chromium\n' +
        `  (original: ${err && err.message || err})`,
      );
    }
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));

  if (!VALID_PRESETS.includes(args.preset)) {
    fail(`unknown preset "${args.preset}". valid: ${VALID_PRESETS.join(', ')}`);
  }
  if (!Number.isFinite(args.width) || !Number.isFinite(args.height)) fail('width/height must be numbers');

  const outPath = path.resolve(args.out || path.join(PROJECT_ROOT, 'shots', `${args.preset}.png`));
  if (!outPath.toLowerCase().endsWith('.png')) fail(`--out must end in .png (got ${outPath})`);
  fs.mkdirSync(path.dirname(outPath), { recursive: true });

  const { chromium } = await loadPlaywright();

  let server = null;
  let browser = null;
  const pageErrors = [];

  try {
    server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });

    const q = new URLSearchParams();
    q.set('preset', args.preset);
    if (args.t !== null) q.set('t', args.t);
    if (args.seed !== null) q.set('seed', args.seed);
    // Deterministic frame time => repeated shots of the same preset are identical.
    if (!args.realtime) q.set('fixeddt', '1');
    let target = `${server.url}/index.html?${q.toString()}`;
    if (args.url) target += `&${args.url.replace(/^[?&]/, '')}`;

    process.stderr.write(`[shot] server ${server.url}  ->  ${target}\n`);

    browser = await chromium.launch({
      headless: true,
      args: [
        // Headless chromium needs to be told to actually rasterise WebGL.
        '--use-gl=angle',
        '--use-angle=default',
        '--enable-unsafe-swiftshader',
        '--ignore-gpu-blocklist',
        '--enable-gpu-rasterization',
        '--disable-dev-shm-usage',
      ],
    });

    const context = await browser.newContext({
      viewport: { width: args.width, height: args.height },
      deviceScaleFactor: 1,
    });
    const page = await context.newPage();

    page.on('console', (msg) => {
      const type = msg.type();
      if (type === 'error' || type === 'warning') {
        process.stderr.write(`[page:${type}] ${msg.text()}\n`);
      } else {
        process.stderr.write(`[page] ${msg.text()}\n`);
      }
    });
    page.on('pageerror', (err) => {
      pageErrors.push(String(err && err.message || err));
      process.stderr.write(`[page:uncaught] ${err && err.stack || err}\n`);
    });
    page.on('requestfailed', (req) => {
      process.stderr.write(`[page:requestfailed] ${req.url()} — ${req.failure()?.errorText}\n`);
    });

    const resp = await page.goto(target, { waitUntil: 'domcontentloaded', timeout: args.timeout });
    if (!resp || !resp.ok()) fail(`page load failed: HTTP ${resp ? resp.status() : 'no response'}`);

    try {
      await page.waitForFunction('window.__READY === true', null, { timeout: args.timeout });
    } catch {
      const diag = await page.evaluate(() => ({
        ready: window.__READY,
        errors: (window.__ERRORS || []).slice(0, 8),
      })).catch(() => null);
      fail(
        `timed out after ${args.timeout}ms waiting for window.__READY.\n` +
        `  diagnostics: ${JSON.stringify(diag, null, 2)}`,
      );
    }

    if (args.settle > 0) await page.waitForTimeout(args.settle);

    const info = await page.evaluate(() => {
      const c = document.querySelector('#app canvas');
      return {
        canvas: c ? { w: c.width, h: c.height } : null,
        modules: (window.__MIRAGE && window.__MIRAGE.registry.modules) || [],
        errors: window.__ERRORS || [],
        preset: window.__MIRAGE && window.__MIRAGE.preset && window.__MIRAGE.preset.name,
      };
    });

    if (!info.canvas) fail('no <canvas> in #app — the renderer never attached');

    await page.screenshot({ path: outPath, type: 'png', animations: 'disabled' });

    const size = fs.statSync(outPath).size;
    const okMods = info.modules.filter((m) => m.ok).length;
    process.stderr.write(
      `[shot] wrote ${outPath} (${(size / 1024).toFixed(1)} KB) ` +
      `canvas=${info.canvas.w}x${info.canvas.h} preset=${info.preset} ` +
      `modules=${okMods}/${info.modules.length} errors=${info.errors.length}\n`,
    );
    for (const m of info.modules) {
      if (!m.ok) process.stderr.write(`[shot]   module FAILED: ${m.name} — ${m.error}\n`);
    }

    if (size < 1024) fail(`output PNG is suspiciously small (${size} bytes)`);

    // A module error is NOT a shot failure. Seven critics shoot in parallel off
    // the same tree; if builder D's module throws, the other six still got a
    // perfectly good PNG and must not see a non-zero exit for it. Non-zero is
    // reserved for "no usable PNG was produced". Use --strict to opt in.
    const hardErrors = info.errors.length + pageErrors.length;
    if (hardErrors > 0) {
      process.stderr.write(`[shot] ${hardErrors} page error(s) recorded; PNG was still written.\n`);
      process.stderr.write(`[shot] ${JSON.stringify(info.errors.slice(0, 5), null, 2)}\n`);
      if (args.strict) process.exitCode = 2;
    }
    process.stdout.write(`${outPath}\n`);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
  }
}

main().catch((err) => {
  process.stderr.write(`\n[shot] FATAL: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
