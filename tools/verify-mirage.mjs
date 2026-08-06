#!/usr/bin/env node

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startStaticServer } from './static-server.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const dist = path.join(root, 'dist');
const playwrightPath = path.join(here, 'node_modules', 'playwright', 'index.js');
const imported = await import(`file://${playwrightPath}`);
const { chromium } = imported.chromium ? imported : imported.default;

const server = await startStaticServer({ root: dist, port: 0, autoindex: false });
let browser;

try {
  browser = await chromium.launch({
    headless: true,
    args: [
      '--use-gl=angle',
      '--use-angle=default',
      '--enable-unsafe-swiftshader',
      '--ignore-gpu-blocklist',
      '--disable-dev-shm-usage',
    ],
  });
  const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
  const outsideRequests = [];
  page.on('request', (request) => {
    if (!request.url().startsWith(server.url)) outsideRequests.push(request.url());
  });

  // The benchmark embeds the game in an opaque-origin sandbox. Make persistent
  // storage unavailable here to prove that best-time persistence is optional.
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() { throw new DOMException('Storage disabled for verification', 'SecurityError'); },
    });
  });

  const response = await page.goto(`${server.url}/?embed=mirage`, {
    waitUntil: 'domcontentloaded',
    timeout: 45_000,
  });
  if (!response?.ok()) throw new Error(`index returned HTTP ${response?.status()}`);
  await page.waitForFunction(() => window.__READY === true, null, { timeout: 45_000 });

  const result = await page.evaluate(() => ({
    canvas: Boolean(document.querySelector('#app canvas')),
    errors: window.__ERRORS || [],
    modules: window.__MIRAGE?.registry.modules || [],
  }));
  if (!result.canvas) throw new Error('renderer did not attach a canvas');
  if (result.errors.length) throw new Error(`runtime errors: ${JSON.stringify(result.errors)}`);
  if (result.modules.length !== 9 || result.modules.some((module) => !module.ok)) {
    throw new Error(`module load failure: ${JSON.stringify(result.modules)}`);
  }
  if (outsideRequests.length) {
    throw new Error(`artifact requested external resources: ${outsideRequests.join(', ')}`);
  }

  const cover = await page.request.get(`${server.url}/assets/cover.png`);
  if (!cover.ok() || cover.headers()['content-type'] !== 'image/png') {
    throw new Error(`cover response invalid: HTTP ${cover.status()} ${cover.headers()['content-type']}`);
  }

  process.stdout.write(
    `Verified static build: ${result.modules.length}/9 modules, no external requests, storage optional\n`,
  );
} finally {
  await browser?.close();
  await server.close();
}
