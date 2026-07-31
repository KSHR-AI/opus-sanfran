// Compact region comparator: node _cmp.mjs <image> "<label>:x,y,w,h" ...
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const img = path.resolve(args[0]);
const specs = args.slice(1).map(s => {
  const [label, r] = s.split(':');
  return { label, rect: r.split(',').map(Number) };
});
const buf = fs.readFileSync(img);
const ext = path.extname(img).slice(1).toLowerCase();
const mime = ext === 'webp' ? 'image/webp' : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : 'image/png';
const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

const browser = await chromium.launch();
const page = await browser.newPage();
const out = await page.evaluate(async ({ dataUrl, specs }) => {
  const im = new Image(); im.src = dataUrl; await im.decode();
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(im, 0, 0);
  const res = [];
  for (const { label, rect } of specs) {
    let [x, y, w, h] = rect;
    // fractional coords (0..1) scale to image size
    if (x <= 1 && y <= 1 && w <= 1 && h <= 1) {
      x = x * c.width; y = y * c.height; w = w * c.width; h = h * c.height;
    }
    x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
    w = Math.min(Math.round(w), c.width - x); h = Math.min(Math.round(h), c.height - y);
    const d = g.getImageData(x, y, w, h).data;
    let r = 0, gg = 0, b = 0, n = 0; const L = [];
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]; gg += d[i + 1]; b += d[i + 2]; n++;
      L.push(0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2]);
    }
    r /= n; gg /= n; b /= n;
    L.sort((a, b2) => a - b2);
    const m = L.reduce((s, v) => s + v, 0) / L.length;
    const sd = Math.sqrt(L.reduce((s, v) => s + (v - m) ** 2, 0) / L.length);
    const mx = Math.max(r, gg, b), mn = Math.min(r, gg, b);
    res.push({
      label, rect: [x, y, w, h],
      R: +r.toFixed(1), G: +gg.toFixed(1), B: +b.toFixed(1),
      RmB: +(r - b).toFixed(1),
      sat: +(mx ? (mx - mn) / mx : 0).toFixed(3),
      lum: +m.toFixed(1), sd: +sd.toFixed(1),
      p05: +L[Math.floor(L.length * 0.05)].toFixed(0),
      p50: +L[Math.floor(L.length * 0.5)].toFixed(0),
      p95: +L[Math.floor(L.length * 0.95)].toFixed(0),
    });
  }
  return res;
}, { dataUrl, specs });
const pad = (s, n) => String(s).padEnd(n);
const padl = (s, n) => String(s).padStart(n);
console.log(pad('label', 22) + ['R','G','B','R-B','sat','lum','sd','p05','p50','p95'].map(h=>padl(h,7)).join(''));
for (const o of out) console.log(pad(o.label, 22) + [o.R,o.G,o.B,o.RmB,o.sat,o.lum,o.sd,o.p05,o.p50,o.p95].map(v=>padl(v,7)).join(''));
await browser.close();
