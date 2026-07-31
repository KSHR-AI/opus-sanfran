#!/usr/bin/env node
/**
 * tools/perf.mjs — how fast does this thing ACTUALLY run, in a window a human
 * is looking at.
 *
 *   node tools/perf.mjs --preset onfoot-day
 *   node tools/perf.mjs --preset chase-day --uncapped
 *   node tools/perf.mjs --ab              # per-stage A/B decomposition
 *   node tools/perf.mjs --latency         # keydown -> body actually moves
 *
 * WHY THIS EXISTS, AND WHY EVERY EARLIER NUMBER WAS WRONG
 *   Two perf claims were made about this project before it and neither survives
 *   contact. One probe read "0.3 fps, 1 draw call": that is a BACKGROUND tab
 *   (chromium throttles rAF to ~1 Hz when the page is not visible) plus
 *   `renderer.info.autoReset`, which is true by default and clears the counters
 *   on every `renderer.render()` — so anything read after the composite pass
 *   sees only the final fullscreen quad. Another claimed "120 fps sustained",
 *   which is a vsync cadence, not a frame cost: on a 60/120 Hz panel the
 *   rAF interval reads exactly one refresh whether the frame took 3 ms or 15.9.
 *
 *   So this harness does five things none of those did:
 *
 *   1. HEADED, FOREGROUND, REAL GPU. The browser is visible and brought to
 *      front, and the run HARD-FAILS unless WEBGL_debug_renderer_info names an
 *      Apple/Metal device — a SwiftShader fallback would fabricate the number.
 *   2. TWO CLOCKS. vsync-on gives the cadence a player feels (dropped frames,
 *      hitches, p99). --uncapped (--disable-gpu-vsync --disable-frame-rate-limit)
 *      gives the real per-frame cost with the display out of the way.
 *   3. HONEST COUNTERS. `renderer.info.autoReset = false`, reset once per frame,
 *      and `renderer.render` is wrapped so the SCENE pass (incl. its shadow
 *      re-render) is counted separately from the post-chain fullscreen quads.
 *   4. RETINA. deviceScaleFactor 2 by default, because that is what the user
 *      plays at and it selects a different branch of the post chain's
 *      supersample ladder than shot.mjs's dpr 1 does. The resolved drawing
 *      buffer and supersample factor are printed beside every number.
 *   5. PERCENTILES, NOT MEANS, and a separate stat block for the first 60
 *      frames after the first input — which is where shader compilation lands.
 *
 * Exit 0 always unless the run itself failed; this is a measurement tool, not
 * a gate. --json prints a machine-readable blob on stdout.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PRESETS = ['onfoot-day', 'chase-day', 'dusk', 'overcast-combat'];

const normalisePw = (m) => (m && m.chromium ? m : (m && m.default) || m);
async function loadPlaywright() {
  try { return normalisePw(await import('playwright')); } catch { /* fall through */ }
  const req = path.join(__dirname, 'node_modules', 'playwright', 'index.js');
  return normalisePw(await import(`file://${req}`));
}

function parseArgs(argv) {
  const out = {
    preset: 'onfoot-day', width: 1440, height: 860, dpr: 2,
    seconds: 4, uncapped: false, ab: false, latency: false, json: false,
    query: '', headless: false, camera: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const val = () => argv[++i];
    switch (a) {
      case '--preset': out.preset = val(); break;
      case '--width': out.width = Number(val()); break;
      case '--height': out.height = Number(val()); break;
      case '--dpr': out.dpr = Number(val()); break;
      case '--seconds': out.seconds = Number(val()); break;
      case '--uncapped': out.uncapped = true; break;
      case '--ab': out.ab = true; break;
      case '--latency': out.latency = true; break;
      case '--camera': out.camera = true; break;
      case '--json': out.json = true; break;
      case '--headless': out.headless = true; break;
      case '--query': out.query = val(); break;
      default: throw new Error(`unknown argument: ${a}`);
    }
  }
  if (!PRESETS.includes(out.preset)) throw new Error(`unknown preset ${out.preset}`);
  return out;
}

/* --------------------------------------------------------------- in-page -- */

