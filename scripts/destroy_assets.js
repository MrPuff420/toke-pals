#!/usr/bin/env node
/**
 * Destroy a Toke Pal ASA that the treasury still holds and that was minted
 * wrong (wrong URL, wrong metadata, wrong reserve). Destroying an ASA frees
 * its 0.1 ALGO min balance and lets `node scripts/mint_all.js` mint that pal
 * again.
 *
 * Only an asset created by the connected treasury can be destroyed. The
 * treasury must also be its manager and hold every unit, so sold pals and
 * assets from another creator are refused.
 *
 * Usage:
 *   node scripts/destroy_assets.js --token=17 --dry-run   show the plan, send nothing
 *   node scripts/destroy_assets.js --token=17             destroy the ASA for pal #017
 *   node scripts/destroy_assets.js --asset=781851722      destroy by ASA id
 *
 * Needs TREASURY_MNEMONIC (the treasury wallet's 25-word phrase).
 */
import fs from 'node:fs';
import path from 'node:path';
import algosdk from 'algosdk';
import { buildRuntime } from '../server/index.js';
import { buildAssetDestroyTxn, friendlyNodeError, getAccountAssetBalance, getAssetInfo } from '../server/algorand.js';
import { ROOT } from '../server/config.js';

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const targets = [];
for (const arg of args) {
  if (arg === '--dry-run') continue;
  const match = /^--(token|asset)=(.+)$/.exec(arg);
  if (!match) {
    console.error(`Unknown option: ${arg}`);
    console.error('Use --token=N, --asset=ID and optional --dry-run.');
    process.exit(1);
  }
  if (match[1] === 'token') {
    const token = Number(match[2]);
    if (!Number.isInteger(token) || token < 1 || token > 420) {
      console.error(`Token must be a whole number from 1 to 420 (got "${match[2]}").`);
      process.exit(1);
    }
    targets.push({ token });
  } else {
    if (!/^\d+$/.test(match[2])) {
      console.error(`Asset id must be a whole number (got "${match[2]}").`);
      process.exit(1);
    }
    targets.push({ assetId: match[2] });
  }
}
if (targets.length === 0) {
  console.error('Name at least one asset: --token=N or --asset=ID.');
  process.exit(1);
}

const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  process.loadEnvFile(envFile);
}

const runtime = await buildRuntime();
const { config, algod, store, treasury } = runtime;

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

console.log(`Network:  ${config.network.label} (${config.network.algodServer})`);
console.log(`Ledger:   ${store.remote ? 'online (Upstash)' : config.dataFile}`);
console.log(`Treasury: ${treasury.address}`);
console.log(dryRun ? 'Dry run: nothing will be sent.\n' : '');

let failed = 0;

for (const target of targets) {
  const registry = target.token ? store.state.assets[String(target.token)] : null;
  const assetId = target.assetId || (registry && registry.assetId);
  const tokenId = target.token || (assetId
    ? Object.values(store.state.assets).find((asset) => String(asset.assetId) === String(assetId))?.token || null
    : null);
  const label = tokenId ? `pal #${String(tokenId).padStart(3, '0')} (ASA ${assetId || 'none'})` : `ASA ${assetId}`;

  if (!assetId) {
    console.log(`- ${label}: no ASA in the ledger, nothing to destroy.`);
    continue;
  }

  let info;
  let balance;
  try {
    info = await getAssetInfo(algod, assetId);
    if (info.exists) balance = await getAccountAssetBalance(algod, treasury.address, assetId);
  } catch (err) {
    console.error(`- ${label}: could not read the asset from the node: ${friendlyNodeError(err)}`);
    failed += 1;
    continue;
  }

  if (!info.exists) {
    console.log(`- ${label}: already gone from the chain.`);
    if (tokenId && registry && String(registry.assetId) === String(assetId)) {
      await store.withLock(async () => {
        if (store.state.assets[String(tokenId)]?.assetId === assetId) delete store.state.assets[String(tokenId)];
        await store.save();
      });
      console.log(`  Removed pal #${String(tokenId).padStart(3, '0')} from the ledger. Run mint_all.js to mint it again.`);
    }
    continue;
  }

  console.log(`- ${label}`);
  console.log(`  name:    ${info.name}`);
  console.log(`  url:     ${info.url}`);
  console.log(`  creator: ${info.creator}`);
  console.log(`  manager: ${info.manager || '(none)'}`);
  console.log(`  reserve: ${info.reserve || '(none)'}`);
  console.log(`  supply:  ${balance.amount} of ${info.total} held by the treasury`);

  if (info.creator !== treasury.address) {
    console.error('  Refused: this treasury did not create the asset, so it cannot destroy it.');
    failed += 1;
    continue;
  }
  if (info.manager !== treasury.address) {
    console.error('  Refused: the treasury is not the manager, so it cannot destroy this asset.');
    failed += 1;
    continue;
  }
  if (tokenId && store.state.mints.real.some((mint) => String(mint.assetId) === String(assetId) || mint.token === tokenId)) {
    console.error('  Refused: this pal was sold and is recorded in the sales ledger.');
    failed += 1;
    continue;
  }
  if (!balance.optedIn || balance.amount !== BigInt(info.total)) {
    console.error('  Refused: the treasury does not hold every unit of this asset.');
    failed += 1;
    continue;
  }

  let built;
  let confirmedRound;
  try {
    built = await buildAssetDestroyTxn(algod, { address: treasury.address, assetId });
    if (dryRun) {
      console.log(`  Would destroy it. Transaction id: ${built.txnId}`);
      continue;
    }
    const signed = algosdk.signTransaction(built.txn, treasury.sk).blob;
    await algod.sendRawTransaction(signed).do();
    const pending = await algosdk.waitForConfirmation(algod, built.txnId, 8);
    confirmedRound = pending.confirmedRound === undefined ? null : pending.confirmedRound.toString();
  } catch (err) {
    console.error(`  Destroy failed: ${friendlyNodeError(err)}`);
    failed += 1;
    continue;
  }

  console.log(`  Destroyed in round ${confirmedRound}. Transaction id: ${built.txnId}`);
  if (tokenId && registry && String(registry.assetId) === String(assetId)) {
    await store.withLock(async () => {
      if (store.state.assets[String(tokenId)]?.assetId === assetId) delete store.state.assets[String(tokenId)];
      await store.save();
    });
    console.log(`  Removed pal #${String(tokenId).padStart(3, '0')} from the ledger. Run mint_all.js to mint it again.`);
  }
}

if (failed > 0) {
  console.error(`\n${failed} target${failed === 1 ? '' : 's'} failed or were refused.`);
  process.exit(1);
}
console.log(dryRun ? '\nDry run only. Nothing was sent.' : '\nDone.');
