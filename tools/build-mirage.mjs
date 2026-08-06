#!/usr/bin/env node

import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'dist');

const copy = async (source, destination = source) => {
  const from = path.join(root, source);
  const to = path.join(dist, destination);
  await mkdir(path.dirname(to), { recursive: true });
  await cp(from, to, { recursive: true });
};

await rm(dist, { recursive: true, force: true });
await mkdir(dist, { recursive: true });

await copy('index.html');
await copy('src');
await copy('LICENSE');
await copy('THIRD_PARTY_NOTICES.md');

// Ship only the Three.js runtime files the game imports. The rest of the
// vendored examples tree is development material, not part of the artifact.
for (const file of [
  'vendor/three.core.js',
  'vendor/three.module.js',
  'vendor/THREE-LICENSE.txt',
  'vendor/THREE-VERSION.txt',
  'vendor/jsm/postprocessing/Pass.js',
  'vendor/jsm/utils/BufferGeometryUtils.js',
]) {
  await copy(file);
}

// Static hosts such as GitHub Pages do not expose directory listings. main.js
// already falls back to this manifest when the development autoindex is absent.
const modules = (await readdir(path.join(root, 'src/modules')))
  .filter((name) => name.endsWith('.js') && !name.startsWith('.'))
  .sort();
await writeFile(
  path.join(dist, 'src/modules/index.json'),
  `${JSON.stringify(modules, null, 2)}\n`,
);

await copy('shots/final/chase-day.png', 'assets/cover.png');

process.stdout.write(`Built ${modules.length} modules in ${path.relative(root, dist)}/\n`);