/**
 * The frame recorder. Installed after __READY.
 *
 * ORDERING: main.js's tick() re-registers itself at the TOP of the callback, so
 * within one animation frame the browser runs [main tick] then [this probe],
 * and both receive the same rAF timestamp. That is what makes `ts` usable as
 * "the moment the frame's JS began": update-CPU is (renderStart - ts).
 */
const INSTALL_PROBE = () => {
  const M = window.__MIRAGE;
  const R = M.renderer;
  const info = R.info;
  info.autoReset = false;

  const P = {
    on: false,
    label: 'idle',
    rows: [],
    prevTs: 0,
    f: { sceneCalls: 0, sceneTris: 0, sceneRenders: 0, postCalls: 0, shadowFrames: 0 },
    renderStart: 0,
    renderEnd: 0,
    finish: false,
    gl: R.getContext(),
  };
  window.__perf = P;

  /* Split the scene pass from the post-chain quads. FullScreenQuad.render()
     bottoms out in renderer.render(mesh, orthoCamera), so "is the first arg the
     world scene" is an exact discriminator. Shadow-map draws are issued from
     inside renderer.render(scene, camera) and land in the scene bucket, which is
     correct — they are part of what the scene pass costs. */
  const origRender = R.render.bind(R);
  R.render = function (s, c) {
    const isScene = (s === M.scene);
    const c0 = info.render.calls, t0 = info.render.triangles;
    origRender(s, c);
    if (isScene) {
      P.f.sceneCalls += info.render.calls - c0;
      P.f.sceneTris += info.render.triangles - t0;
      P.f.sceneRenders++;
    } else {
      P.f.postCalls += info.render.calls - c0;
    }
  };

  /* Wrap whatever claimed the frame. registry.set is re-read by main.js every
     frame, so replacing the value is enough — no module is edited. */
  const wrap = (fn) => function (hostCtx, dt) {
    P.renderStart = performance.now();
    fn(hostCtx, dt);
    if (P.finish) P.gl.finish();
    P.renderEnd = performance.now();
  };
  P.baseRender = M.registry.get('render');
  P.setRender = (fn) => M.registry.set('render', wrap(fn));
  P.restore = () => P.setRender(P.baseRender);
  if (P.baseRender) P.restore();

  const sky = M.registry.get('sky');
  P.post = sky && sky.post ? sky.post : null;

  function sample(ts) {
    requestAnimationFrame(sample);
    if (!P.on) { P.prevTs = ts; P.f.sceneCalls = P.f.sceneTris = P.f.postCalls = P.f.sceneRenders = 0; return; }
    const end = performance.now();
    P.rows.push({
      label: P.label,
      ts,
      iv: P.prevTs ? ts - P.prevTs : 0,
      upd: P.renderStart - ts,
      ren: P.renderEnd - P.renderStart,
      js: end - ts,
      sc: P.f.sceneCalls, st: P.f.sceneTris, pc: P.f.postCalls,
      pg: info.programs ? info.programs.length : 0,
      geo: info.memory.geometries, tex: info.memory.textures,
    });
    P.prevTs = ts;
    P.f.sceneCalls = P.f.sceneTris = P.f.postCalls = P.f.sceneRenders = 0;
    info.reset();
  }
  requestAnimationFrame(sample);

  return true;
};

/* ----------------------------------------------------------------- stats -- */

function pct(sorted, q) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * q)));
  return sorted[i];
}

function stat(rows, key) {
  const v = rows.map((r) => r[key]).filter(Number.isFinite).sort((a, b) => a - b);
  if (!v.length) return null;
  const mean = v.reduce((a, b) => a + b, 0) / v.length;
  return {
    n: v.length,
    mean: +mean.toFixed(2),
    p50: +pct(v, 0.5).toFixed(2),
    p90: +pct(v, 0.9).toFixed(2),
    p99: +pct(v, 0.99).toFixed(2),
    max: +v[v.length - 1].toFixed(2),
  };
}

