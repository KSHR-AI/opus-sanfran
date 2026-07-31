#!/usr/bin/env node
/**
 * tools/light.mjs — the light-quality probe. One line per image.
 *
 *   node tools/light.mjs shots/final/onfoot-day.png reference/gtav/01-*.webp
 *
 * `tools/regions.mjs` answers "what colour is this patch". This answers the
 * question that patch sampling keeps getting wrong: **is the light itself
 * right**, without having to find two patches of the same material in two
 * different cities.
 *
 * It drops sky pixels (B > R+45 and B > 110 — sky is the one thing whose
 * brightness says nothing about how surfaces are being lit), then reports:
 *
 *   p20 / p50 / p98   luminance percentiles of the lit world
 *   top2%L, R-B       mean luminance and warm/cool cast of the brightest 2% —
 *                     i.e. what the KEY light does to a surface. GTA V's midday
 *                     plate 01 sits at 245 / +29: bright and warm. A render lit
 *                     mostly by blue sky fill lands near R-B 0 no matter how
 *                     high its exposure is, which is the failure this catches.
 *   bottom20%L        the fill floor.
 *   key:fill          top2%L / bottom20%L — the dynamic range of the frame.
 *
 * Numbers are sRGB 0..255 as displayed, not linear: they are what a critic
 * comparing two PNGs actually sees.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const files = process.argv.slice(2);
if (!files.length) {
  process.stderr.write('usage: node tools/light.mjs <image> [image ...]\n');
  process.exit(1);
}
const dataUrl = (p) => {
  const b = fs.readFileSync(path.resolve(p));
  const e = path.extname(p).slice(1).toLowerCase();
  const m = e === 'webp' ? 'image/webp' : (e === 'jpg' || e === 'jpeg') ? 'image/jpeg' : 'image/png';
  return `data:${m};base64,${b.toString('base64')}`;
};

const browser = await chromium.launch();
const page = await browser.newPage();
const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);
process.stdout.write(pad('image', 36) + ['sky%', 'p20', 'p50', 'p98', 'top2%L', 'R-B', 'fillL', 'key:fill'].map((h) => padl(h, 9)).join('') + '\n');

for (const f of files) {
  const r = await page.evaluate(async (u) => {
    const im = new Image(); im.src = u; await im.decode();
    const c = document.createElement('canvas');
    c.width = im.naturalWidth; c.height = im.naturalHeight;
    const g = c.getContext('2d', { willReadFrequently: true });
    g.drawImage(im, 0, 0);
    const d = g.getImageData(0, 0, c.width, c.height).data;
    const px = [];
    for (let i = 0; i < d.length; i += 4) {
      const R = d[i], G = d[i + 1], B = d[i + 2];
      if (B > R + 45 && B > 110) continue;                 // sky
      px.push({ L: 0.2126 * R + 0.7152 * G + 0.0722 * B, rb: R - B });
    }
    if (!px.length) return null;
    px.sort((a, b) => a.L - b.L);
    const q = (p) => px[Math.min(px.length - 1, Math.floor(px.length * p))].L;
    const top = px.slice(Math.floor(px.length * 0.98));
    const bot = px.slice(0, Math.max(1, Math.floor(px.length * 0.20)));
    const mean = (a, k) => a.reduce((s, v) => s + v[k], 0) / a.length;
    return {
      skyPct: 100 * (1 - px.length / (d.length / 4)),
      p20: q(0.20), p50: q(0.50), p98: q(0.98),
      topL: mean(top, 'L'), topRB: mean(top, 'rb'), botL: mean(bot, 'L'),
    };
  }, dataUrl(f));
  if (!r) { process.stdout.write(`${pad(f.replace(/.*\//, ''), 36)}  (no non-sky pixels)\n`); continue; }
  process.stdout.write(pad(f.replace(/.*\//, ''), 36)
    + [r.skyPct, r.p20, r.p50, r.p98, r.topL, r.topRB, r.botL, r.topL / r.botL]
      .map((v) => padl(v.toFixed(1), 9)).join('') + '\n');
}
await browser.close();
