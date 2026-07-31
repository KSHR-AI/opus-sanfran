// Pixel sampler: node px.mjs <image> [--rect x,y,w,h] [--grid x,y,w,h,cols,rows] [--crop x,y,w,h,out.png,scale]
import { chromium } from 'playwright';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const img = path.resolve(args[0]);
const rects = [], grids = [], crops = [];
for (let i = 1; i < args.length; i++) {
  if (args[i] === '--rect') rects.push(args[++i].split(',').map(Number));
  else if (args[i] === '--grid') grids.push(args[++i].split(',').map(Number));
  else if (args[i] === '--crop') crops.push(args[++i].split(','));
}
const buf = fs.readFileSync(img);
const ext = path.extname(img).slice(1).toLowerCase();
const mime = ext === 'webp' ? 'image/webp' : (ext === 'jpg' || ext === 'jpeg') ? 'image/jpeg' : 'image/png';
const dataUrl = `data:${mime};base64,${buf.toString('base64')}`;

const browser = await chromium.launch();
const page = await browser.newPage();
const out = await page.evaluate(async ({ dataUrl, rects, grids, crops }) => {
  const im = new Image(); im.src = dataUrl; await im.decode();
  const c = document.createElement('canvas');
  c.width = im.naturalWidth; c.height = im.naturalHeight;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(im, 0, 0);
  const stat = (x, y, w, h) => {
    x = Math.max(0, Math.round(x)); y = Math.max(0, Math.round(y));
    w = Math.min(Math.round(w), c.width - x); h = Math.min(Math.round(h), c.height - y);
    if (w <= 0 || h <= 0) return null;
    const d = g.getImageData(x, y, w, h).data;
    let r = 0, gg = 0, b = 0, n = 0; const L = [];
    for (let i = 0; i < d.length; i += 4) {
      r += d[i]; gg += d[i+1]; b += d[i+2]; n++;
      L.push(0.2126*d[i] + 0.7152*d[i+1] + 0.0722*d[i+2]);
    }
    L.sort((a,b2)=>a-b2);
    const m = L.reduce((s,v)=>s+v,0)/L.length;
    return { rect:[x,y,w,h], rgb:[r/n,gg/n,b/n].map(v=>+v.toFixed(1)),
      lum:+m.toFixed(1), sd:+Math.sqrt(L.reduce((s,v)=>s+(v-m)**2,0)/L.length).toFixed(1),
      p05:+L[Math.floor(L.length*0.05)].toFixed(0), p50:+L[Math.floor(L.length*0.5)].toFixed(0), p95:+L[Math.floor(L.length*0.95)].toFixed(0) };
  };
  const res = { size:[c.width,c.height], rects: rects.map(r=>stat(...r)), grids: [], crops: [] };
  for (const [x,y,w,h,cols,rows] of grids) {
    const cells = [];
    for (let j=0;j<rows;j++) for (let i=0;i<cols;i++) {
      const s = stat(x+i*w/cols, y+j*h/rows, w/cols, h/rows);
      if (s) cells.push({ i, j, rgb:s.rgb, lum:s.lum });
    }
    const L = cells.map(v=>v.lum); const m = L.reduce((a,b2)=>a+b2,0)/L.length;
    res.grids.push({ cellMeanLum:+m.toFixed(1), cellSD:+Math.sqrt(L.reduce((a,b2)=>a+(b2-m)**2,0)/L.length).toFixed(2),
      cellMin:+Math.min(...L).toFixed(1), cellMax:+Math.max(...L).toFixed(1), cells });
  }
  for (const [x,y,w,h,out2,scale] of crops) {
    const s = Number(scale)||1;
    const c2 = document.createElement('canvas');
    c2.width = Math.round(Number(w)*s); c2.height = Math.round(Number(h)*s);
    const g2 = c2.getContext('2d'); g2.imageSmoothingEnabled = false;
    g2.drawImage(c, Number(x), Number(y), Number(w), Number(h), 0, 0, c2.width, c2.height);
    res.crops.push({ out: out2, data: c2.toDataURL('image/png') });
  }
  return res;
}, { dataUrl, rects, grids, crops });
for (const cr of out.crops) {
  fs.writeFileSync(cr.out, Buffer.from(cr.data.split(',')[1], 'base64'));
}
delete out.crops;
console.log(JSON.stringify(out, null, 1));
await browser.close();