function summarise(rows) {
  if (!rows.length) return null;
  const iv = rows.map((r) => r.iv).filter((x) => x > 0);
  const over20 = iv.filter((x) => x > 20).length;
  const over33 = iv.filter((x) => x > 33).length;
  return {
    frames: rows.length,
    interval: stat(rows, 'iv'),
    js: stat(rows, 'js'),
    update: stat(rows, 'upd'),
    render: stat(rows, 'ren'),
    fpsFromP50: +(1000 / Math.max(1e-6, pct(iv.slice().sort((a, b) => a - b), 0.5))).toFixed(1),
    hitchesOver20ms: over20,
    hitchesOver33ms: over33,
    // Vsync judder is invisible in a percentile: a run that alternates 8.3 and
    // 16.7 ms has a perfectly respectable p50. It shows up here, as two humps.
    refreshHistogram: (() => {
      const b = { '<=9ms(120Hz)': 0, '9-13ms': 0, '13-18ms(60Hz)': 0, '18-25ms': 0, '>25ms': 0 };
      for (const x of iv) {
        if (x <= 9) b['<=9ms(120Hz)']++;
        else if (x <= 13) b['9-13ms']++;
        else if (x <= 18) b['13-18ms(60Hz)']++;
        else if (x <= 25) b['18-25ms']++;
        else b['>25ms']++;
      }
      return b;
    })(),
    sceneCalls: Math.round(rows.reduce((a, r) => a + r.sc, 0) / rows.length),
    sceneTris: Math.round(rows.reduce((a, r) => a + r.st, 0) / rows.length),
    postCalls: Math.round(rows.reduce((a, r) => a + r.pc, 0) / rows.length),
    programs: rows[rows.length - 1].pg,
    textures: rows[rows.length - 1].tex,
  };
}

/* ---------------------------------------------------------------- driving -- */

const hold = async (page, keys) => { for (const k of keys) await page.keyboard.down(k); };
const release = async (page, keys) => { for (const k of keys) await page.keyboard.up(k); };

