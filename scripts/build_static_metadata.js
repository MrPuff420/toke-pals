#!/usr/bin/env node
/**
 * Write static ARC-3 metadata files into docs/m/<id>.json for GitHub Pages.
 * The same bytes are hashed on chain at mint time, so the public site must
 * serve these files unchanged.
 *
 * Usage:
 *   node scripts/build_static_metadata.js
 *   PUBLIC_BASE_URL=https://example.com node scripts/build_static_metadata.js
 */
import fs from 'node:fs';
import path from 'node:path';
import { Collection } from '../server/collection.js';
import { ROOT } from '../server/config.js';

const baseUrl = (process.env.PUBLIC_BASE_URL || 'https://mrpuff420.github.io/toke-pals').replace(/\/+$/, '');
const outDir = path.join(ROOT, 'docs', 'm');
const collection = new Collection();

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

for (let id = 1; id <= collection.total; id += 1) {
  const { bytes, url } = collection.metadataForMint(id, baseUrl);
  fs.writeFileSync(path.join(outDir, `${id}.json`), bytes);
  if (id === 1) console.log(`metadata URL: ${url}`);
}
console.log(`wrote ${collection.total} metadata files to ${outDir} for ${baseUrl}`);
