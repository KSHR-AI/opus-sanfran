/**
 * Minimal dependency-free static file server for the project root.
 *
 * Two things matter here:
 *  1. It listens on port 0 (OS-assigned) unless told otherwise, so any number of
 *     agents can run screenshots concurrently without fighting over a port.
 *  2. A request for a DIRECTORY returns an HTML autoindex with <a href> links.
 *     src/main.js discovers modules by parsing that autoindex, which is what
 *     keeps `src/modules/` free of a shared manifest file that parallel builders
 *     would have to edit. `python3 -m http.server` and `npx serve` also emit
 *     autoindexes, so the game runs under those too.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT_ROOT = path.resolve(__dirname, '..');

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.glsl': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
};

function escapeHtml(s) {
  return s.replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
}

async function autoindex(dirAbs, urlPath) {
  const entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  entries.sort((a, b) => a.name.localeCompare(b.name));
  const rows = entries.map((e) => {
    const name = e.name + (e.isDirectory() ? '/' : '');
    return `<li><a href="${escapeHtml(encodeURIComponent(e.name))}${e.isDirectory() ? '/' : ''}">${escapeHtml(name)}</a></li>`;
  }).join('\n');
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><title>Index of ${escapeHtml(urlPath)}</title></head>` +
    `<body><h1>Index of ${escapeHtml(urlPath)}</h1><ul>\n${rows}\n</ul></body></html>`;
}

/**
 * @param {{ root?: string, port?: number, host?: string, autoindex?: boolean }} opts
 * @returns {Promise<{ port:number, url:string, server:import('node:http').Server, close:()=>Promise<void> }>}
 */
export function startStaticServer(opts = {}) {
  const root = path.resolve(opts.root || PROJECT_ROOT);
  const host = opts.host || '127.0.0.1';
  const port = opts.port ?? 0; // 0 => ephemeral, concurrency-safe

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, `http://${host}`);
      const rel = decodeURIComponent(url.pathname);

      // Resolve and hard-refuse anything that escapes the root.
      let abs = path.resolve(root, '.' + rel);
      if (abs !== root && !abs.startsWith(root + path.sep)) {
        res.writeHead(403, { 'content-type': 'text/plain' });
        res.end('403 forbidden');
        return;
      }

      let stat = null;
      try { stat = await fsp.stat(abs); } catch { /* 404 below */ }

      if (stat && stat.isDirectory()) {
        const indexFile = path.join(abs, 'index.html');
        if (fs.existsSync(indexFile)) {
          abs = indexFile;
          stat = await fsp.stat(abs);
        } else if (opts.autoindex === false) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
          res.end(`404 directory listing disabled: ${url.pathname}`);
          return;
        } else {
          const body = await autoindex(abs, url.pathname);
          res.writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(body);
          return;
        }
      }

      if (!stat || !stat.isFile()) {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end(`404 not found: ${url.pathname}`);
        return;
      }

      res.writeHead(200, {
        'content-type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream',
        'content-length': stat.size,
        'cache-control': 'no-store',
        // three.js post-processing / any future SharedArrayBuffer use stays open.
        'access-control-allow-origin': '*',
      });
      fs.createReadStream(abs).pipe(res);
    } catch (err) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`500 ${err && err.stack || err}`);
    }
  });

  return new Promise((resolve, reject) => {
    server.on('error', reject);
    server.listen(port, host, () => {
      const assigned = server.address().port;
      resolve({
        port: assigned,
        url: `http://${host}:${assigned}`,
        server,
        close: () => new Promise((done) => server.close(() => done())),
      });
    });
  });
}