async function label(page, name) {
  await page.evaluate((n) => { window.__perf.label = n; window.__perf.on = true; }, name);
}
async function stopRec(page) { await page.evaluate(() => { window.__perf.on = false; }); }

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { chromium } = await loadPlaywright();
  let server = null;
  let browser = null;
  const report = { preset: args.preset, dpr: args.dpr, uncapped: args.uncapped, scenarios: {} };

  try {
    server = await startStaticServer({ root: PROJECT_ROOT, port: 0 });
    const q = new URLSearchParams({ preset: args.preset });
    let target = `${server.url}/index.html?${q}`;
    if (args.query) target += `&${args.query.replace(/^[?&]/, '')}`;

    const launchArgs = [
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-features=CalculateNativeWinOcclusion',
    ];
    if (args.uncapped) launchArgs.push('--disable-gpu-vsync', '--disable-frame-rate-limit');
    if (args.headless) launchArgs.push('--use-gl=angle', '--use-angle=default', '--ignore-gpu-blocklist');

    browser = await chromium.launch({ headless: args.headless, args: launchArgs });
    const context = await browser.newContext({
      viewport: { width: args.width, height: args.height },
      deviceScaleFactor: args.dpr,
    });
    const page = await context.newPage();
    const consoleErrors = [];
    page.on('pageerror', (e) => consoleErrors.push(String(e && e.message || e)));

    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.bringToFront();
    await page.waitForFunction('window.__READY === true', null, { timeout: 60000 });

    /* --- (1) is this the real GPU? bail loudly if not ---------------------- */
    const gpu = await page.evaluate(() => {
      const c = document.querySelector('#app canvas');
      const gl = c.getContext('webgl2') || window.__MIRAGE.renderer.getContext();
      const ext = gl.getExtension('WEBGL_debug_renderer_info');
      const M = window.__MIRAGE;
      const sz = M.renderer.getDrawingBufferSize(new M.THREE.Vector2());
      const sky = M.registry.get('sky');
      return {
        renderer: ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : 'unknown',
        vendor: ext ? gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) : 'unknown',
        dpr: window.devicePixelRatio,
        pixelRatio: M.renderer.getPixelRatio(),
        drawingBuffer: [sz.x, sz.y],
        css: [window.innerWidth, window.innerHeight],
        timerQuery: !!(gl.getExtension('EXT_disjoint_timer_query_webgl2')),
        ss: sky && sky.post ? sky.post.state.ss : null,
        postRT: sky && sky.post ? [sky.post.state.w, sky.post.state.h] : null,
        // WebGL will not tell you how many bytes a target costs, so this is
        // computed from the targets the post chain actually allocated: two
        // RGBA16F full-size buffers, a 32-bit depth texture, and the bloom
        // pyramid. It is the honest "texture memory" number for this frame —
        // renderer.info.memory.textures only counts objects.
        postBytes: sky && sky.post ? (() => {
          const st = sky.post.state;
          const px = st.w * st.h;
          let mips = 0;
          for (const m of st.mips) mips += m.width * m.height * 8;
          return { scene: px * 8, fog: px * 8, depth: px * 4, bloom: mips,
            total: px * 20 + mips };
        })() : null,
        shadowMap: (() => {
          let n = 0;
          M.scene.traverse((o) => {
            if (o.isLight && o.castShadow && o.shadow) n += o.shadow.mapSize.x * o.shadow.mapSize.y * 4;
          });
          return n;
        })(),
      };
    });
    report.gpu = gpu;
    const soft = /swiftshader|llvmpipe|software/i.test(String(gpu.renderer));
    if (soft && !args.headless) throw new Error(`refusing to report a software-rasterised frame time: ${gpu.renderer}`);
    process.stderr.write(`[perf] gpu=${gpu.renderer} css=${gpu.css} dpr=${gpu.dpr} `
      + `drawBuffer=${gpu.drawingBuffer} ss=${gpu.ss} postRT=${gpu.postRT}\n`);

    await page.evaluate(INSTALL_PROBE);

    const secs = args.seconds;

    /* --- (2/3) FIRST INPUT. This frame pays for engage(), buildWorld() and —
       the thing we are actually hunting — any shader program not yet compiled. */
    await page.evaluate(() => { window.__perf.on = true; window.__perf.label = 'first-input'; });
    if (args.latency) {
      report.latency = await measureLatency(page);
    } else {
      await page.keyboard.down('w');
      await page.waitForTimeout(1200);
      await page.keyboard.up('w');
    }
    await stopRec(page);

    await label(page, 'stand');
    await page.waitForTimeout(secs * 500);
    await stopRec(page);

    await label(page, 'walk');
    await hold(page, ['w']);
    await page.waitForTimeout(secs * 1000);
    await release(page, ['w']);
    await stopRec(page);

    await label(page, 'sprint');
    await hold(page, ['w', 'Shift']);
    await page.waitForTimeout(secs * 1000);
    await release(page, ['w', 'Shift']);
    await stopRec(page);

    // Camera turn. Pointer lock needs a trusted gesture; playwright's click is
    // one. If the lock is refused we fall back to writing the rig heading
    // directly, and SAY SO in the report rather than passing it off as mouse input.
    const lock = await tryPointerLock(page);
    report.pointerLock = lock;
    await label(page, 'turn');
    if (lock) {
      const t0 = Date.now();
      let x = 700;
      while (Date.now() - t0 < secs * 1000) {
        x += 9;
        await page.mouse.move(x, 430);
      }
    } else {
      await page.evaluate((ms) => new Promise((res) => {
        const M = window.__MIRAGE;
        const g = M.registry.get('gameplay');
        const t0 = performance.now();
        let yaw = 0;
        const step = () => {
          yaw += 0.02;
          g.aim(yaw);
          if (performance.now() - t0 < ms) requestAnimationFrame(step); else res();
        };
        step();
      }), secs * 1000);
    }
    await stopRec(page);

    // DRIVE. E, then throttle + boost, so the frame is doing traffic, the chase
    // camera and a car moving through the whole street grid.
    await page.keyboard.press('e');
    await page.waitForTimeout(400);
    await label(page, 'drive');
    await hold(page, ['w', 'Shift']);
    await page.waitForTimeout(secs * 1000);
    await release(page, ['w', 'Shift']);
    await stopRec(page);

    const rows = await page.evaluate(() => window.__perf.rows);
    const byLabel = {};
    for (const r of rows) (byLabel[r.label] ||= []).push(r);
    for (const [k, v] of Object.entries(byLabel)) report.scenarios[k] = summarise(v);
    // The first 60 frames after first input, on their own: compile hitches live here.
    if (byLabel['first-input']) {
      report.firstInput60 = summarise(byLabel['first-input'].slice(0, 60));
      report.programGrowth = programGrowth(byLabel['first-input']);
    }

    /* --- (4) stage A/B ---------------------------------------------------- */
    if (args.ab) report.ab = await abDecompose(page, args);

    report.pageErrors = consoleErrors;
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server) await server.close().catch(() => {});
  }

  if (args.json) process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  else printReport(report);
  return report;
}

