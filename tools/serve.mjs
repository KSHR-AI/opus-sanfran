#!/usr/bin/env node
/**
 * tools/serve.mjs — human dev server. `node tools/serve.mjs [--port 5173]`
 * Same static server the screenshot harness uses, on a stable port so you can
 * keep a browser tab open. Any plain static server works too (the game has no
 * build step); this one just guarantees the src/modules/ autoindex.
 */
import { startStaticServer, PROJECT_ROOT } from './static-server.mjs';

const argv = process.argv.slice(2);
const pIdx = argv.indexOf('--port');
const port = pIdx >= 0 ? Number(argv[pIdx + 1]) : 5173;

const s = await startStaticServer({ root: PROJECT_ROOT, port });
process.stdout.write(
  `serving ${PROJECT_ROOT}\n  ${s.url}/index.html?preset=onfoot-day\n` +
  `  presets: onfoot-day | chase-day | dusk | overcast-combat\n`,
);
