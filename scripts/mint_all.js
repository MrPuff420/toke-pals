#!/usr/bin/env node
/**
 * Mint all 420 Toke Pals to the treasury wallet, up front, so every pal is
 * ready to sell. Resumable: run it again after a stop and it only mints the
 * tokens that do not have an ASA yet.
 *
 * Usage:
 *   node scripts/mint_all.js --dry-run     show the plan, send nothing
 *   node scripts/mint_all.js --limit=2     mint the next 2 pals (small test)
 *   node scripts/mint_all.js               mint every remaining pal
 *
 * Needs PUBLIC_BASE_URL (the public origin stored in each ASA) and
 * TREASURY_MNEMONIC (the treasury wallet's 25-word phrase).
 */
import fs from 'node:fs';
import path from 'node:path';
import { buildRuntime } from '../server/index.js';
import { getAccountSummary } from '../server/algorand.js';
import { ROOT } from '../server/config.js';
import { ATOMIC_PER_ASSET, MAX_GROUP, mintCollection, missingTokens } from '../server/mint_all.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const limitArg = args.find((arg) => arg.startsWith('--limit='));
let limit = 0;
if (limitArg) {
  limit = Number(limitArg.split('=')[1]);
  if (!Number.isInteger(limit) || limit <= 0) {
    console.error('Use --limit=N with a positive whole number, for example --limit=2.');
    process.exit(1);
  }
}
const unknown = args.filter((arg) => arg !== '--dry-run' && !arg.startsWith('--limit='));
if (unknown.length) {
  console.error(`Unknown option: ${unknown[0]}`);
  process.exit(1);
}

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const runtime = await buildRuntime();
const { config, collection, algod, store, treasury } = runtime;

function fail(message) {
  console.error(`\n${message}`);
  process.exit(1);
}

if (!treasury) {
  fail(
    "TREASURY_MNEMONIC is not set. Save the treasury wallet's 25-word recovery phrase as the " +
      'project secret TREASURY_MNEMONIC, then run this again.'
  );
}
const baseUrl = config.publicBaseUrl;
if (!baseUrl) {
  fail(
    'PUBLIC_BASE_URL is not set. Set it to the public origin of the app (for example ' +
      'https://mint.tokelandia.xyz). Each ASA stores this URL, so it must be the final address.'
  );
}
try {
  collection.assertUrlFits(collection.arc69AssetUrl(collection.total, baseUrl));
} catch (err) {
  fail(err.message);
}

const missing = missingTokens(store, collection.total);
const target = limit > 0 ? missing.slice(0, limit) : missing;
const groups = Math.ceil(target.length / MAX_GROUP);
const neededMicro = BigInt(target.length) * BigInt(ATOMIC_PER_ASSET);

console.log(`Network:  ${config.network.label} (${config.network.algodServer})`);
console.log(`Ledger:   ${store.remote ? 'online (Upstash)' : config.dataFile}`);
console.log(`Treasury: ${treasury.address}`);
console.log(`Base URL: ${baseUrl}`);
console.log(`Minted:   ${collection.total - missing.length}/${collection.total}`);
console.log(`To mint:  ${target.length} pal${target.length === 1 ? '' : 's'}${limit > 0 ? ` (--limit=${limit})` : ''}`);
if (target.length) {
  console.log(`Groups:   ${groups} (at most ${MAX_GROUP} per group)`);
  console.log(`Example:  ${collection.arc69AssetUrl(target[0], baseUrl)}`);
  console.log(
    `ALGO:     about ${(Number(neededMicro) / 1e6).toFixed(3)} ALGO stays locked (0.1 per ASA) plus 0.001 ALGO fee each`
  );
}

if (missing.length === 0) {
  console.log('\nAll 420 pals are already minted. Nothing to do.');
  process.exit(0);
}

if (!dryRun) {
  let summary;
  try {
    summary = await getAccountSummary(algod, treasury.address);
  } catch (err) {
    fail(`Could not read the treasury balance: ${err?.message || err}`);
  }
  const spendable = BigInt(summary.spendableMicroAlgos);
  if (spendable < neededMicro) {
    fail(
      `The treasury needs at least ${(Number(neededMicro) / 1e6).toFixed(3)} ALGO spendable for ` +
        `${target.length} mint${target.length === 1 ? '' : 's'} and has ` +
        `${(Number(spendable) / 1e6).toFixed(3)} ALGO spendable. ` +
        `Send ALGO (${config.network.label}) to ${treasury.address} and run this again.`
    );
  }
}

if (dryRun) {
  console.log('\nDry run only. Nothing was sent.');
  process.exit(0);
}

console.log('');
const result = await mintCollection({
  store,
  collection,
  algod,
  treasury,
  baseUrl,
  limit,
  log: (line) => console.log(`  ${line}`),
});

console.log(
  `\nMinted ${result.minted} new ASA${result.minted === 1 ? '' : 's'}. Registry: ${result.mintedCount}/${collection.total}.`
);
if (result.mintedCount < collection.total) {
  console.log('Run the same command again to mint the rest.');
} else {
  console.log('All 420 pals are minted to the treasury. Sales are open.');
}