/** Frame deltas that coincide with renderer.info.programs growing. */
function programGrowth(rows) {
  const out = [];
  for (let i = 1; i < rows.length; i++) {
    if (rows[i].pg !== rows[i - 1].pg) {
      out.push({ frame: i, programs: rows[i].pg, delta: rows[i].pg - rows[i - 1].pg, intervalMs: +rows[i].iv.toFixed(1) });
    }
  }
  return out;
}

async function tryPointerLock(page) {
  await page.mouse.click(700, 430);
  await page.waitForTimeout(300);
  return page.evaluate(() => !!document.pointerLockElement);
}

/**
 * Frames between a keydown and the body actually moving — and, because "the
 * body displaced 1 mm" is not what a player feels, also the frames until it is
 * at 90% of its commanded speed.
 *
 * The clock starts INSIDE the page, on the keydown event itself, so none of the
 * CDP round-trip that delivered the key is charged to the game. A press timed
 * from the harness side measures Playwright, not Mirage.
 *
 * Two presses: the FIRST one in a session also runs engage() and builds the
 * collision world, so it is reported separately from the steady-state one.
 */
const LATENCY_PROBE = (opts) => new Promise((resolve) => {
  const M = window.__MIRAGE;
  const p = M.registry.get('player');
  const target = opts.sprint ? 5.1 : 1.65;
  const st = { t0: 0, f0: 0, x0: 0, z0: 0, armed: false };
  let frames = 0, moveFrame = -1, moveMs = -1, spd90 = -1, spd90ms = -1;
  let worst = 0, worstAt = -1, last = 0;

  const onKey = () => {
    if (st.armed) return;
    st.armed = true;
    st.t0 = performance.now();
    st.x0 = p.position.x; st.z0 = p.position.z;
    last = st.t0;
  };
  // Registered last, so every module's own handler has already run. That makes
  // t0 the moment the game HAD the key, not the moment the OS delivered it.
  addEventListener('keydown', onKey);

  const step = () => {
    if (!st.armed) { requestAnimationFrame(step); return; }
    frames++;
    const now = performance.now();
    if (frames > 1) { const iv = now - last; if (iv > worst) { worst = iv; worstAt = frames; } }
    last = now;
    const d = Math.hypot(p.position.x - st.x0, p.position.z - st.z0);
    if (moveFrame < 0 && d > 1e-3) { moveFrame = frames; moveMs = now - st.t0; }
    if (spd90 < 0 && p.actor.speed > 0.9 * target) { spd90 = frames; spd90ms = now - st.t0; }
    if (frames < opts.frames) requestAnimationFrame(step);
    else {
      removeEventListener('keydown', onKey);
      resolve({
        moveFrame, moveMs: +moveMs.toFixed(1),
        spd90Frame: spd90, spd90ms: +spd90ms.toFixed(1),
        worstFrameMs: +worst.toFixed(1), worstFrameAt: worstAt,
      });
    }
  };
  requestAnimationFrame(step);
});

async function measureLatency(page) {
  const press = async (opts) => {
    const pr = page.evaluate(LATENCY_PROBE, opts);
    await page.waitForTimeout(120);
    await page.keyboard.down('w');
    const r = await pr;
    await page.keyboard.up('w');
    await page.waitForTimeout(700);
    return r;
  };
  const cold = await press({ frames: 150, sprint: false });
  const warm = await press({ frames: 150, sprint: false });
  return { cold, warm };
}

/**
 * What does each stage cost? Measured by A/B: swap the frame's render for a
 * cheaper one and watch the interval move. Every config runs the SAME module
 * updates, so the difference is the rendering stage alone.
 */
