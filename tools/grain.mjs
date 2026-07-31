#!/usr/bin/env node
/**
 * tools/grain.mjs — surface texture energy, highlight clipping, and A/B pixel diff.
 *
 *   node tools/grain.mjs shots/final/onfoot-day.png road:60,600,300,100
 *   node tools/grain.mjs --diff shots/a.png shots/b.png
 *
 * WHY
 *   "The asphalt looks like sandpaper" and "the asphalt looks like poured
 *   concrete" are the same complaint measured from opposite sides, and neither
 *   shows up in a mean colour. `hp` is the mean |Laplacian| of luminance over
 *   the rect — per-pixel contrast, i.e. how much grain the surface carries at
 *   the scale the player sees it. GTA V's plate 01 near-field asphalt is 22.6;
 *   its mid-distance asphalt is 12.7, because real grain attenuates with
 *   distance. A render whose near and mid numbers are equal is showing you the
 *   same noise at every depth, which is the sandpaper read.
 *
 *   `clip%` is the fraction of pixels at luminance >= 250 — the honest way to
 *   say "the bloom is blowing out" about a lamp pool or a fireball.
 *
 *   `--diff` reports the fraction of differing pixels and mean |dR|+|dG|+|dB|
 *   between two same-size images. Two shots of an unchanged tree land near
 *   0.1% / 0.002; anything above that is the world actually moving.
 */
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const dataUrl = (p) => {
  const b = fs.readFileSync(path.resolve(p));
  const e = path.extname(p).slice(1).toLowerCase();
  const m = e === 'webp' ? 'image/webp' : (e === 'jpg' || e === 'jpeg') ? 'image/jpeg' : 'image/png';
  return `data:${m};base64,${b.toString('base64')}`;
};
const GRAB = `async (u) => { const im = new Image(); im.src = u; await im.decode();
  const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(im, 0, 0);
  return { w: c.width, h: c.height, d: Array.from(g.getImageData(0, 0, c.width, c.height).data) }; }`;

const browser = await chromium.launch();
const page = await browser.newPage();

if (argv[0] === '--diff') {
  const [A, B] = [dataUrl(argv[1]), dataUrl(argv[2])];
  const out = await page.evaluate(async ({ A, B, src }) => {
    const grab = eval('(' + src + ')');
    const a = await grab(A), b = await grab(B);
    if (a.w !== b.w || a.h !== b.h) return { err: `size mismatch ${a.w}x${a.h} vs ${b.w}x${b.h}` };
    let n = 0, diff = 0, sum = 0, max = 0;
    for (let i = 0; i < a.d.length; i += 4) {
      const dd = Math.abs(a.d[i] - b.d[i]) + Math.abs(a.d[i + 1] - b.d[i + 1]) + Math.abs(a.d[i + 2] - b.d[i + 2]);
      n++; if (dd) diff++; sum += dd; if (dd > max) max = dd;
    }
    return { pixelsDifferingPct: +(100 * diff / n).toFixed(3), meanDelta765: +(sum / n).toFixed(3), maxDelta765: max };
  }, { A, B, src: GRAB });
  console.log(JSON.stringify(out));
} else {
  const img = argv[0];
  const rects = argv.slice(1).map((s) => {
    const [label, r] = s.includes(':') ? [s.split(':')[0], s.split(':')[1]] : ['rect', s];
    return { label, r: r.split(',').map(Number) };
  });
  if (!img || !rects.length) {
    process.stderr.write('usage: node tools/grain.mjs <image> label:x,y,w,h ...   |   node tools/grain.mjs --diff a.png b.png\n');
    process.exit(1);
  }
  const out = await page.evaluate(async ({ u, rects, src }) => {
    const grab = eval('(' + src + ')');
    const a = await grab(u);
    const L = (x, y) => { const i = 4 * (y * a.w + x); return 0.2126 * a.d[i] + 0.7152 * a.d[i + 1] + 0.0722 * a.d[i + 2]; };
    return rects.map(({ label, r }) => {
      let [x, y, w, h] = r;
      x = Math.max(0, x); y = Math.max(0, y);
      w = Math.min(w, a.w - x); h = Math.min(h, a.h - y);
      let hp = 0, mean = 0, clip = 0, n = 0;
      for (let j = y + 1; j < y + h - 1; j++) for (let i = x + 1; i < x + w - 1; i++) {
        const v = L(i, j);
        hp += Math.abs(4 * v - L(i - 1, j) - L(i + 1, j) - L(i, j - 1) - L(i, j + 1));
        mean += v; n++; if (v >= 250) clip++;
      }
      return { label, rect: [x, y, w, h], lum: +(mean / n).toFixed(1), hp: +(hp / n).toFixed(2), clipPct: +(100 * clip / n).toFixed(2) };
    });
  }, { u: dataUrl(img), rects, src: GRAB });
  for (const o of out) {
    console.log(`${String(o.label).padEnd(22)} rect=${o.rect.join(',').padEnd(20)} lum=${String(o.lum).padStart(6)}  hp=${String(o.hp).padStart(6)}  clip%=${o.clipPct}`);
  }
}
await browser.close();