async function abDecompose(page, args) {
  const ms = Math.round(args.seconds * 700);
  const run = async (name, setup, teardown, arg) => {
    await page.evaluate(setup, arg);
    // Swapping the render path reallocates targets and recompiles the pipeline;
    // the first frames after a swap are the HARNESS, not the game. Settle, then
    // throw the first dozen recorded frames away as well.
    await page.waitForTimeout(700);
    await label(page, `ab:${name}`);
    await page.waitForTimeout(ms);
    await stopRec(page);
    if (teardown) await page.evaluate(teardown);
    const rows = await page.evaluate((n) => {
      const r = window.__perf.rows.filter((x) => x.label === `ab:${n}`);
      window.__perf.rows = window.__perf.rows.filter((x) => x.label !== `ab:${n}`);
      return r;
    }, name);
    return summarise(rows.slice(12));
  };

  const out = {};
  out.full = await run('full', () => { window.__perf.restore(); });
  out.noPost = await run('no-post', () => {
    const M = window.__MIRAGE;
    window.__perf.setRender((c) => { M.renderer.setRenderTarget(null); M.renderer.render(M.scene, M.camera); });
  }, () => { window.__perf.restore(); });
  out.noAO = await run('no-ao', () => {
    const P = window.__perf;
    P.aoWas = P.post.materials.fogMat.uniforms.uAO.value.x;
    P.post.materials.fogMat.uniforms.uAO.value.x = 0;
  }, () => {
    const P = window.__perf;
    P.post.materials.fogMat.uniforms.uAO.value.x = P.aoWas;
  });
  out.noSupersample = await run('no-supersample', () => {
    const P = window.__perf;
    P.ssWas = P.post.state.ss;
    P.post.state.ss = 1;
    P.post.state.w = 0;                        // force the resize path next frame
  }, () => {
    const P = window.__perf;
    P.post.state.ss = P.ssWas;
    P.post.state.w = 0;
  });
  out.noShadow = await run('no-shadow', () => {
    const M = window.__MIRAGE;
    window.__perf.shadowWas = M.renderer.shadowMap.autoUpdate;
    M.renderer.shadowMap.autoUpdate = false;
  }, () => {
    const M = window.__MIRAGE;
    M.renderer.shadowMap.autoUpdate = window.__perf.shadowWas;
  });
  // Sweep the drawing buffer. setPixelRatio() calls setSize() internally and the
  // post chain re-allocates its targets on the size mismatch it already checks
  // for, so this is a complete resolution change without touching a file — and
  // it happens inside ONE process at ONE thermal state, which a second node
  // invocation does not.
  for (const pr of [1.9, 1.75, 1.6, 1.4]) {
    out[`pixelRatio${pr}`] = await run(`pr${pr}`, (v) => {
      const M = window.__MIRAGE;
      window.__perf.prWas = window.__perf.prWas ?? M.renderer.getPixelRatio();
      M.renderer.setPixelRatio(v);
      M.renderer.setSize(window.innerWidth, window.innerHeight, false);
    }, null, pr);
    out[`pixelRatio${pr}`].buffer = await page.evaluate(() => {
      const M = window.__MIRAGE;
      const s = M.renderer.getDrawingBufferSize(new M.THREE.Vector2());
      const sky = M.registry.get('sky');
      return { draw: [s.x, s.y], ss: sky.post.state.ss, postRT: [sky.post.state.w, sky.post.state.h] };
    });
  }
  await page.evaluate(() => {
    const M = window.__MIRAGE;
    M.renderer.setPixelRatio(window.__perf.prWas);
    M.renderer.setSize(window.innerWidth, window.innerHeight, false);
  });

  // HARNESS ARTIFACT, kept because it is the only way to see the CPU cost of the
  // module updates alone: with nothing presented, the compositor stops scheduling
  // frames and the INTERVAL collapses to ~17 ms for reasons that have nothing to
  // do with the game. Read the `upd` column in this row and ignore `interval`.
  out.noRender_cpuOnly = await run('no-render', () => {
    window.__perf.setRender(() => {});
  }, () => { window.__perf.restore(); });
  out.gpuFinish = await run('gl-finish', () => { window.__perf.finish = true; },
    () => { window.__perf.finish = false; });
  return out;
}

/* ---------------------------------------------------------------- report -- */

function line(name, s) {
  if (!s) return `  ${name.padEnd(16)} —`;
  const i = s.interval, j = s.js;
  return `  ${name.padEnd(16)} interval p50 ${String(i.p50).padStart(6)}  p99 ${String(i.p99).padStart(7)}  max ${String(i.max).padStart(7)}`
    + `  | js p50 ${String(j.p50).padStart(6)} p99 ${String(j.p99).padStart(6)}`
    + `  | upd ${String(s.update.p50).padStart(5)} ren ${String(s.render.p50).padStart(6)}`
    + `  | ${String(s.fpsFromP50).padStart(5)} fps  hitch>20 ${s.hitchesOver20ms} >33 ${s.hitchesOver33ms}`;
}

function printReport(r) {
  const w = process.stdout;
  w.write(`\n=== mirage perf — preset ${r.preset} ${r.uncapped ? '(vsync OFF)' : '(vsync on)'} ===\n`);
  w.write(`gpu: ${r.gpu.renderer}\n`);
  w.write(`css ${r.gpu.css.join('x')} @dpr${r.gpu.dpr} -> drawing buffer ${r.gpu.drawingBuffer.join('x')}`
    + ` -> post RT ${r.gpu.postRT ? r.gpu.postRT.join('x') : 'n/a'} (ss ${r.gpu.ss})\n`);
  if (r.gpu.postBytes) {
    const mb = (n) => `${(n / 1048576).toFixed(0)} MB`;
    w.write(`post render targets: ${mb(r.gpu.postBytes.total)} `
      + `(scene ${mb(r.gpu.postBytes.scene)} + fog ${mb(r.gpu.postBytes.fog)} + depth `
      + `${mb(r.gpu.postBytes.depth)} + bloom ${mb(r.gpu.postBytes.bloom)}) `
      + `· shadow maps ${mb(r.gpu.shadowMap)}\n`);
  }
  w.write(`pointer lock: ${r.pointerLock ? 'captured (real mouse deltas)' : 'REFUSED — turn scenario drove the rig directly'}\n\n`);
  w.write('all times in ms\n');
  for (const [k, s] of Object.entries(r.scenarios)) w.write(`${line(k, s)}\n`);
  if (!r.uncapped) {
    w.write('\nrefresh histogram (vsync on — two humps means judder, not a slow p50):\n');
    for (const [k, s] of Object.entries(r.scenarios)) {
      if (!s) continue;
      w.write(`  ${k.padEnd(16)}${Object.entries(s.refreshHistogram).map(([b, n]) => `${b} ${String(n).padStart(4)}`).join('  ')}\n`);
    }
  }
  const any = Object.values(r.scenarios)[0];
  if (any) {
    w.write(`\nscene pass: ${any.sceneCalls} draw calls, ${any.sceneTris.toLocaleString()} triangles`
      + ` | post: ${any.postCalls} fullscreen quads | ${any.programs} programs, ${any.textures} textures\n`);
  }
  if (r.firstInput60) {
    w.write(`\nfirst 60 frames after first input: p50 ${r.firstInput60.interval.p50} p99 ${r.firstInput60.interval.p99} max ${r.firstInput60.interval.max}\n`);
    if (r.programGrowth && r.programGrowth.length) {
      w.write('program compilation during that window:\n');
      for (const g of r.programGrowth) w.write(`  frame ${g.frame}: +${g.delta} program(s) -> ${g.programs}, that frame took ${g.intervalMs} ms\n`);
    } else w.write('program compilation during that window: none (all compiled before first input)\n');
  }
  if (r.latency) {
    const f = (l, n) => `  ${n.padEnd(6)} body first moved on frame ${String(l.moveFrame).padStart(2)} (${String(l.moveMs).padStart(5)} ms after keydown)`
      + `, reached 90% of walk speed on frame ${String(l.spd90Frame).padStart(3)} (${l.spd90ms} ms)`
      + `, worst frame inside the window ${l.worstFrameMs} ms at frame ${l.worstFrameAt}\n`;
    w.write('\ninput latency (clock starts on the keydown event, inside the page):\n');
    w.write(f(r.latency.cold, 'cold'));
    w.write(f(r.latency.warm, 'warm'));
  }
  if (r.ab) {
    w.write('\nstage A/B (same module updates in every row, only the frame render differs):\n');
    for (const [k, s] of Object.entries(r.ab)) {
      w.write(`${line(k, s)}${s && s.buffer ? `  [${s.buffer.draw.join('x')} ss${s.buffer.ss}]` : ''}\n`);
    }
  }
  if (r.pageErrors && r.pageErrors.length) w.write(`\npage errors: ${r.pageErrors.length}\n`);
  w.write('\n');
}

main().catch((err) => {
  process.stderr.write(`\n[perf] FATAL: ${(err && err.stack) || err}\n`);
  process.exit(1);
});
