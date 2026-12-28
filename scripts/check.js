#!/usr/bin/env node
/**
 * End-to-end checks that do not need a funded wallet:
 *  - 420 unique 1024x1024 pal portrait art files and traits
 *  - ARC-69 metadata notes <= 1,024 bytes + image integrity hash + image SHA-256
 *  - mint-all: every ARC-69 token minted to the treasury in groups of 16 or fewer, resumable
 *  - sale flow: atomic 3-txn group (pay, opt-in, transfer), signatures, random draw, 420 cap
 *  - one-at-a-time lock, cancel, wrong signer, tampered payment, missing treasury
 *  - live TestNet rejection releases the slot
 *  - online ledger (Upstash REST), holdings, metadata URL guard, Signature Moves
 */
process.env.SUPPRESS_ERROR_LOGS = '1';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import algosdk from 'algosdk';
import { buildRuntime } from '../server/index.js';
import { buildArc69UpdateTxn, buildAssetDestroyTxn, createAlgod, createIndexer, submitGroupAndConfirm, verifySignedTxn, INDEXER_DAILY_CAP, INDEXER_HOLDER_CACHE_MS, INDEXER_REQUEST_GAP_MS } from '../server/algorand.js';
import { createMinter, creditPodTreat, tokensFromAssetHoldings } from '../server/mint.js';
import { createSeedKeeper } from '../server/seeds.js';
import { mintCollection, missingTokens } from '../server/mint_all.js';
import { createBattleManager, buildBattleFighter, simulateBattle } from '../server/battles.js';
import {
  createDiscordCommands,
  buildBattleMessage,
  BATTLE_COMMAND,
  DISCORD_COMMANDS,
  cleanBotToken,
  describeBotToken,
} from '../server/discordCommands.js';
import {
  prepareDiscordLink,
  confirmDiscordLink,
  linkedWallet,
  LINK_CODE_TTL_MS,
} from '../server/discordLink.js';
import {
  BATTLE_ARENAS,
  BATTLE_WIN_XP,
  DAILY_PUZZLE_LEVEL,
  DAILY_PUZZLE_SEEDS,
  GAUNTLET_STAGES,
  WEEKLY_RIVAL_LEVEL,
  battleWinXpForBadges,
  bondRestFactor,
  hangoutEdge,
} from '../shared/battle.js';
import { royalRngFor, simulateRoyal } from '../server/royal.js';
import { createStore, createUpstashRemote } from '../server/store.js';
import { PAL_SLUGS, SIGNATURE_MOVES, signatureMoveFor, stepPal } from '../src/flickPhysics.js';
import { buildPeraSignRequest } from '../src/peraSign.js';
import { BATTLE_COOLDOWN_MINUTES, BATTLE_COOLDOWN_MS, BATTLE_WIN_SEEDS_BY_LEVEL, COOLDOWN_HOURS, HOLO_COOLDOWN_FACTOR, LEVELS_PER_COOLDOWN, LEVEL_COOLDOWN_MS, MASTERY_MAX, MASTERY_XP, STICKER_FLING_LIVES, battleWinSeedsForLevel, holoCooldownMs, levelForXp } from '../shared/mastery.js';
import { salePriceInfo } from '../shared/pricing.js';
import { ROYAL_MIN_ENTRIES, ROYAL_PRIZES, royalWeekInfo } from '../shared/royal.js';
import {
  CARE_ACTIONS,
  CARE_BOND,
  CARE_BOND_BONUS,
  CARE_COOLDOWN_MS,
  CARE_DAILY_BOND_CAP,
  CARE_DAILY_SEEDS,
  CARE_DAILY_XP,
  CARE_POD_BADGE_SUPPORTERS,
  CARE_POD_BOND_CAP,
  CARE_POD_SEEDS_CAP,
  CARE_POD_XP_CAP,
  careDayKey,
  careRestLabel,
  careSummary,
} from '../shared/care.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nugz-check-'));
const stateFile = path.join(tempDir, 'mints.json');
const PUBLIC = 'https://nugz.test';
const PRICE = 5_000_000;

// Throwaway accounts that exist only for these checks.
const treasuryAccount = algosdk.generateAccount();
const treasury = { address: treasuryAccount.addr.toString(), sk: treasuryAccount.sk };
const mnemonic = algosdk.secretKeyToMnemonic(treasuryAccount.sk);
const buyerAccount = algosdk.generateAccount();
const buyer = buyerAccount.addr.toString();
// Throwaway Discord signing key and app id for the interaction checks.
const discordKeys = crypto.generateKeyPairSync('ed25519');
const TEST_DISCORD_PUBLIC_HEX = discordKeys.publicKey
  .export({ format: 'der', type: 'spki' })
  .subarray(-32)
  .toString('hex');
const TEST_DISCORD_APP_ID = '123456789012345678';

const cleanEnv = {
  ALGORAND_NETWORK: 'testnet',
  PUBLIC_BASE_URL: PUBLIC,
  UPSTASH_REDIS_REST_URL: '',
  UPSTASH_REDIS_REST_TOKEN: '',
  TREASURY_MNEMONIC: mnemonic,
  SALE_PRICE_MICRO_ALGOS: '',
  SEED_ASSET_ID: '',
  SEED_CLAIM_THRESHOLD: '',
  SEED_RATE_BURST: '',
  SEED_RATE_PER_MINUTE: '',
  ALGOD_SERVER: '',
  ALGOD_TOKEN: '',
  ALGOD_PORT: '',
  DISCORD_PUBLIC_KEY: TEST_DISCORD_PUBLIC_HEX,
  DISCORD_APPLICATION_ID: TEST_DISCORD_APP_ID,
  DISCORD_BOT_TOKEN: '',
  DISCORD_GUILD_ID: '',
};

const runtime = await buildRuntime({ env: { ...process.env, ...cleanEnv }, stateFile });
const { app, collection, minter, algod, config, store } = runtime;
assert.equal(runtime.treasury.address, treasury.address, 'treasury decoded from env');

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
  // Long gaps between HTTP calls (stub mint loops) must not close idle sockets.
  s.keepAliveTimeout = 300000;
  s.headersTimeout = 310000;
});
const base = `http://127.0.0.1:${server.address().port}`;

async function call(method, route, body) {
  const response = await fetch(base + route, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, json, text, headers: response.headers };
}

const results = [];
function pass(name) {
  results.push(name);
  console.log(`ok - ${name}`);
}

/** Sign a list of unsigned base64 transactions with one account. */
function signFor(account, base64List) {
  return base64List.map((item) =>
    Buffer.from(
      algosdk.signTransaction(
        algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(item, 'base64'))),
        account.sk
      ).blob
    ).toString('base64')
  );
}

try {
  // 1. collection integrity
  assert.equal(collection.total, 420);
  const collectionData = collection.data;
  assert.equal(collectionData.tokens.length, 420);
  const triples = new Set();
  const digests = new Set();
  for (const token of collectionData.tokens) {
    triples.add(`${token.pal}|${token.strain}|${token.hangout}`);
    const file = path.join(collection.artDir, `${token.id}.png`);
    const bytes = fs.readFileSync(file);
    assert.equal(bytes.readUInt32BE(16), 1024, `token ${token.id} width`);
    assert.equal(bytes.readUInt32BE(20), 1024, `token ${token.id} height`);
    const digest = crypto.createHash('sha256').update(bytes).digest('hex');
    assert.equal(digest, token.imageSha256, `token ${token.id} sha256`);
    digests.add(digest);
  }
  assert.equal(triples.size, 420, '420 unique pal/strain/hangout triples');
  assert.equal(digests.size, 420, '420 unique images');
  assert.equal(collectionData.tokens.filter((token) => token.holo).length, 84, '84 holo pieces');
  for (let id = 1; id <= 420; id += 1) {
    const mintData = collection.arc69ForMint(id, PUBLIC);
    assert.ok(mintData.bytes.length <= 1024, `ARC-69 note for #${id} fits in 1,024 bytes`);
    assert.ok(Buffer.byteLength(mintData.url) <= 96, `ARC-69 asset URL for #${id} fits in 96 bytes`);
    const parsed = JSON.parse(mintData.bytes.toString('utf8'));
    assert.equal(parsed.standard, 'arc69');
    assert.equal(parsed.properties.edition, id);
    assert.equal(parsed.properties.level, 1);
    assert.equal(parsed.properties.xp, 0);
    assert.equal(parsed.properties.streak, 0);
    assert.equal(parsed.properties.bestStreak, 0);
  }
  pass('420 unique 1024x1024 pal portraits with 420 pal/strain/hangout combinations and compact ARC-69 metadata');

  // 2. API config / collection / art / metadata, plus closed sales before minting
  const configRes = await call('GET', '/api/config');
  assert.equal(configRes.status, 200);
  assert.equal(configRes.json.total, 420);
  assert.equal('demoEnabled' in configRes.json, false, 'demo mode is removed from config');
  assert.equal(configRes.json.network.key, 'testnet');
  assert.equal(configRes.json.mintCostMicroAlgos, String(PRICE));
  assert.equal(configRes.json.requiredSpendableMicroAlgos, String(PRICE + 100000 + 2000));
  assert.deepEqual(configRes.json.seeds, { assetId: '781911512', threshold: 1000 });
  const initialSale = configRes.json.sale;
  assert.equal(initialSale.sold, 0);
  assert.equal(initialSale.total, 420);
  assert.equal(initialSale.groupSize, 21);
  assert.equal(initialSale.groups, 20);
  assert.equal(initialSale.groupIndex, 0);
  assert.equal(initialSale.groupPercent, 5);
  assert.equal(initialSale.basePriceMicroAlgos, PRICE);
  assert.equal(initialSale.stepPriceMicroAlgos, 2_000_000);
  assert.equal(initialSale.priceMicroAlgos, PRICE);
  assert.equal(initialSale.priceAlgo, 5);
  assert.equal(initialSale.nextPriceMicroAlgos, PRICE + 2_000_000);
  assert.equal(initialSale.nextPriceAlgo, 7);
  assert.equal(initialSale.leftAtPrice, 21);
  assert.equal(initialSale.maxPriceMicroAlgos, 43_000_000);
  assert.equal(initialSale.maxPriceAlgo, 43);
  assert.equal(initialSale.treasuryAddress, treasury.address);
  assert.equal(initialSale.mintedCount, 0);
  assert.equal(initialSale.ready, false);
  const colRes = await call('GET', '/api/collection');
  assert.equal(colRes.status, 200);
  assert.equal(colRes.json.tokens.length, 420);
  const artRes = await call('GET', '/a/1.png');
  assert.equal(artRes.status, 200);
  assert.equal(artRes.headers.get('content-type'), 'image/png');
  const metaRes = await call('GET', '/m/1.json');
  assert.equal(metaRes.status, 200);
  const metaBytes = Buffer.from(await (await fetch(base + '/m/1.json')).arrayBuffer());
  const meta = JSON.parse(metaBytes.toString('utf8'));
  assert.equal(meta.name, 'Toke Pal #001');
  assert.equal(meta.image, `${PUBLIC}/a/1.png`);
  assert.equal(meta.image_mimetype, 'image/png');
  assert.match(meta.background_color, /^[0-9A-F]{6}$/);
  assert.deepEqual(meta.properties.attributes[0], { trait_type: 'Pal', value: 'Budling' });
  assert.deepEqual(meta.properties.attributes[1], { trait_type: 'Strain', value: 'Green Kush' });
  assert.deepEqual(meta.properties.attributes[2], { trait_type: 'Hangout', value: 'Couch Fort' });
  assert.deepEqual(meta.properties.attributes[3], { trait_type: 'Vibe', value: 'Sleepy' });
  assert.deepEqual(meta.properties.attributes[4], { trait_type: 'Finish', value: 'Standard' });
  assert.equal(meta.properties.attributes.length, 5);
  assert.equal(meta.background_color, '3C2458');
  assert.deepEqual(Object.keys(meta.properties.stats).sort(), ['chill', 'giggles', 'munchies', 'zoomies']);
  assert.ok(meta.properties.move.length > 0, 'move name');
  assert.equal(meta.external_url, `${PUBLIC}/?nug=1#nug-1`);
  const artBytes = fs.readFileSync(path.join(collection.artDir, '1.png'));
  assert.equal(meta.image_integrity, 'sha256-' + crypto.createHash('sha256').update(artBytes).digest('base64'));
  assert.equal((await call('GET', '/m/421.json')).status, 404);
  assert.equal((await call('GET', '/a/0.png')).status, 404);
  const closedPrep = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(closedPrep.status, 503);
  assert.equal(closedPrep.json.error.code, 'NOT_MINTED');
  pass('config, sale status (closed until minted), collection, art and ARC-3 metadata endpoints');

  // 2b. sale price ladder: 5% groups (21 pals), +2 ALGO per group, top 43 ALGO.
  const ladder = (sold) => salePriceInfo(sold, 420);
  assert.equal(ladder(0).groupSize, 21);
  assert.equal(ladder(0).priceAlgo, 5);
  assert.equal(ladder(0).leftAtPrice, 21);
  assert.equal(ladder(0).nextPriceAlgo, 7);
  assert.equal(ladder(20).priceAlgo, 5);
  assert.equal(ladder(20).leftAtPrice, 1);
  assert.equal(ladder(20).nextPriceAlgo, 7);
  assert.equal(ladder(21).priceAlgo, 7);
  assert.equal(ladder(21).leftAtPrice, 21);
  assert.equal(ladder(21).nextPriceAlgo, 9);
  assert.equal(ladder(41).priceAlgo, 7);
  assert.equal(ladder(42).priceAlgo, 9);
  assert.equal(ladder(189).priceAlgo, 23);
  assert.equal(ladder(209).priceAlgo, 23);
  assert.equal(ladder(210).priceAlgo, 25);
  assert.equal(ladder(398).priceAlgo, 41);
  assert.equal(ladder(399).priceAlgo, 43);
  assert.equal(ladder(419).priceAlgo, 43);
  assert.equal(ladder(419).leftAtPrice, 1);
  assert.equal(ladder(419).nextPriceAlgo, null);
  assert.equal(ladder(420).priceAlgo, 43);
  assert.equal(ladder(420).leftAtPrice, 0);
  assert.equal(ladder(420).nextPriceAlgo, null);
  assert.equal(ladder(420).maxPriceAlgo, 43);
  pass('sale price ladder: 5 ALGO for first 21, +2 ALGO every 21 adopted, top 43 ALGO');

  // 2c. wallet seed profile over HTTP: address check, lifetime count, limits
  assert.equal((await call('GET', '/api/profile/not-an-address')).status, 400);
  const emptyProfile = await call('GET', `/api/profile/${buyer}`);
  assert.equal(emptyProfile.status, 200, JSON.stringify(emptyProfile.json));
  assert.equal(emptyProfile.json.address, buyer);
  assert.equal(emptyProfile.json.seeds, 0);
  assert.equal(emptyProfile.json.threshold, 1000);
  assert.equal(emptyProfile.json.assetId, '781911512');
  assert.equal(emptyProfile.json.claimable, 0);
  assert.equal(emptyProfile.json.canClaim, false);
  assert.equal(emptyProfile.json.nextThreshold, 1000);
  assert.equal(typeof emptyProfile.json.seed.ready, 'boolean');
  assert.equal((await call('POST', '/api/profile/not-an-address/seeds', { amount: 3 })).status, 400);
  for (const bad of [0, -2, 1.5, 501, 'ten']) {
    const res = await call('POST', `/api/profile/${buyer}/seeds`, { amount: bad });
    assert.equal(res.status, 400, `amount ${bad} rejected`);
    assert.equal(res.json.error.code, 'BAD_SEED_AMOUNT');
  }
  const addedSeeds = await call('POST', `/api/profile/${buyer}/seeds`, { amount: 3 });
  assert.equal(addedSeeds.status, 200);
  assert.equal(addedSeeds.json.accepted, 3);
  assert.equal(addedSeeds.json.limited, false);
  assert.equal(addedSeeds.json.seeds, 3);
  assert.equal(addedSeeds.json.earned, 3, '1 seed = 1 token');
  assert.equal(addedSeeds.json.claimable, 3);
  assert.equal(addedSeeds.json.canClaim, false);
  assert.equal(addedSeeds.json.progress, 3);
  assert.equal((await call('GET', `/api/profile/${buyer}`)).json.seeds, 3);
  // One wallet gets a 10-seed burst, then nothing until the bucket refills.
  const burstTry = await call('POST', `/api/profile/${buyer}/seeds`, { amount: 50 });
  assert.equal(burstTry.status, 200);
  assert.equal(burstTry.json.accepted, 7, 'only the rest of the 10-seed burst is accepted');
  assert.equal(burstTry.json.seeds, 10);
  assert.equal(burstTry.json.limited, true);
  assert.ok(burstTry.json.retryAfterSeconds >= 1);
  const tooFast = await call('POST', `/api/profile/${buyer}/seeds`, { amount: 5 });
  assert.equal(tooFast.status, 429);
  assert.equal(tooFast.json.error.code, 'SEED_RATE_LIMIT');
  assert.equal(tooFast.json.error.accepted, 0);
  assert.ok(tooFast.json.error.retryAfterSeconds >= 1);
  assert.equal((await call('GET', `/api/profile/${buyer}`)).json.seeds, 10);
  pass('wallet seed profile: address check, 1:1 count, seed limits, per-wallet rate limit');

  // Stub Algorand node: assigns an asset id to each ASA-create txn and confirms.
  const suggested = {
    fee: 1000n,
    minFee: 1000n,
    flatFee: true,
    firstValid: 5000n,
    lastValid: 6000n,
    genesisID: 'testnet-v1.0',
    genesisHash: new Uint8Array(32),
  };
  const sent = [];
  const pending = new Map();
  let stubChainFail = false;
  let nextAsset = 800000n;
  let stubAsset = { exists: true, decimals: 2, name: 'Hsed test 2', unitName: 'Hsed' };
  const stubHoldings = new Map();
  const stubAlgod = {
    getAssetByID: (assetId) => ({
      do: async () => {
        if (!stubAsset.exists || String(assetId) !== '781911512') {
          const err = new Error('asset does not exist');
          err.status = 404;
          throw err;
        }
        return {
          index: 781911512,
          params: { decimals: stubAsset.decimals, name: stubAsset.name, unitName: stubAsset.unitName },
        };
      },
    }),
    accountInformation: (address) => ({
      do: async () => ({
        address,
        amount: 1_000_000n,
        minBalance: 100_000n,
        assets: stubHoldings.get(address) || [],
      }),
    }),
    getTransactionParams: () => ({ do: async () => suggested }),
    sendRawTransaction: (blobs) => ({
      do: async () => {
        if (stubChainFail) {
          const err = new Error('All Algorand nodes failed: test quota');
          err.status = 502;
          throw err;
        }
        const list = Array.isArray(blobs) ? blobs : [blobs];
        const ids = [];
        for (const blob of list) {
          const { txn } = algosdk.decodeSignedTransaction(new Uint8Array(blob));
          const id = txn.txID();
          if (txn.type === 'acfg') {
            nextAsset += 1n;
            pending.set(id, { confirmedRound: 5010n, assetIndex: nextAsset });
          } else {
            pending.set(id, { confirmedRound: 5011n });
          }
          ids.push(id);
        }
        sent.push({ blobs: list, ids });
        return { txId: ids[0] };
      },
    }),
    status: () => ({ do: async () => ({ lastRound: 5000n }) }),
    statusAfterBlock: () => ({ do: async () => ({ lastRound: 5001n }) }),
    pendingTransactionInformation: (txId) => ({
      do: async () => {
        const info = pending.get(txId);
        if (!info) throw new Error(`stub: unknown transaction ${txId}`);
        return info;
      },
    }),
  };

  // 3. mint all 420 pals as ARC-69 to the treasury (stub node): groups, fields, resume, registry
  const mintStore = await createStore(path.join(tempDir, 'mintall.json'));
  assert.equal(missingTokens(mintStore, 420).length, 420);
  const art1Bytes = fs.readFileSync(path.join(collection.artDir, '1.png'));
  const art1Hash = crypto.createHash('sha256').update(art1Bytes).digest('hex');

  const firstBatch = await mintCollection({
    store: mintStore,
    collection,
    algod: stubAlgod,
    treasury,
    baseUrl: PUBLIC,
    limit: 5,
  });
  assert.equal(firstBatch.minted, 5);
  assert.equal(firstBatch.mintedCount, 5);
  assert.equal(sent.length, 1, 'one group for five tokens');
  assert.equal(sent[0].blobs.length, 5);
  const firstTxn = algosdk.decodeSignedTransaction(new Uint8Array(sent[0].blobs[0])).txn;
  assert.equal(firstTxn.type, 'acfg');
  assert.equal(firstTxn.sender.toString(), treasury.address);
  assert.equal(firstTxn.assetConfig.total, 1n);
  assert.equal(firstTxn.assetConfig.decimals, 0);
  assert.equal(firstTxn.assetConfig.defaultFrozen, false);
  assert.equal(firstTxn.assetConfig.assetName, collection.getToken(1).name);
  assert.equal(firstTxn.assetConfig.unitName, 'TOKE');
  assert.equal(firstTxn.assetConfig.assetURL, `${PUBLIC}/a/1.png#i`);
  assert.ok(Buffer.byteLength(firstTxn.assetConfig.assetURL) <= 96);
  assert.equal(firstTxn.assetConfig.manager.toString(), treasury.address, 'treasury can update metadata');
  assert.equal(firstTxn.assetConfig.reserve.toString(), treasury.address, 'reserve is the treasury wallet');
  assert.equal(firstTxn.assetConfig.freeze, undefined);
  assert.equal(firstTxn.assetConfig.clawback, undefined);
  assert.equal(Buffer.from(firstTxn.assetConfig.assetMetadataHash).toString('hex'), art1Hash, 'image SHA-256');
  const noteBytes = Buffer.from(firstTxn.note);
  assert.ok(noteBytes.length <= 1024, 'ARC-69 note fits the 1,024 byte limit');
  const noteJson = JSON.parse(noteBytes.toString('utf8'));
  assert.equal(noteJson.standard, 'arc69');
  assert.equal(noteJson.mime_type, 'image/png');
  assert.equal(noteJson.external_url, `${PUBLIC}/?nug=1#nug-1`);
  assert.equal(noteJson.properties.collection, 'Toke Pals');
  assert.equal(noteJson.properties.edition, 1);
  assert.equal(noteJson.properties.pal, collection.getToken(1).pal);
  assert.equal(noteJson.properties.chill, collection.getToken(1).stats.chill);
  assert.equal(noteJson.properties.level, 1);
  assert.equal(noteJson.properties.xp, 0);
  assert.equal(noteJson.properties.wins, 0);
  assert.equal(noteJson.properties.losses, 0);
  assert.equal(noteJson.properties.streak, 0);
  assert.equal(noteJson.properties.bestStreak, 0);
  const updatedNote = collection.arc69ForMint(1, PUBLIC, {
    xp: 640,
    level: 4,
    wins: 3,
    losses: 1,
    streak: 2,
    bestStreak: 3,
  });
  assert.ok(updatedNote.bytes.length <= 1024, 'progress note fits the 1,024 byte limit');
  const updatedJson = JSON.parse(updatedNote.bytes.toString('utf8'));
  assert.equal(updatedJson.properties.level, 4);
  assert.equal(updatedJson.properties.xp, 640);
  assert.equal(updatedJson.properties.wins, 3);
  assert.equal(updatedJson.properties.losses, 1);
  assert.equal(updatedJson.properties.streak, 2);
  assert.equal(updatedJson.properties.bestStreak, 3);
  const updateTxn = await buildArc69UpdateTxn(stubAlgod, {
    address: treasury.address,
    assetId: 800001,
    note: updatedNote.bytes,
    suggestedParams: suggested,
  });
  const decodedUpdate = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(updateTxn.unsignedBase64, 'base64')));
  assert.equal(decodedUpdate.type, 'acfg');
  assert.equal(decodedUpdate.assetConfig.assetIndex, 800001n);
  assert.equal(decodedUpdate.assetConfig.manager.toString(), treasury.address);
  assert.equal(decodedUpdate.assetConfig.reserve.toString(), treasury.address, 'reserve stays on the treasury');
  assert.deepEqual(Buffer.from(decodedUpdate.note), updatedNote.bytes);
  const destroyTxn = await buildAssetDestroyTxn(stubAlgod, {
    address: treasury.address,
    assetId: 800001,
    suggestedParams: suggested,
  });
  const decodedDestroy = algosdk.decodeUnsignedTransaction(
    new Uint8Array(Buffer.from(destroyTxn.unsignedBase64, 'base64'))
  );
  assert.equal(decodedDestroy.type, 'acfg');
  assert.equal(decodedDestroy.sender.toString(), treasury.address, 'treasury signs asset destroy');
  assert.equal(decodedDestroy.assetConfig.assetIndex, 800001n);
  assert.equal(decodedDestroy.assetConfig.manager, undefined, 'destroy clears the asset parameters');
  assert.equal(decodedDestroy.assetConfig.reserve, undefined);
  assert.equal(decodedDestroy.txID(), destroyTxn.txnId);
  const mintGroupId = Buffer.from(firstTxn.group).toString('base64');
  assert.equal(firstTxn.group.length, 32);
  for (const blob of sent[0].blobs) {
    const decoded = algosdk.decodeSignedTransaction(new Uint8Array(blob));
    assert.equal(Buffer.from(decoded.txn.group).toString('base64'), mintGroupId, 'one group id');
    verifySignedTxn(Buffer.from(blob).toString('base64'), {
      txnId: decoded.txn.txID(),
      address: treasury.address,
    });
  }
  for (let id = 1; id <= 5; id += 1) {
    const entry = mintStore.state.assets[String(id)];
    assert.ok(entry && entry.assetId, `registry has token ${id}`);
    assert.equal(entry.metadataStandard, 'arc69');
    assert.equal(entry.assetUrl, `${PUBLIC}/a/${id}.png#i`);
    assert.equal(entry.metadataBase, PUBLIC);
    assert.equal(entry.txId, sent[0].ids[id - 1]);
    assert.ok(entry.confirmedRound);
    assert.ok(entry.mintedAt);
  }

  const restBatch = await mintCollection({
    store: mintStore,
    collection,
    algod: stubAlgod,
    treasury,
    baseUrl: PUBLIC,
  });
  assert.equal(restBatch.minted, 415);
  assert.equal(restBatch.mintedCount, 420);
  assert.equal(sent.length, 1 + Math.ceil(415 / 16));
  assert.ok(sent.every((group) => group.blobs.length >= 1 && group.blobs.length <= 16), 'groups are at most 16');
  assert.equal(sent[1].blobs.length, 16);
  const allAssetIds = new Set();
  for (let id = 1; id <= 420; id += 1) {
    const entry = mintStore.state.assets[String(id)];
    assert.ok(entry && entry.assetId, `registry has token ${id}`);
    allAssetIds.add(entry.assetId);
  }
  assert.equal(allAssetIds.size, 420, '420 distinct ASAs');
  const sentBeforeResume = sent.length;
  const resumed = await mintCollection({ store: mintStore, collection, algod: stubAlgod, treasury, baseUrl: PUBLIC });
  assert.equal(resumed.minted, 0);
  assert.equal(resumed.mintedCount, 420);
  assert.equal(sent.length, sentBeforeResume, 'a finished collection sends nothing');
  assert.equal(missingTokens(mintStore, 420).length, 0);
  pass('mint-all: 420 ARC-69 ASAs to the treasury (manager and reserve kept, destroy supported) in groups of 16 or fewer, registry saved, resume is a no-op');

  // 3b. seed profile and seed token collection (stub node)
  const sentBeforeSeedTests = sent.length;
  const seedStore = await createStore(path.join(tempDir, 'seeds.json'));
  const seedOpts = {
    store: seedStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 10,
    rateBurst: 1000,
    ratePerMinute: 1000,
  };
  const seeds = createSeedKeeper(seedOpts);
  const holder = buyer;
  const claimOther = algosdk.generateAccount();
  stubHoldings.clear();
  stubAsset = { exists: true, decimals: 2, name: 'Hsed test 2', unitName: 'Hsed' };
  const seedProfile0 = await seeds.profileFor(holder);
  assert.equal(seedProfile0.seeds, 0);
  assert.equal(seedProfile0.threshold, 10);
  assert.equal(seedProfile0.claimable, 0);
  assert.equal(seedProfile0.canClaim, false);
  assert.equal(seedProfile0.nextThreshold, 10);
  assert.equal(seedProfile0.seed.assetId, '781911512');
  assert.equal(seedProfile0.seed.exists, true);
  assert.equal(seedProfile0.seed.decimals, 2);
  assert.equal(seedProfile0.seed.unitName, 'Hsed');
  assert.equal(seedProfile0.seed.ready, true);
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'NOTHING_TO_CLAIM');
  await seeds.addSeeds(holder, 6);
  const seedProfileHalf = await seeds.profileFor(holder);
  assert.equal(seedProfileHalf.seeds, 6);
  assert.equal(seedProfileHalf.claimable, 6, '1 seed = 1 token');
  assert.equal(seedProfileHalf.canClaim, false, 'needs 10 seeds to withdraw');
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'NOTHING_TO_CLAIM');
  await seeds.addSeeds(holder, 6);
  const seedProfile1 = await seeds.profileFor(holder);
  assert.equal(seedProfile1.seeds, 12);
  assert.equal(seedProfile1.earned, 12, '1 seed = 1 token');
  assert.equal(seedProfile1.claimable, 12);
  assert.equal(seedProfile1.canClaim, true);
  assert.equal(seedProfile1.progress, 10);
  assert.equal(seedProfile1.nextThreshold, 10);

  // The treasury must hold the seed token; a first withdrawal needs an opt-in.
  stubHoldings.set(treasury.address, []);
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'SEED_TREASURY_EMPTY');
  stubHoldings.set(treasury.address, [{ assetId: 781911512n, amount: 5000n }]);
  const claimPrep = await seeds.prepareClaim({ address: holder });
  assert.equal(claimPrep.amount, 12, 'withdraws every unclaimed seed, 1 for 1');
  assert.equal(claimPrep.amountBase, '1200', '12 tokens with 2 decimals is 1200 base units');
  assert.equal(claimPrep.txns.length, 1, 'holder signs the opt-in only');
  assert.equal(claimPrep.groupTxns.length, 2, 'wallet gets the full opt-in + seed transfer group');
  assert.deepEqual(claimPrep.signerIndexes, [0], 'wallet skips the treasury transfer slot');
  const claimPera = buildPeraSignRequest(claimPrep, holder, 'Collect seed tokens');
  assert.deepEqual(
    claimPera.groups[0].map((item) => item.signers.length),
    [1, 0],
    'seed claim wallet prompt marks the treasury slot as external'
  );
  assert.equal(claimPera.expected, 1, 'holder signs one slot');
  const claimOptIn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(claimPrep.txns[0], 'base64')));
  assert.equal(claimOptIn.type, 'axfer');
  assert.equal(claimOptIn.sender.toString(), holder);
  assert.equal(claimOptIn.assetTransfer.receiver.toString(), holder);
  assert.equal(claimOptIn.assetTransfer.amount, 0n);
  assert.equal(claimOptIn.assetTransfer.assetIndex, 781911512n);
  const claimAttempt = seedStore.state.seedAttempts[claimPrep.claimId];
  const claimTransfer = algosdk.decodeUnsignedTransaction(
    new Uint8Array(Buffer.from(claimAttempt.transferTxn, 'base64'))
  );
  assert.equal(claimTransfer.type, 'axfer');
  assert.equal(claimTransfer.sender.toString(), treasury.address);
  assert.equal(claimTransfer.assetTransfer.receiver.toString(), holder);
  assert.equal(claimTransfer.assetTransfer.amount, 1200n);
  assert.equal(claimTransfer.assetTransfer.assetIndex, 781911512n);
  assert.equal(
    Buffer.from(claimOptIn.group).toString('base64'),
    Buffer.from(claimTransfer.group).toString('base64'),
    'opt-in and transfer share one group'
  );
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'CLAIM_IN_PROGRESS');

  // Bad signing data leaves the claim pending; a valid opt-in collects the token.
  await assert.rejects(
    () => seeds.submitClaim({ claimId: claimPrep.claimId, signedTxns: [] }),
    (err) => err.code === 'MISSING_SIGNED_TXN'
  );
  await assert.rejects(
    () => seeds.submitClaim({ claimId: claimPrep.claimId, signedTxns: signFor(claimOther, claimPrep.txns) }),
    (err) => err.code === 'BAD_SIGNATURE'
  );
  assert.equal(seedStore.state.seedAttempts[claimPrep.claimId].status, 'pending');
  const signedClaim = signFor(buyerAccount, claimPrep.txns);
  const sentBeforeClaim = sent.length;
  const claimResult = await seeds.submitClaim({ claimId: claimPrep.claimId, signedTxns: signedClaim });
  assert.equal(sent.length, sentBeforeClaim + 1);
  const claimSent = sent[sent.length - 1];
  assert.equal(claimSent.blobs.length, 2, 'opt-in + seed transfer sent as one group');
  const claimOptInSigned = algosdk.decodeSignedTransaction(new Uint8Array(claimSent.blobs[0]));
  const claimSeedSigned = algosdk.decodeSignedTransaction(new Uint8Array(claimSent.blobs[1]));
  assert.equal(claimOptInSigned.txn.sender.toString(), holder);
  assert.equal(claimSeedSigned.txn.sender.toString(), treasury.address);
  assert.equal(claimSeedSigned.txn.assetTransfer.receiver.toString(), holder);
  assert.equal(claimSeedSigned.txn.assetTransfer.amount, 1200n);
  assert.ok(claimSeedSigned.sig, 'treasury signed the seed transfer');
  verifySignedTxn(Buffer.from(claimSent.blobs[1]).toString('base64'), {
    txnId: claimSent.ids[1],
    address: treasury.address,
  });
  assert.equal(claimResult.claim.assetId, '781911512');
  assert.equal(claimResult.claim.amount, 12);
  assert.equal(claimResult.claim.txId, claimSeedSigned.txn.txID());
  assert.equal(claimResult.profile.seeds, 12);
  assert.equal(claimResult.profile.claimed, 12);
  assert.equal(claimResult.profile.claimable, 0);
  assert.equal(claimResult.profile.canClaim, false);
  assert.equal(claimResult.profile.nextThreshold, 22);
  assert.equal(claimResult.profile.claims.length, 1);
  assert.equal(seedStore.state.seedAttempts[claimPrep.claimId], undefined);
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'NOTHING_TO_CLAIM');

  // Holder already opted in: no wallet approval, one treasury transfer is sent.
  await seeds.addSeeds(holder, 10);
  stubHoldings.set(holder, [{ assetId: 781911512, amount: 10000 }]);
  const secondPrep = await seeds.prepareClaim({ address: holder });
  assert.equal(secondPrep.amount, 10);
  assert.equal(secondPrep.amountBase, '1000');
  assert.equal(secondPrep.txns.length, 0, 'no opt-in when the holder already holds the seed token');
  const secondResult = await seeds.submitClaim({ claimId: secondPrep.claimId, signedTxns: [] });
  const secondBlob = sent[sent.length - 1];
  assert.equal(secondBlob.blobs.length, 1);
  assert.equal(
    algosdk.decodeSignedTransaction(new Uint8Array(secondBlob.blobs[0])).txn.assetTransfer.amount,
    1000n
  );
  assert.equal(secondResult.profile.seeds, 22);
  assert.equal(secondResult.profile.claimed, 22);
  assert.equal(secondResult.profile.claimable, 0);
  assert.equal(secondResult.profile.canClaim, false);
  assert.equal(secondResult.profile.nextThreshold, 32);

  // Cancel a pending withdrawal, then check missing treasury and missing asset.
  await seeds.addSeeds(holder, 5);
  await assert.rejects(() => seeds.prepareClaim({ address: holder }), (err) => err.code === 'NOTHING_TO_CLAIM');
  await seeds.addSeeds(holder, 5);
  const seedCancelPrep = await seeds.prepareClaim({ address: holder });
  assert.equal(seedCancelPrep.amount, 10, '5 + 5 seeds unlocks a 10 token withdrawal');
  assert.equal((await seeds.cancelClaim({ claimId: seedCancelPrep.claimId })).cancelled, true);
  assert.equal(seedStore.state.seedAttempts[seedCancelPrep.claimId], undefined);
  const noTreasury = createSeedKeeper({ ...seedOpts, treasury: null });
  await assert.rejects(() => noTreasury.prepareClaim({ address: holder }), (err) => err.code === 'TREASURY_MISSING');
  stubAsset = { exists: false, decimals: 0, name: '', unitName: '' };
  const noAssetKeeper = createSeedKeeper({ ...seedOpts });
  await assert.rejects(() => noAssetKeeper.prepareClaim({ address: holder }), (err) => err.code === 'SEED_ASSET_MISSING');
  const noAssetProfile = await noAssetKeeper.profileFor(holder);
  assert.equal(noAssetProfile.seed.exists, false);
  assert.equal(noAssetProfile.seed.ready, false);
  assert.equal(noAssetProfile.seed.reason, 'SEED_ASSET_MISSING');
  stubAsset = { exists: true, decimals: 2, name: 'Hsed test 2', unitName: 'Hsed' };

  // Rate limit: a wallet gets a burst, then a slow refill. Reaching 100 seeds
  // for a withdrawal takes minutes even for a script.
  let fakeNow = 1_000_000;
  const rateStore = await createStore(path.join(tempDir, 'seedrate.json'));
  const rateKeeper = createSeedKeeper({
    store: rateStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 10,
    rateBurst: 15,
    ratePerMinute: 25,
    now: () => fakeNow,
  });
  const rateAddr = algosdk.generateAccount().addr.toString();
  const burst = await rateKeeper.addSeeds(rateAddr, 50);
  assert.equal(burst.accepted, 15, 'a burst accepts the bucket, not the whole request');
  assert.equal(burst.limited, true);
  assert.equal(burst.seeds, 15);
  assert.ok(burst.retryAfterSeconds >= 1);
  await assert.rejects(
    () => rateKeeper.addSeeds(rateAddr, 5),
    (err) => err.code === 'SEED_RATE_LIMIT' && err.extra.accepted === 0 && err.extra.retryAfterSeconds >= 1
  );
  fakeNow += 2400; // 25 seeds per minute = 1 seed every 2.4 s
  const trickle = await rateKeeper.addSeeds(rateAddr, 1);
  assert.equal(trickle.accepted, 1);
  assert.equal(trickle.seeds, 16);
  await assert.rejects(() => rateKeeper.addSeeds(rateAddr, 1), (err) => err.code === 'SEED_RATE_LIMIT');
  let scriptSeeds = 16;
  let waitedMs = 0;
  while (scriptSeeds < 100) {
    fakeNow += 2400;
    waitedMs += 2400;
    const got = await rateKeeper.addSeeds(rateAddr, 5);
    assert.equal(got.accepted, 1, 'a script gets one seed per refill tick');
    scriptSeeds += got.accepted;
  }
  assert.ok(waitedMs >= 200_000, `100 seeds took ${Math.round(waitedMs / 1000)} s of simulated time`);
  // Default limits (10 burst, 15/min): 100 seeds needs about 6 minutes.
  let defaultWaitMs = 0;
  let defaultNow = 2_000_000;
  const defaultRateKeeper = createSeedKeeper({
    store: rateStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 10,
    now: () => defaultNow,
  });
  const slowAddr = algosdk.generateAccount().addr.toString();
  const defaultBurst = await defaultRateKeeper.addSeeds(slowAddr, 100);
  assert.equal(defaultBurst.accepted, 10, 'default burst is 10 seeds');
  let slowSeeds = 10;
  while (slowSeeds < 100) {
    defaultNow += 4000; // 15 seeds per minute = 1 seed every 4 s
    defaultWaitMs += 4000;
    const got = await defaultRateKeeper.addSeeds(slowAddr, 100);
    slowSeeds += got.accepted;
  }
  assert.ok(defaultWaitMs >= 350_000, `default limit holds 100 seeds to ${Math.round(defaultWaitMs / 1000)} s`);
  const rateProfile = await rateKeeper.profileFor(rateAddr);
  assert.equal(rateProfile.seeds, 100);
  assert.equal(rateProfile.claimable, 100);
  assert.equal(rateProfile.canClaim, true);
  sent.length = sentBeforeSeedTests;
  pass('seed profile, 1:1 withdrawal and per-wallet rate limit: burst + refill makes 100 seeds take minutes');

  // 4. sale flow: prepare builds an atomic 3-txn group; valid signed group sells the pal
  const saleMinter = createMinter({
    store: mintStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  assert.deepEqual(saleMinter.saleInfo(), {
    sold: 0,
    total: 420,
    groupSize: 21,
    groups: 20,
    groupIndex: 0,
    groupPercent: 5,
    basePriceMicroAlgos: PRICE,
    stepPriceMicroAlgos: 2_000_000,
    priceMicroAlgos: PRICE,
    priceAlgo: 5,
    nextPriceMicroAlgos: PRICE + 2_000_000,
    nextPriceAlgo: 7,
    leftAtPrice: 21,
    maxPriceMicroAlgos: 43_000_000,
    maxPriceAlgo: 43,
    treasuryAddress: treasury.address,
    mintedCount: 420,
    ready: true,
  });

  const salePrep = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.ok(Number.isInteger(salePrep.token) && salePrep.token >= 1 && salePrep.token <= 420);
  const drawnAsset = mintStore.state.assets[String(salePrep.token)];
  assert.equal(salePrep.assetId, drawnAsset.assetId);
  assert.equal(salePrep.priceMicroAlgos, String(PRICE));
  assert.equal(salePrep.requiredMicroAlgos, String(PRICE + 100000 + 2000));
  assert.equal(salePrep.metadataUrl, `${PUBLIC}/a/${salePrep.token}.png#i`);
  assert.equal(salePrep.assetUrl, `${PUBLIC}/a/${salePrep.token}.png#i`);
  assert.equal(salePrep.txn, undefined, 'old single-txn field is gone');
  assert.equal(salePrep.txns.length, 2, 'buyer signs two transactions');
  const payTxn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(salePrep.txns[0], 'base64')));
  const optInTxn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(salePrep.txns[1], 'base64')));
  assert.equal(payTxn.type, 'pay');
  assert.equal(payTxn.sender.toString(), buyer);
  assert.equal(payTxn.payment.receiver.toString(), treasury.address);
  assert.equal(payTxn.payment.amount, BigInt(PRICE));
  assert.equal(optInTxn.type, 'axfer');
  assert.equal(optInTxn.sender.toString(), buyer);
  assert.equal(optInTxn.assetTransfer.receiver.toString(), buyer);
  assert.equal(optInTxn.assetTransfer.amount, 0n);
  assert.equal(optInTxn.assetTransfer.assetIndex, BigInt(drawnAsset.assetId));
  const firstAttempt = mintStore.state.attempts[salePrep.attemptId];
  const transferTxn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(firstAttempt.transferTxn, 'base64')));
  assert.equal(transferTxn.type, 'axfer');
  assert.equal(transferTxn.sender.toString(), treasury.address);
  assert.equal(transferTxn.assetTransfer.receiver.toString(), buyer);
  assert.equal(transferTxn.assetTransfer.amount, 1n);
  assert.equal(transferTxn.assetTransfer.assetIndex, BigInt(drawnAsset.assetId));
  const saleGroupId = Buffer.from(payTxn.group).toString('base64');
  assert.equal(payTxn.group.length, 32);
  assert.equal(Buffer.from(optInTxn.group).toString('base64'), saleGroupId);
  assert.equal(Buffer.from(transferTxn.group).toString('base64'), saleGroupId);
  assert.equal(firstAttempt.groupId, saleGroupId);
  assert.equal(firstAttempt.paymentTxnId, payTxn.txID());
  assert.equal(firstAttempt.optinTxnId, optInTxn.txID());
  assert.equal(firstAttempt.transferTxnId, transferTxn.txID());

  // Pera Wallet expects the whole group in one prompt. The buyer signs slots
  // 0 and 1; the treasury transfer slot is shown but marked with no signers.
  assert.equal(salePrep.groupTxns.length, 3, 'wallet gets the full 3-txn atomic group');
  assert.deepEqual(salePrep.signerIndexes, [0, 1], 'buyer signs payment and opt-in only');
  const salePera = buildPeraSignRequest(salePrep, buyer);
  assert.equal(salePera.groups.length, 1);
  assert.equal(salePera.groups[0].length, 3, 'one Pera prompt contains all three transactions');
  assert.deepEqual(
    salePera.groups[0].map((item) => item.signers.length),
    [1, 1, 0],
    'treasury transfer slot has an empty signers list'
  );
  assert.equal(salePera.groups[0][2].txn.txID(), firstAttempt.transferTxnId);
  assert.equal(salePera.expected, 2, 'buyer signs two slots');

  await assert.rejects(
    () => saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC }),
    (err) => err.code === 'MINT_IN_PROGRESS'
  );
  assert.equal((await saleMinter.getState('real')).inProgress, true);
  assert.equal(sent.length, 1 + Math.ceil(415 / 16), 'prepare sends nothing');

  // Bad signing data is rejected and the attempt goes back to pending.
  const buyerSigned = signFor(buyerAccount, salePrep.txns);
  await assert.rejects(
    () => saleMinter.submit({ mode: 'real', attemptId: salePrep.attemptId, signedTxns: 'nope' }),
    (err) => err.code === 'MISSING_SIGNED_TXN'
  );
  await assert.rejects(
    () =>
      saleMinter.submit({
        mode: 'real',
        attemptId: salePrep.attemptId,
        signedTxns: [Buffer.from('not-a-transaction').toString('base64'), buyerSigned[1]],
      }),
    (err) => err.code === 'BAD_SIGNED_TXN'
  );
  const otherAccount = algosdk.generateAccount();
  await assert.rejects(
    () =>
      saleMinter.submit({
        mode: 'real',
        attemptId: salePrep.attemptId,
        signedTxns: signFor(otherAccount, salePrep.txns),
      }),
    (err) => err.code === 'BAD_SIGNATURE'
  );
  assert.equal((await saleMinter.getState('real')).inProgress, true, 'bad signature leaves attempt pending');

  // A payment that does not match the price is refused and nothing is sent.
  mintStore.state.attempts[salePrep.attemptId].priceMicroAlgos = PRICE + 1;
  const sentBeforeTamper = sent.length;
  await assert.rejects(
    () => saleMinter.submit({ mode: 'real', attemptId: salePrep.attemptId, signedTxns: buyerSigned }),
    (err) => err.code === 'TXN_MISMATCH'
  );
  assert.equal(sent.length, sentBeforeTamper, 'tampered payment is never sent');
  assert.equal(mintStore.state.attempts[salePrep.attemptId], undefined, 'tampered attempt is dropped');
  assert.equal((await saleMinter.getState('real')).minted, 0);

  // Fresh attempt for a valid purchase.
  const goodPrep = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  const goodAttempt = mintStore.state.attempts[goodPrep.attemptId];
  const goodSigned = signFor(buyerAccount, goodPrep.txns);
  // Pod Treat seeds saved on this card before adoption wait for the buyer.
  mintStore.state.care ||= {};
  mintStore.state.care[String(goodPrep.token)] = {
    tokenId: goodPrep.token,
    pod: { bond: 4, xp: 3, seeds: 9, visitors: {}, supported: {} },
  };
  const buyerSeedsBefore = mintStore.state.profiles?.[buyer]?.seeds || 0;
  const sentBeforeSale = sent.length;
  const sale = await saleMinter.submit({
    mode: 'real',
    attemptId: goodPrep.attemptId,
    signedTxns: goodSigned,
  });
  assert.equal(sent.length, sentBeforeSale + 1, 'one send call for the group');
  const group = sent[sent.length - 1];
  assert.equal(group.blobs.length, 3, 'payment + opt-in + transfer sent as one group');
  const sentPay = algosdk.decodeSignedTransaction(new Uint8Array(group.blobs[0]));
  const sentOptIn = algosdk.decodeSignedTransaction(new Uint8Array(group.blobs[1]));
  const sentTransfer = algosdk.decodeSignedTransaction(new Uint8Array(group.blobs[2]));
  const sentGroupId = Buffer.from(sentPay.txn.group).toString('base64');
  assert.equal(sentGroupId, goodAttempt.groupId);
  assert.equal(Buffer.from(sentOptIn.txn.group).toString('base64'), sentGroupId);
  assert.equal(Buffer.from(sentTransfer.txn.group).toString('base64'), sentGroupId);
  assert.equal(sentPay.txn.type, 'pay');
  assert.equal(sentPay.txn.sender.toString(), buyer);
  assert.equal(sentPay.txn.payment.receiver.toString(), treasury.address);
  assert.equal(sentPay.txn.payment.amount, BigInt(PRICE));
  assert.equal(sentPay.txn.txID(), goodAttempt.paymentTxnId);
  assert.equal(sentOptIn.txn.txID(), goodAttempt.optinTxnId);
  assert.equal(sentTransfer.txn.type, 'axfer');
  assert.equal(sentTransfer.txn.sender.toString(), treasury.address);
  assert.equal(sentTransfer.txn.assetTransfer.receiver.toString(), buyer);
  assert.equal(sentTransfer.txn.assetTransfer.amount, 1n);
  assert.equal(sentTransfer.txn.assetTransfer.assetIndex, BigInt(goodAttempt.assetId));
  assert.equal(sentTransfer.txn.txID(), goodAttempt.transferTxnId);
  verifySignedTxn(Buffer.from(group.blobs[2]).toString('base64'), {
    txnId: goodAttempt.transferTxnId,
    address: treasury.address,
  });
  assert.equal(sale.minted.token, goodPrep.token);
  assert.equal(sale.minted.assetId, goodAttempt.assetId);
  assert.equal(sale.minted.txId, goodAttempt.transferTxnId);
  assert.equal(sale.minted.paymentTxId, goodAttempt.paymentTxnId);
  assert.equal(sale.minted.priceMicroAlgos, PRICE);
  assert.equal(sale.minted.owner, buyer);
  assert.equal(sale.minted.mode, 'real');
  assert.equal(sale.minted.network, 'testnet');
  assert.equal(sale.minted.confirmedRound, '5011');
  assert.equal(sale.state.minted, 1);
  assert.equal(sale.state.remaining, 419);
  assert.equal(sale.state.inProgress, false);
  assert.equal(sale.state.mints.length, 1);
  assert.equal(mintStore.state.attempts[goodPrep.attemptId], undefined);
  assert.equal(saleMinter.metadataBaseForToken(goodPrep.token), PUBLIC);
  assert.equal(sale.podTreatSeeds, 9, 'sale response reports the saved pod Treat seeds paid to the buyer');
  assert.equal(sale.minted.podTreatSeeds, 9);
  assert.equal(mintStore.state.profiles[buyer].seeds, buyerSeedsBefore + 9, 'buyer seed balance gets the saved pod Treat seeds');
  assert.equal(mintStore.state.seedAwards[`podtreat:${goodPrep.token}`].amount, 9);
  assert.equal(mintStore.state.care[String(goodPrep.token)].pod.seedPaid.amount, 9);

  const cancelPrep = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.notEqual(cancelPrep.token, goodPrep.token, 'sold pal is never drawn again');
  const soldHeld = await saleMinter.holdingsFor(buyer, [String(goodAttempt.assetId)]);
  assert.deepEqual(soldHeld.tokenIds, [goodPrep.token], 'a sold pal in the wallet maps to its token id');
  const unsoldAssetId = String(mintStore.state.assets[String(cancelPrep.token)].assetId);
  const unsoldHeld = await saleMinter.holdingsFor(treasury.address, [unsoldAssetId]);
  assert.deepEqual(
    unsoldHeld.tokenIds,
    [cancelPrep.token],
    'a minted pal still held by the treasury counts as an on-chain holding'
  );
  assert.equal((await saleMinter.cancel({ mode: 'real', attemptId: cancelPrep.attemptId })).cancelled, true);
  assert.equal((await saleMinter.getState('real')).inProgress, false);

  // Sell the rest: every pal leaves exactly once, then the box is sold out.
  const soldTokens = new Set([goodPrep.token]);
  let guard = 0;
  let sawSevenAlgo = false;
  let sawTopPrice = false;
  while ((await saleMinter.getState('real')).minted < 420) {
    guard += 1;
    assert.ok(guard <= 420, 'no extra draws after all tokens are sold');
    const soldBefore = mintStore.state.mints.real.length;
    const expectedPrice = salePriceInfo(soldBefore, 420, PRICE).priceMicroAlgos;
    const p = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
    assert.equal(p.priceMicroAlgos, String(expectedPrice), `price at ${soldBefore} sold`);
    const loopPay = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(p.txns[0], 'base64')));
    assert.equal(loopPay.payment.amount, BigInt(expectedPrice), 'payment matches ladder price');
    if (soldBefore === 21) {
      assert.equal(expectedPrice, 7_000_000);
      sawSevenAlgo = true;
    }
    if (soldBefore === 399) {
      assert.equal(expectedPrice, 43_000_000);
      sawTopPrice = true;
    }
    assert.ok(!soldTokens.has(p.token), `token ${p.token} is drawn only once`);
    const s = await saleMinter.submit({
      mode: 'real',
      attemptId: p.attemptId,
      signedTxns: signFor(buyerAccount, p.txns),
    });
    assert.equal(s.minted.token, p.token);
    assert.equal(s.minted.assetId, mintStore.state.assets[String(p.token)].assetId);
    assert.equal(s.minted.priceMicroAlgos, expectedPrice);
    soldTokens.add(p.token);
  }
  assert.ok(sawSevenAlgo, 'the 22nd pal costs 7 ALGO');
  assert.ok(sawTopPrice, 'the last 21 pals cost 43 ALGO');
  assert.equal(soldTokens.size, 420, 'all 420 tokens sold exactly once');
  const finalState = await saleMinter.getState('real');
  assert.equal(finalState.soldOut, true);
  assert.equal(finalState.remaining, 0);
  const soldOutInfo = saleMinter.saleInfo();
  assert.equal(soldOutInfo.sold, 420);
  assert.equal(soldOutInfo.priceAlgo, 43);
  assert.equal(soldOutInfo.leftAtPrice, 0);
  assert.equal(soldOutInfo.nextPriceAlgo, null);
  await assert.rejects(
    () => saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC }),
    (err) => err.code === 'SOLD_OUT'
  );
  pass('sale group: pay + opt-in + treasury transfer in one atomic group; sold pals never return; 420 cap holds');

  // 4a. Crossing a price group raises new checkouts, while an open checkout keeps its quoted price.
  const ladderStore = await createStore(path.join(tempDir, 'price-ladder.json'));
  for (let id = 1; id <= 23; id += 1) {
    ladderStore.state.assets[String(id)] = {
      token: id,
      assetId: String(880000 + id),
      txId: `ladder-${id}`,
      confirmedRound: '1',
      metadataBase: PUBLIC,
      mintedAt: new Date().toISOString(),
    };
  }
  for (let id = 1; id <= 20; id += 1) {
    ladderStore.state.mints.real.push({
      token: id,
      assetId: String(880000 + id),
      owner: buyer,
      network: 'testnet',
      mode: 'real',
      priceMicroAlgos: PRICE,
      mintedAt: new Date().toISOString(),
    });
  }
  await ladderStore.save();
  const ladderMinter = createMinter({
    store: ladderStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  const atTwenty = ladderMinter.saleInfo();
  assert.equal(atTwenty.sold, 20);
  assert.equal(atTwenty.priceMicroAlgos, PRICE);
  assert.equal(atTwenty.leftAtPrice, 1);
  assert.equal(atTwenty.nextPriceMicroAlgos, PRICE + 2_000_000);
  const ladderPrep = await ladderMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.equal(ladderPrep.priceMicroAlgos, String(PRICE));
  const ladderPay = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(ladderPrep.txns[0], 'base64')));
  assert.equal(ladderPay.payment.amount, BigInt(PRICE));
  const otherToken = [21, 22, 23].find((id) => id !== ladderPrep.token);
  ladderStore.state.mints.real.push({
    token: otherToken,
    assetId: String(880000 + otherToken),
    owner: buyer,
    network: 'testnet',
    mode: 'real',
    priceMicroAlgos: PRICE,
    mintedAt: new Date().toISOString(),
  });
  await ladderStore.save();
  assert.equal(ladderMinter.saleInfo().priceMicroAlgos, PRICE + 2_000_000, 'next checkout sees 7 ALGO');
  const ladderSale = await ladderMinter.submit({
    mode: 'real',
    attemptId: ladderPrep.attemptId,
    signedTxns: signFor(buyerAccount, ladderPrep.txns),
  });
  assert.equal(ladderSale.minted.priceMicroAlgos, PRICE, 'open checkout keeps its quoted 5 ALGO');
  const afterCross = await ladderMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.equal(afterCross.priceMicroAlgos, String(PRICE + 2_000_000), 'new checkout after crossing costs 7 ALGO');
  await ladderMinter.cancel({ mode: 'real', attemptId: afterCross.attemptId });
  pass('price ladder crossing: open checkout keeps its price, the next checkout costs 7 ALGO');

  // 4b. a sale that landed on chain but lost its ledger write (server restart
  // or a failed confirmation poll) is recovered instead of staying locked.
  const recoverStore = await createStore(path.join(tempDir, 'recover.json'));
  recoverStore.state.assets['77'] = {
    token: 77,
    assetId: '777777',
    txId: 'recover-mint-77',
    confirmedRound: '1',
    metadataBase: PUBLIC,
    mintedAt: new Date().toISOString(),
  };
  await recoverStore.save();
  const recoverMinter = createMinter({
    store: recoverStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  const recoverBuyer = algosdk.generateAccount().addr.toString();
  const recoverPrep = await recoverMinter.prepare({ mode: 'real', address: recoverBuyer, baseUrl: PUBLIC });
  const recoverAttempt = recoverStore.state.attempts[recoverPrep.attemptId];
  recoverAttempt.status = 'submitting';
  recoverAttempt.startedAt = Date.now();
  await recoverStore.save();
  pending.set(recoverAttempt.transferTxnId, { confirmedRound: 6010n, poolError: '' });
  const recovered = await recoverMinter.getState('real');
  assert.equal(recovered.minted, 1, 'confirmed transfer is recorded as a sale');
  assert.equal(recovered.inProgress, false, 'stuck lock is cleared');
  assert.equal(recovered.mints[0].token, 77);
  assert.equal(recovered.mints[0].owner, recoverBuyer);
  assert.equal(recovered.mints[0].txId, recoverAttempt.transferTxnId);
  assert.equal(recovered.mints[0].confirmedRound, '6010');
  assert.equal(recoverStore.state.attempts[recoverPrep.attemptId], undefined);
  // Fallback when the node no longer returns the transaction: the buyer holds the pal.
  recoverStore.state.assets['78'] = {
    token: 78,
    assetId: '777778',
    txId: 'recover-mint-78',
    confirmedRound: '1',
    metadataBase: PUBLIC,
    mintedAt: new Date().toISOString(),
  };
  await recoverStore.save();
  const recoverHolder = algosdk.generateAccount().addr.toString();
  const recoverPrep2 = await recoverMinter.prepare({ mode: 'real', address: recoverHolder, baseUrl: PUBLIC });
  const recoverAttempt2 = recoverStore.state.attempts[recoverPrep2.attemptId];
  recoverAttempt2.status = 'submitting';
  recoverAttempt2.startedAt = Date.now();
  await recoverStore.save();
  stubHoldings.set(recoverHolder, [{ assetId: 777778, amount: 1n }]);
  const recoveredHolding = await recoverMinter.getState('real');
  assert.equal(recoveredHolding.minted, 2, 'holding the pal counts as a confirmed sale');
  assert.equal(recoveredHolding.inProgress, false);
  assert.equal(recoveredHolding.mints[1].token, 78);
  stubHoldings.delete(recoverHolder);
  pass('stuck sale with a confirmed transfer is recovered from the chain and the lock is cleared');

  // 5. sales stay closed without a treasury wallet or without minted pals
  const emptyStore = await createStore(path.join(tempDir, 'empty.json'));
  const noTreasuryMinter = createMinter({
    store: emptyStore,
    collection,
    network: config.network,
    algod: stubAlgod,
  });
  assert.equal(noTreasuryMinter.saleInfo().ready, false);
  assert.equal(noTreasuryMinter.saleInfo().treasuryAddress, null);
  await assert.rejects(
    () => noTreasuryMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC }),
    (err) => err.code === 'TREASURY_MISSING' && err.status === 503
  );
  const noMintStore = await createStore(path.join(tempDir, 'nomint.json'));
  const noMintMinter = createMinter({
    store: noMintStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
  });
  assert.equal(noMintMinter.saleInfo().ready, false);
  await assert.rejects(
    () => noMintMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC }),
    (err) => err.code === 'NOT_MINTED' && err.status === 503
  );
  await assert.rejects(
    () => noMintMinter.prepare({ mode: 'real', address: 'not-a-wallet', baseUrl: PUBLIC }),
    (err) => err.code === 'BAD_ADDRESS' && err.status === 400
  );
  pass('sales closed without treasury (TREASURY_MISSING) or minted registry (NOT_MINTED); bad address rejected');

  // 6. HTTP sale flow on the live TestNet node: seed the registry, then buy
  for (let id = 1; id <= 420; id += 1) {
    store.state.assets[String(id)] = {
      token: id,
      assetId: String(700000 + id),
      txId: `seed-${id}`,
      confirmedRound: '1',
      metadataBase: PUBLIC,
      mintedAt: new Date().toISOString(),
    };
  }
  await store.save();

  const liveConfig = await call('GET', '/api/config');
  assert.equal(liveConfig.json.sale.ready, true);
  assert.equal(liveConfig.json.sale.mintedCount, 420);
  assert.equal(liveConfig.json.sale.treasuryAddress, treasury.address);

  const adminOverview = await call('GET', '/api/admin/overview');
  assert.equal(adminOverview.status, 200);
  assert.equal(adminOverview.json.collection.total, 420);
  assert.equal(adminOverview.json.collection.treasuryAddress, treasury.address);
  assert.equal(adminOverview.json.treasury.address, treasury.address);
  assert.ok(Array.isArray(adminOverview.json.treasury.assets));
  assert.equal(typeof adminOverview.json.games.totalXp, 'number');
  assert.equal(typeof adminOverview.json.games.rankedCards, 'number');
  pass('admin overview: collection, games and treasury holdings');

  const httpPrep = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(httpPrep.status, 200, JSON.stringify(httpPrep.json));
  assert.equal(httpPrep.json.txns.length, 2);
  assert.equal(httpPrep.json.metadataUrl, `${PUBLIC}/a/${httpPrep.json.token}.png#i`);
  assert.equal(httpPrep.json.assetUrl, `${PUBLIC}/a/${httpPrep.json.token}.png#i`);
  assert.equal(httpPrep.json.assetId, store.state.assets[String(httpPrep.json.token)].assetId);
  const httpPay = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(httpPrep.json.txns[0], 'base64')));
  const httpOptIn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(httpPrep.json.txns[1], 'base64')));
  assert.equal(httpPay.payment.receiver.toString(), treasury.address);
  assert.equal(httpPay.payment.amount, BigInt(PRICE));
  assert.equal(Buffer.from(httpPay.group).toString('base64'), Buffer.from(httpOptIn.group).toString('base64'));
  assert.ok(httpPay.firstValid >= 1n, 'live TestNet params used');

  const httpBlocked = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(httpBlocked.status, 409);
  assert.equal(httpBlocked.json.error.code, 'MINT_IN_PROGRESS');
  const httpState = await call('GET', '/api/state?mode=real');
  assert.equal(httpState.json.inProgress, true);
  assert.equal(httpState.json.minted, 0);

  const badBlob = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: httpPrep.json.attemptId,
    signedTxns: [Buffer.from('not-a-transaction').toString('base64'), httpPrep.json.txns[1]],
  });
  assert.equal(badBlob.status, 400);
  assert.equal(badBlob.json.error.code, 'BAD_SIGNED_TXN');
  assert.throws(() => verifySignedTxn('', { txnId: httpPay.txID(), address: buyer }));

  const wrongSigner = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: httpPrep.json.attemptId,
    signedTxns: signFor(otherAccount, httpPrep.json.txns),
  });
  assert.equal(wrongSigner.status, 400);
  assert.equal(wrongSigner.json.error.code, 'BAD_SIGNATURE');
  assert.equal((await call('GET', '/api/state?mode=real')).json.inProgress, true, 'wrong signer leaves attempt pending');

  // Legitimately signed by the (unfunded) buyer: TestNet must reject, slot is released.
  const liveReject = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: httpPrep.json.attemptId,
    signedTxns: signFor(buyerAccount, httpPrep.json.txns),
  });
  assert.equal(liveReject.status, 502, JSON.stringify(liveReject.json));
  assert.equal(liveReject.json.error.code, 'SUBMIT_FAILED');
  const afterLiveReject = await call('GET', '/api/state?mode=real');
  assert.equal(afterLiveReject.json.inProgress, false, 'slot released after node rejection');
  assert.equal(afterLiveReject.json.minted, 0);

  const pending2 = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(pending2.status, 200, JSON.stringify(pending2.json));
  const cancelRes = await call('POST', '/api/mint/cancel', { mode: 'real', attemptId: pending2.json.attemptId });
  assert.equal(cancelRes.status, 200);
  assert.equal(cancelRes.json.cancelled, true);
  assert.equal((await call('GET', '/api/state?mode=real')).json.inProgress, false);
  pass('HTTP sale flow: lock, bad signature, wrong signer, live TestNet rejection releases the slot, cancel');

  // 7. address validation + account endpoint
  assert.equal((await call('POST', '/api/mint/prepare', { mode: 'real', address: 'nope' })).status, 400);
  const accountRes = await call('GET', `/api/account/${buyer}`);
  assert.equal(accountRes.status, 200);
  assert.equal(accountRes.json.address, buyer);
  assert.ok(BigInt(accountRes.json.spendableMicroAlgos) >= 0n);
  assert.equal((await call('GET', '/api/holder/999')).status, 400);
  assert.equal((await call('GET', '/api/holder/not-a-number')).status, 400);
  pass('wallet address validation and balance endpoint');

  // 8. demo mode is removed: no demo route, and demo requests need a wallet
  const demoPrep = await call('POST', '/api/mint/prepare', { mode: 'demo' });
  assert.equal(demoPrep.status, 400);
  assert.equal(demoPrep.json.error.code, 'BAD_ADDRESS');
  assert.equal((await call('POST', '/api/demo/reset')).status, 404);
  const demoState = await call('GET', '/api/state?mode=demo');
  assert.equal(demoState.status, 200);
  assert.equal(demoState.json.minted, 0, 'state always comes from the real ledger');
  assert.equal(demoState.json.mode, 'real');
  assert.equal('demo' in demoState.json.mints, false, 'no demo box in state');
  const demoBoard = await call('GET', '/api/leaderboard?mode=demo');
  assert.equal(demoBoard.status, 200);
  assert.equal(demoBoard.json.mode, 'real', 'leaderboard is real only');
  pass('demo mode is removed: no demo reset route, demo mints need a wallet, state and leaderboard are real only');

  // 9. client-supplied public origin when PUBLIC_BASE_URL is not set (reverse proxy case)
  const proxyRuntime = await buildRuntime({
    env: { ...process.env, ...cleanEnv, PUBLIC_BASE_URL: '' },
    stateFile: path.join(tempDir, 'proxy.json'),
  });
  const proxyServer = await new Promise((resolve) => {
    const s = proxyRuntime.app.listen(0, '127.0.0.1', () => resolve(s));
    s.keepAliveTimeout = 300000;
    s.headersTimeout = 310000;
  });
  const proxyBase = `http://127.0.0.1:${proxyServer.address().port}`;
  try {
    const publicOrigin = 'https://nugz.example';
    await fetch(`${proxyBase}/api/config?base=${encodeURIComponent(publicOrigin)}`);
    const proxySentBefore = sent.length;
    const proxyMint = await mintCollection({
      store: proxyRuntime.store,
      collection,
      algod: stubAlgod,
      treasury,
      baseUrl: publicOrigin,
      limit: 3,
    });
    assert.equal(proxyMint.minted, 3);
    assert.equal(sent.length, proxySentBefore + 1);
    const proxyGroup = sent[sent.length - 1];
    const proxyCreate = algosdk.decodeSignedTransaction(new Uint8Array(proxyGroup.blobs[0])).txn;
    assert.equal(proxyCreate.assetConfig.assetURL, `${publicOrigin}/a/1.png#i`);
    assert.equal(proxyCreate.assetConfig.manager.toString(), treasury.address);
    assert.equal(proxyCreate.assetConfig.reserve.toString(), treasury.address);
    assert.equal(proxyRuntime.store.state.assets['1'].metadataBase, publicOrigin);
    const proxiedMetaBytes = Buffer.from(await (await fetch(`${proxyBase}/m/1.json`)).arrayBuffer());
    const proxiedMeta = JSON.parse(proxiedMetaBytes.toString('utf8'));
    assert.equal(proxiedMeta.image, `${publicOrigin}/a/1.png`);
    assert.equal(proxiedMeta.external_url, `${publicOrigin}/?nug=1#nug-1`);
    const proxyNote = JSON.parse(Buffer.from(proxyCreate.note).toString('utf8'));
    assert.equal(proxyNote.standard, 'arc69');
    assert.equal(proxyNote.external_url, `${publicOrigin}/?nug=1#nug-1`);
    assert.equal(
      Buffer.from(proxyCreate.assetConfig.assetMetadataHash).toString('hex'),
      art1Hash,
      'asset metadata hash matches the image for the minted origin'
    );
    const proxyAccount = algosdk.generateAccount();
    const preparedRes = await fetch(`${proxyBase}/api/mint/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'real', address: proxyAccount.addr.toString(), baseUrl: publicOrigin }),
    });
    const preparedJson = await preparedRes.json();
    assert.equal(preparedRes.status, 200, JSON.stringify(preparedJson));
    const proxyToken = preparedJson.token;
    assert.ok([1, 2, 3].includes(proxyToken), 'draws only from minted registry');
    assert.equal(preparedJson.assetId, proxyRuntime.store.state.assets[String(proxyToken)].assetId);
    assert.equal(preparedJson.metadataUrl, `${publicOrigin}/a/${proxyToken}.png#i`);
    assert.equal(preparedJson.assetUrl, `${publicOrigin}/a/${proxyToken}.png#i`);
    const preparedMetaBytes = Buffer.from(await (await fetch(`${proxyBase}/m/${proxyToken}.json`)).arrayBuffer());
    const preparedMeta = JSON.parse(preparedMetaBytes.toString('utf8'));
    assert.equal(preparedMeta.image, `${publicOrigin}/a/${proxyToken}.png`);
    await fetch(`${proxyBase}/api/mint/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'real', attemptId: preparedJson.attemptId }),
    });
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  pass('client public origin is used through a reverse proxy and matches the on-chain ARC-69 note');

  // 10. online ledger: Upstash REST storage keeps registry and sales across restarts
  const fakeRedis = new Map();
  let redisCalls = 0;
  let failNextSet = false;
  const fakeFetch = async (url, options = {}) => {
    redisCalls += 1;
    assert.equal(url, 'https://fake.upstash.io');
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, 'Bearer test-token');
    const [cmd, key, value] = JSON.parse(options.body);
    if (cmd === 'GET') {
      return { ok: true, status: 200, text: async () => JSON.stringify({ result: fakeRedis.get(key) ?? null }) };
    }
    assert.equal(cmd, 'SET');
    if (failNextSet) {
      failNextSet = false;
      return { ok: false, status: 500, text: async () => JSON.stringify({ error: 'temporary failure' }) };
    }
    fakeRedis.set(key, value);
    return { ok: true, status: 200, text: async () => JSON.stringify({ result: 'OK' }) };
  };
  const upstashRemote = createUpstashRemote({
    url: 'https://fake.upstash.io/',
    token: 'test-token',
    key: 'toke-pals:ledger',
    fetchImpl: fakeFetch,
  });
  assert.equal(fakeRedis.size, 0, 'online store is empty at first');
  const onlineStore = await createStore(null, { remote: upstashRemote });
  assert.equal(onlineStore.remote, true);
  assert.equal(onlineStore.state.mints.real.length, 0);
  assert.deepEqual(onlineStore.state.assets, {});
  assert.ok(fakeRedis.has('toke-pals:ledger'), 'empty ledger is created in the online store');

  const onlineMinter = createMinter({
    store: onlineStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  onlineStore.state.assets['42'] = {
    token: 42,
    assetId: '987654321',
    txId: 'online-mint-42',
    confirmedRound: '1',
    metadataBase: PUBLIC,
    mintedAt: new Date().toISOString(),
  };
  await onlineStore.save();
  const onlineDraw = await onlineMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.equal(onlineDraw.token, 42, 'only the minted pal can be drawn');
  const onlineSale = await onlineMinter.submit({
    mode: 'real',
    attemptId: onlineDraw.attemptId,
    signedTxns: signFor(buyerAccount, onlineDraw.txns),
  });
  assert.equal(onlineSale.state.minted, 1);
  assert.equal(onlineSale.minted.token, 42);
  assert.equal(onlineSale.minted.assetId, '987654321');
  const savedAfterSale = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  assert.equal(savedAfterSale.version, 2);
  assert.equal(savedAfterSale.mints.real.length, 1);

  // A restart opens a fresh store from the same online data.
  const restartedStore = await createStore(null, { remote: upstashRemote });
  assert.equal(restartedStore.state.mints.real.length, 1);
  assert.equal(restartedStore.state.mints.real[0].token, 42);
  assert.equal(restartedStore.state.mints.real[0].assetId, '987654321');
  assert.equal(restartedStore.state.assets['42'].assetId, '987654321');
  assert.equal(Object.keys(restartedStore.state.attempts).length, 0, 'no stale attempts after restart');
  restartedStore.state.assets['43'] = {
    token: 43,
    assetId: '987654322',
    txId: 'online-mint-43',
    confirmedRound: '1',
    metadataBase: PUBLIC,
    mintedAt: new Date().toISOString(),
  };
  await restartedStore.save();
  const restartedMinter = createMinter({
    store: restartedStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  const afterRestart = await restartedMinter.getState('real');
  assert.equal(afterRestart.minted, 1);
  assert.equal(afterRestart.remaining, 419);
  const retryDraw = await restartedMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.equal(retryDraw.token, 43, 'restart keeps the sold pal out of the draw');
  assert.equal((await restartedMinter.cancel({ mode: 'real', attemptId: retryDraw.attemptId })).cancelled, true);
  // One failed online write is retried and the sale still completes.
  failNextSet = true;
  const callsBefore = redisCalls;
  const retryPrep = await restartedMinter.prepare({ address: buyer, baseUrl: PUBLIC });
  assert.equal(retryPrep.token, 43, 'the unsold pal is drawn again');
  const retryDone = await restartedMinter.submit({
    attemptId: retryPrep.attemptId,
    signedTxns: signFor(buyerAccount, retryPrep.txns),
  });
  assert.equal(retryDone.state.minted, 2);
  assert.ok(redisCalls >= callsBefore + 3, 'a failed online save is retried');
  const lastSaved = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  assert.equal(lastSaved.mints.real.length, 2, 'final state reached the online store');
  // An operator tool (mint_all.js) adds a pal to the online ledger; the
  // running server sees it on its next locked call and does not overwrite it.
  const externalLedger = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  externalLedger.assets['44'] = {
    token: 44,
    assetId: '987654324',
    txId: 'external-mint-44',
    confirmedRound: '1',
    metadataBase: PUBLIC,
    mintedAt: new Date().toISOString(),
  };
  fakeRedis.set('toke-pals:ledger', JSON.stringify(externalLedger));
  const seenAssets = await restartedStore.withLock(() => Object.keys(restartedStore.state.assets));
  assert.ok(seenAssets.includes('44'), 'server refreshes the online ledger before a locked task');
  await restartedStore.withLock(async () => {
    restartedStore.state.assets['45'] = { token: 45, assetId: '987654325', txId: 'server-mint-45', confirmedRound: '1', metadataBase: PUBLIC, mintedAt: new Date().toISOString() };
    await restartedStore.save();
  });
  const merged = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  assert.ok(merged.assets['44'] && merged.assets['45'], 'server save keeps pals minted by another tool');
  pass('online ledger (Upstash REST) stores the mint registry and sales, retries failed saves, survives a restart, and picks up external mints');

  // 11. metadata URL length guard
  let threw = false;
  try {
    collection.arc69ForMint(1, 'https://' + 'a'.repeat(90) + '.example.com');
  } catch (err) {
    threw = /at most 96/.test(err.message);
  }
  assert.ok(threw, 'long asset URL rejected');
  pass('asset URL over 96 bytes is rejected with a clear error');

  // 12. NFT holdings: on-chain asset ids map to Toke Pal token ids
  const mappedTokens = tokensFromAssetHoldings(
    [
      { token: 3, assetId: '333' },
      { token: 1, assetId: '111' },
      { token: 2, assetId: '222' },
      { token: 4, assetId: null },
    ],
    ['222', 333, '999']
  );
  assert.deepEqual(mappedTokens, [2, 3], 'held asset ids map to token ids, ignoring unknown or missing ones');
  const emptyHoldings = await call('GET', `/api/holdings/${buyer}`);
  assert.equal(emptyHoldings.status, 200, JSON.stringify(emptyHoldings.json));
  assert.deepEqual(emptyHoldings.json.tokenIds, []);
  assert.equal((await call('GET', '/api/holdings/not-an-address')).status, 400);
  pass('holdings endpoint maps wallet assets to owned cards and rejects bad addresses');

  // 13. every pal has a unique Signature Move, and move mods change physics
  const moveNames = PAL_SLUGS.map((slug) => signatureMoveFor(slug)?.name);
  assert.equal(Object.keys(SIGNATURE_MOVES).length, PAL_SLUGS.length, 'all ten pals have a move');
  assert.equal(new Set(moveNames).size, PAL_SLUGS.length, 'move names are unique');
  assert.ok(moveNames.every((name) => typeof name === 'string' && name.length > 0));
  const testArena = { x: 0, y: 0, w: 960, h: 540 };
  const makeLayout = (syrup) => ({
    bowl: { x: 900, y: 500 },
    bumpers: [],
    seeds: [{ x: 190, y: 100, taken: false }],
    golden: null,
    boosts: [],
    sticky: syrup ? [{ x: 100, y: 100, r: 200 }] : [],
    portals: [],
    portalCool: 0,
  });
  const slow = { x: 100, y: 100, vx: 600, vy: 0 };
  const fast = { x: 100, y: 100, vx: 600, vy: 0 };
  const slowLayout = makeLayout(true);
  const fastLayout = makeLayout(true);
  let slowSticky = false;
  let fastSticky = false;
  for (let i = 0; i < 20; i += 1) {
    slowSticky = stepPal(slow, slowLayout, testArena, 1 / 60, null, null).sticky || slowSticky;
    fastSticky = stepPal(fast, fastLayout, testArena, 1 / 60, null, { ignoreSticky: true }).sticky || fastSticky;
  }
  assert.ok(slowSticky, 'unsheltered pal feels the syrup');
  assert.equal(fastSticky, false, 'no syrup event while shielded');
  assert.ok(fast.vx > slow.vx * 2, 'syrup shield keeps speed');
  const plain = { x: 100, y: 100, vx: 600, vy: 0 };
  const magnet = { x: 100, y: 100, vx: 600, vy: 0 };
  const plainEvents = stepPal(plain, makeLayout(false), testArena, 1 / 60, null, null);
  const magnetEvents = stepPal(magnet, makeLayout(false), testArena, 1 / 60, null, { seedGrab: 56 });
  assert.equal(plainEvents.seeds.length, 0, 'normal grab misses a seed 80 px away');
  assert.equal(magnetEvents.seeds.length, 1, 'Tail Chase grabs the seed from farther away');
  pass('ten unique Signature Moves and working move physics mods');

  // 14. mastery cap 20 and battle stat scaling
  assert.equal(MASTERY_MAX, 20);
  assert.equal(LEVELS_PER_COOLDOWN, 12);
  assert.equal(HOLO_COOLDOWN_FACTOR, 0.5);
  assert.equal(holoCooldownMs(LEVEL_COOLDOWN_MS, true), LEVEL_COOLDOWN_MS / 2);
  assert.equal(holoCooldownMs(BATTLE_COOLDOWN_MS, false), BATTLE_COOLDOWN_MS);
  assert.equal(COOLDOWN_HOURS, 12);
  assert.equal(BATTLE_COOLDOWN_MINUTES, 60);
  assert.equal(BATTLE_COOLDOWN_MS, 60 * 60 * 1000);
  assert.equal(LEVEL_COOLDOWN_MS, 12 * 60 * 60 * 1000);
  assert.equal(STICKER_FLING_LIVES, 3);
  assert.equal(MASTERY_XP.length, 20);
  assert.equal(levelForXp(0).level, 1);
  assert.equal(levelForXp(120).level, 2);
  assert.equal(levelForXp(1000).level, 5, 'levels 1-5 keep the old XP curve');
  assert.equal(levelForXp(1625).level, 6, 'level 6 needs 25% more XP');
  assert.equal(levelForXp(29250).level, 20, 'level 20 needs 75% more XP per level late');
  assert.equal(levelForXp(29249).level, 19);
  assert.equal(levelForXp(999999).level, 20);
  assert.equal(levelForXp(999999).maxed, true);
  const capNote = collection.arc69ForMint(1, PUBLIC, {
    xp: 999999,
    level: 99,
    wins: 12,
    losses: 4,
    streak: 3,
    bestStreak: 5,
  });
  assert.ok(capNote.bytes.length <= 1024, 'level 20 note fits in 1,024 bytes');
  const capJson = JSON.parse(capNote.bytes.toString('utf8'));
  assert.equal(capJson.properties.level, 20, 'on-chain level is clamped to the cap');
  assert.equal(capJson.properties.bestStreak, 5);
  const tokenOne = collection.getToken(1);
  const lowFighter = buildBattleFighter(tokenOne, 1);
  const maxFighter = buildBattleFighter(tokenOne, 20);
  assert.equal(maxFighter.level, 20);
  assert.ok(maxFighter.maxHp > lowFighter.maxHp, 'higher level has more HP');
  assert.ok(maxFighter.attack > lowFighter.attack, 'higher level has more attack');
  assert.equal(buildBattleFighter(tokenOne, 99).level, 20, 'battle level clamps at 20');
  const sim = simulateBattle(lowFighter, maxFighter, () => 0.5);
  assert.equal(typeof sim.won, 'boolean');
  assert.ok(sim.log.length > 0);
  pass('mastery cap 20, clamped on-chain level, and level-scaled AI battle stats');

  // 15. AI battle server: wins give HSED and a small XP bonus
  const battleStore = await createStore(path.join(tempDir, 'battle.json'));
  battleStore.state.assets['1'] = {
    token: 1,
    assetId: '900001',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/1.png#i`,
  };
  battleStore.state.assets['6'] = {
    token: 6,
    assetId: '900006',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/6.png#i`,
  };
  battleStore.state.assets['4'] = {
    token: 4,
    assetId: '900004',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/4.png#i`,
  };
  battleStore.state.assets['261'] = {
    token: 261,
    assetId: '900261',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/261.png#i`,
  };
  battleStore.state.assets['215'] = {
    token: 215,
    assetId: '900215',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/215.png#i`,
  };
  await battleStore.save();
  const battleHolder = algosdk.generateAccount().addr.toString();
  stubHoldings.set(battleHolder, [
    { assetId: 900001, amount: 1n },
    { assetId: 900004, amount: 1n },
    { assetId: 900006, amount: 1n },
    { assetId: 900215, amount: 1n },
    { assetId: 900261, amount: 1n },
  ]);
  const battleSeeds = createSeedKeeper({
    store: battleStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 1000,
  });
  let battleNow = 1_800_000_000_000;
  const indexerHolders = new Map();
  const indexerFail = new Set();
  const stubIndexer = {
    getAssetHolder: async (assetId) => {
      if (indexerFail.has(String(assetId))) throw new Error('indexer unavailable');
      return indexerHolders.get(String(assetId)) || null;
    },
  };
  const battle = createBattleManager({
    store: battleStore,
    collection,
    algod: stubAlgod,
    treasury,
    config: { publicBaseUrl: PUBLIC },
    network: config.network,
    seeds: battleSeeds,
    indexer: stubIndexer,
    now: () => battleNow,
    rng: () => 0.5,
  });

  // Token 1 loses to AI token 211 with fixed RNG 0.5. No XP and no HSED.
  const sentBeforeBattle = sent.length;
  const realLoss = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    baseUrl: PUBLIC,
  });
  assert.equal(realLoss.mode, 'real');
  assert.equal(realLoss.player.tokenId, 1);
  assert.equal(realLoss.enemy.tokenId, 211, 'RNG picks a different AI token');
  assert.equal(realLoss.enemy.level, 1);
  assert.equal(realLoss.player.arena, BATTLE_ARENAS[Math.floor(0.5 * BATTLE_ARENAS.length)]);
  assert.equal(realLoss.player.homeBonus, false, 'no home bonus when the random arena does not match the hangout');
  assert.equal(realLoss.won, false);
  assert.equal(realLoss.progress.xp, 0, 'battle loss grants no XP');
  assert.equal(realLoss.progress.level, 1, 'battle loss does not raise the level');
  assert.equal(realLoss.progress.battles, 1);
  assert.equal(realLoss.progress.wins, 0);
  assert.equal(realLoss.progress.losses, 1);
  assert.equal(realLoss.progress.streak, 0);
  assert.equal(realLoss.progress.bestStreak, 0);
  assert.equal(realLoss.seedReward.amount, 0);
  assert.equal(realLoss.seedReward.balance, null);
  assert.equal(realLoss.chain.status, 'confirmed');
  assert.ok(realLoss.chain.txId);
  assert.equal(sent.length, sentBeforeBattle + 1, 'battle writes one ARC-69 update');
  const battleUpdate = algosdk.decodeSignedTransaction(new Uint8Array(sent[sent.length - 1].blobs[0])).txn;
  assert.equal(battleUpdate.type, 'acfg');
  assert.equal(battleUpdate.sender.toString(), treasury.address);
  assert.equal(battleUpdate.assetConfig.assetIndex, 900001n);
  assert.equal(battleUpdate.assetConfig.manager.toString(), treasury.address);
  const firstBattleNote = JSON.parse(Buffer.from(battleUpdate.note).toString('utf8'));
  assert.equal(firstBattleNote.properties.wins, 0);
  assert.equal(firstBattleNote.properties.losses, 1);
  assert.equal(firstBattleNote.properties.streak, 0);
  assert.equal(firstBattleNote.properties.bestStreak, 0);
  assert.equal(firstBattleNote.properties.xp, 0);
  assert.equal(firstBattleNote.properties.level, 1);

  // With fixed RNG 0.5 the random arena is Arcade Alley. Token 215 is from
  // Arcade Alley, so it gets the home bonus and beats AI token 210. A win
  // gives HSED and a small XP bonus.
  const sentBeforeWin = sent.length;
  const realWin = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 215,
    baseUrl: PUBLIC,
  });
  assert.equal(realWin.player.tokenId, 215);
  assert.equal(realWin.player.arena, BATTLE_ARENAS[Math.floor(0.5 * BATTLE_ARENAS.length)]);
  assert.equal(realWin.player.homeBonus, true, 'home bonus when the random arena matches the hangout');
  assert.equal(realWin.enemy.tokenId, 210);
  assert.equal(realWin.won, true);
  assert.equal(realWin.progress.xp, BATTLE_WIN_XP, 'battle win grants a small XP bonus');
  assert.equal(realWin.progress.level, 1, 'battle win does not raise the level');
  assert.equal(realWin.progress.wins, 1);
  assert.equal(realWin.progress.losses, 0);
  assert.equal(realWin.progress.streak, 1);
  assert.equal(realWin.progress.bestStreak, 1);
  assert.equal(realWin.seedReward.amount, 10, 'win gives 10 HSED');
  assert.equal(realWin.seedReward.balance, 10);
  assert.equal(realWin.seedReward.error, null);
  assert.equal(battleStore.state.profiles[battleHolder].seeds, 10, 'HSED lands in the wallet seed profile');
  assert.equal(realWin.chain.status, 'confirmed');
  assert.equal(sent.length, sentBeforeWin + 1, 'win updates token 6 ARC-69 note');
  const winTxn = algosdk.decodeSignedTransaction(new Uint8Array(sent[sent.length - 1].blobs[0])).txn;
  assert.equal(winTxn.assetConfig.assetIndex, 900215n);
  const winNote = JSON.parse(Buffer.from(winTxn.note).toString('utf8'));
  assert.equal(winNote.properties.wins, 1);
  assert.equal(winNote.properties.losses, 0);
  assert.equal(winNote.properties.streak, 1);
  assert.equal(winNote.properties.bestStreak, 1);
  assert.equal(winNote.properties.xp, BATTLE_WIN_XP);
  assert.equal(winNote.properties.level, 1);

  // A higher-level card wins more HSED for the same win.
  battleNow += BATTLE_COOLDOWN_MS + 1;
  const levelSix = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 261,
    amount: 500,
    baseUrl: PUBLIC,
  });
  assert.equal(levelSix.progress.level, 3, 'card 6 levels up to Lv 3');
  const leveledWin = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 261,
    baseUrl: PUBLIC,
  });
  assert.equal(leveledWin.won, true);
  assert.equal(leveledWin.player.level, 3);
  assert.equal(leveledWin.seedReward.amount, 16, 'a Lv 3 win pays 16 HSED');
  assert.equal(leveledWin.seedReward.balance, 26, 'the higher reward lands in the seed profile');
  assert.equal(battleStore.state.profiles[battleHolder].seeds, 26);
  assert.equal(BATTLE_WIN_SEEDS_BY_LEVEL.length, MASTERY_MAX, 'one win reward for each level');
  for (let level = 2; level <= MASTERY_MAX; level += 1) {
    assert.ok(
      battleWinSeedsForLevel(level) > battleWinSeedsForLevel(level - 1),
      `win reward grows at level ${level}`
    );
  }
  for (let level = 3; level <= MASTERY_MAX; level += 1) {
    assert.ok(
      battleWinSeedsForLevel(level) - battleWinSeedsForLevel(level - 1) >=
        battleWinSeedsForLevel(level - 1) - battleWinSeedsForLevel(level - 2),
      `win reward step never drops at level ${level}`
    );
  }
  assert.equal(battleWinSeedsForLevel(1), 10);
  assert.equal(battleWinSeedsForLevel(20), 147);
  assert.equal(battleWinSeedsForLevel(99), 147, 'win reward clamps at level 20');
  // Reset card 6 for the XP tests below.
  battleStore.state.progress['6'] = {
    ...battleStore.state.progress['6'],
    xp: 0,
    levelsGained: 0,
    battleCooldownUntil: 0,
  };

  // Sticker Fling XP is the only thing that levels a card.
  const sentBeforeXp = sent.length;
  const xpUp = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    amount: 500,
    baseUrl: PUBLIC,
  });
  assert.equal(xpUp.levelUp, true);
  assert.equal(xpUp.progress.xp, 500);
  assert.equal(xpUp.progress.level, 3);
  assert.equal(xpUp.chain.status, 'confirmed');
  assert.equal(sent.length, sentBeforeXp + 1, 'level-up writes one ARC-69 update');
  const xpNote = JSON.parse(
    Buffer.from(algosdk.decodeSignedTransaction(new Uint8Array(sent[sent.length - 1].blobs[0])).txn.note).toString('utf8')
  );
  assert.equal(xpNote.properties.xp, 500);
  assert.equal(xpNote.properties.level, 3);
  assert.equal(xpNote.properties.losses, 1, 'XP sync keeps the battle record');
  const xpSmall = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    amount: 1,
    baseUrl: PUBLIC,
  });
  assert.equal(xpSmall.levelUp, false);
  assert.equal(xpSmall.chain.status, 'skipped');
  assert.equal(xpSmall.progress.xp, 501);
  assert.equal(sent.length, sentBeforeXp + 1, 'small XP gains stay off chain');

  // A card gains at most 12 levels, then rests for 12 hours.
  let cooldownReport = xpSmall;
  for (let i = 0; i < 20 && !cooldownReport.cooldownStarted; i += 1) {
    cooldownReport = await battle.addXp({
      mode: 'real',
      address: battleHolder,
      tokenId: 1,
      amount: 500,
      baseUrl: PUBLIC,
    });
  }
  assert.equal(cooldownReport.cooldownStarted, true, '12th level gained starts the cooldown');
  assert.equal(cooldownReport.progress.level, 13);
  assert.equal(cooldownReport.progress.levelsGained, LEVELS_PER_COOLDOWN);
  assert.ok(cooldownReport.progress.cooldownUntil, 'cooldown end is exposed');
  assert.equal(cooldownReport.progress.cooldownRemainingMs, LEVEL_COOLDOWN_MS);
  assert.equal(
    Date.parse(cooldownReport.progress.cooldownUntil) - battleNow,
    LEVEL_COOLDOWN_MS,
    'rest lasts exactly 12 hours'
  );
  const restingXp = cooldownReport.progress.xp;
  await assert.rejects(
    () => battle.addXp({ mode: 'real', address: battleHolder, tokenId: 1, amount: 10, baseUrl: PUBLIC }),
    (err) =>
      err.code === 'CARD_COOLDOWN' &&
      err.status === 429 &&
      err.extra.tokenId === 1 &&
      err.extra.retryAfterSeconds === 12 * 60 * 60
  );
  const duringRest = await battle.progressFor();
  assert.equal(duringRest.progress['1'].xp, restingXp, 'XP does not grow during the cooldown');
  assert.equal(duringRest.progress['1'].level, 13);
  const otherCardXp = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
    amount: 10,
    baseUrl: PUBLIC,
  });
  assert.equal(otherCardXp.progress.xp, 10, 'another card can still gain XP while card 1 rests');
  battleNow += LEVEL_COOLDOWN_MS - 1;
  await assert.rejects(
    () => battle.addXp({ mode: 'real', address: battleHolder, tokenId: 1, amount: 1, baseUrl: PUBLIC }),
    (err) => err.code === 'CARD_COOLDOWN' && err.extra.retryAfterSeconds === 1
  );
  battleNow += 1;
  const afterRest = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    amount: 1,
    baseUrl: PUBLIC,
  });
  assert.equal(afterRest.progress.xp, restingXp + 1, 'XP resumes after 12 hours');
  assert.equal(afterRest.progress.cooldownUntil, null);
  assert.equal(afterRest.progress.levelsGained, 0, 'level counter resets after the rest');

  // Losing all lives or clearing all 12 stages ends the run and rests that card for 12 hours.
  const runLost = await battle.reportRunLost({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
  });
  assert.equal(runLost.progress.runCooldownRemainingMs, LEVEL_COOLDOWN_MS);
  assert.ok(runLost.progress.runCooldownUntil);
  assert.equal(
    Date.parse(runLost.progress.runCooldownUntil) - battleNow,
    LEVEL_COOLDOWN_MS,
    'run loss rests the card for 12 hours'
  );
  await assert.rejects(
    () => battle.reportRunLost({ mode: 'real', address: battleHolder, tokenId: 6 }),
    (err) => err.code === 'RUN_COOLDOWN' && err.status === 429
  );
  await assert.rejects(
    () => battle.addXp({ mode: 'real', address: battleHolder, tokenId: 6, amount: 5, baseUrl: PUBLIC }),
    (err) =>
      err.code === 'RUN_COOLDOWN' &&
      err.extra.tokenId === 6 &&
      err.extra.retryAfterSeconds === 12 * 60 * 60
  );
  const restingRunXp = battleNow;
  const cardOneAfterRunLoss = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    amount: 1,
    baseUrl: PUBLIC,
  });
  assert.equal(cardOneAfterRunLoss.progress.xp, restingXp + 2, 'another card still gains XP');
  battleNow += LEVEL_COOLDOWN_MS;
  const afterRunRest = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
    amount: 5,
    baseUrl: PUBLIC,
  });
  assert.equal(afterRunRest.progress.runCooldownUntil, null, 'the card can be used after 12 hours');
  assert.equal(afterRunRest.progress.xp, 15, 'XP works again after the run rest');
  assert.ok(restingRunXp < battleNow);

  // Battles have a 60 minute cooldown per card.
  const coolFight = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
    baseUrl: PUBLIC,
  });
  assert.equal(coolFight.progress.battleCooldownRemainingMs, BATTLE_COOLDOWN_MS);
  assert.equal(
    Date.parse(coolFight.progress.battleCooldownUntil) - battleNow,
    BATTLE_COOLDOWN_MS,
    'battle rest lasts 60 minutes'
  );
  await assert.rejects(
    () => battle.fight({ mode: 'real', address: battleHolder, tokenId: 6, baseUrl: PUBLIC }),
    (err) =>
      err.code === 'BATTLE_COOLDOWN' &&
      err.status === 429 &&
      err.extra.tokenId === 6 &&
      err.extra.retryAfterSeconds === 60 * 60
  );
  battleNow += BATTLE_COOLDOWN_MS - 1000;
  await assert.rejects(
    () => battle.fight({ mode: 'real', address: battleHolder, tokenId: 6, baseUrl: PUBLIC }),
    (err) => err.code === 'BATTLE_COOLDOWN' && err.extra.retryAfterSeconds === 1
  );
  battleNow += 1000;
  const afterBattleRest = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
    baseUrl: PUBLIC,
  });
  assert.equal(afterBattleRest.progress.battleCooldownRemainingMs, BATTLE_COOLDOWN_MS);
  assert.equal(afterBattleRest.progress.battleCooldownUntil !== null, true, 'next fight starts a new rest');
  const tokenOneFight = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    baseUrl: PUBLIC,
  });
  assert.equal(tokenOneFight.progress.battleCooldownRemainingMs, BATTLE_COOLDOWN_MS, 'each card has its own battle rest');

  // A report cannot push a card past its 12th gained level.
  battleStore.state.progress['6'] = {
    ...battleStore.state.progress['6'],
    xp: 0,
    levelsGained: 11,
    cooldownUntil: 0,
  };
  const cappedXp = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 6,
    amount: 500,
    baseUrl: PUBLIC,
  });
  assert.equal(cappedXp.gained, 120, 'XP stops at the next level cap before the rest');
  assert.equal(cappedXp.progress.xp, 120);
  assert.equal(cappedXp.progress.level, 2);
  assert.equal(cappedXp.progress.levelsGained, LEVELS_PER_COOLDOWN);
  assert.equal(cappedXp.cooldownStarted, true);
  assert.ok(cappedXp.progress.cooldownUntil);

  // Hologram cards rest half as long for level, run, and battle cooldowns.
  assert.equal(collection.getToken(4).holo, true, 'token 4 is a hologram card');
  battleStore.state.progress['4'] = { xp: 0, levelsGained: 11, cooldownUntil: 0 };
  const holoXp = await battle.addXp({
    mode: 'real',
    address: battleHolder,
    tokenId: 4,
    amount: 500,
    baseUrl: PUBLIC,
  });
  assert.equal(holoXp.cooldownStarted, true);
  assert.equal(holoXp.progress.cooldownRemainingMs, LEVEL_COOLDOWN_MS / 2, 'holo level rest is 6 hours');
  assert.equal(Date.parse(holoXp.progress.cooldownUntil) - battleNow, LEVEL_COOLDOWN_MS / 2);
  const holoRun = await battle.reportRunLost({
    mode: 'real',
    address: battleHolder,
    tokenId: 4,
  });
  assert.equal(holoRun.progress.runCooldownRemainingMs, LEVEL_COOLDOWN_MS / 2, 'holo run rest is 6 hours');
  await assert.rejects(
    () => battle.addXp({ mode: 'real', address: battleHolder, tokenId: 4, amount: 1, baseUrl: PUBLIC }),
    (err) => err.code === 'CARD_COOLDOWN' && err.extra.retryAfterSeconds === 6 * 60 * 60
  );
  const holoFight = await battle.fight({
    mode: 'real',
    address: battleHolder,
    tokenId: 4,
    baseUrl: PUBLIC,
  });
  assert.equal(
    holoFight.progress.battleCooldownRemainingMs,
    BATTLE_COOLDOWN_MS / 2,
    'holo battle rest is 30 minutes'
  );
  await assert.rejects(
    () => battle.fight({ mode: 'real', address: battleHolder, tokenId: 4, baseUrl: PUBLIC }),
    (err) => err.code === 'BATTLE_COOLDOWN' && err.extra.retryAfterSeconds === 30 * 60
  );

  // Ownership checks.
  await assert.rejects(
    () => battle.fight({ address: algosdk.generateAccount().addr.toString(), tokenId: 1, baseUrl: PUBLIC }),
    (err) => err.code === 'NOT_OWNER'
  );
  await assert.rejects(
    () => battle.fight({ mode: 'real', address: battleHolder, tokenId: 2, baseUrl: PUBLIC }),
    (err) => err.code === 'NOT_MINTED'
  );
  await assert.rejects(
    () => battle.fight({ mode: 'real', address: 'not-an-address', tokenId: 1 }),
    (err) => err.code === 'BAD_ADDRESS'
  );
  const realProgress = await battle.progressFor();
  assert.ok(realProgress.progress['1']);
  assert.ok(realProgress.progress['6']);
  assert.equal(realProgress.progress['2'], undefined);
  assert.equal(realProgress.mode, 'real');

  // Server keeps Sticker Flick lives and stage per card owner, with no expiry until the run ends.
  const runSnapshot = (values = {}) => ({
    runId: 'run-check-1',
    hole: 2,
    lives: 1,
    status: 'fail',
    flicks: 3,
    score: 120,
    seeds: 1,
    totalStars: 4,
    stars: 1,
    bonus: 50,
    mult: 1,
    combo: 0,
    moveUsed: false,
    extraFlicks: 0,
    moveMods: {},
    stageSeeds: 1,
    lastXp: 12,
    levelUp: 0,
    holeStart: { score: 60, seeds: 0 },
    pal: { x: 100, y: 200, vx: 0, vy: 0, tilt: 0, pop: 0 },
    layout: { seeds: [], golden: false, boosts: [], portalCool: 0 },
    viewH: 2000,
    ...values,
  });
  await assert.rejects(
    () => battle.saveRun({ mode: 'real', address: battleHolder, tokenId: 1, run: runSnapshot({ runId: 'bad-start' }) }),
    (err) => err.code === 'BAD_RUN_START' && err.status === 400,
    'a new run must start at stage 1 with 3 lives'
  );
  const savedRun = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 0, lives: STICKER_FLING_LIVES, status: 'playing' }),
  });
  assert.equal(savedRun.stale, false);
  assert.equal(savedRun.run.lives, STICKER_FLING_LIVES);
  assert.equal(savedRun.run.hole, 0);
  const nextStageRun = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 1, lives: STICKER_FLING_LIVES, status: 'playing' }),
  });
  assert.equal(nextStageRun.stale, false, 'one stage advance is accepted');
  assert.equal(nextStageRun.run.hole, 1);
  const jumpRunTry = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 3, lives: STICKER_FLING_LIVES, status: 'playing' }),
  });
  assert.equal(jumpRunTry.stale, true, 'a stage jump is rejected');
  assert.equal(jumpRunTry.run.hole, 1, 'a rejected stage jump keeps the old stage');
  const backRunTry = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 0, lives: STICKER_FLING_LIVES, status: 'playing' }),
  });
  assert.equal(backRunTry.stale, true, 'a stage rollback is rejected');
  assert.equal(backRunTry.run.hole, 1);
  const lostLifeRun = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 2, lives: 2, status: 'fail' }),
  });
  assert.equal(lostLifeRun.stale, false);
  assert.equal(lostLifeRun.run.hole, 2);
  assert.equal(lostLifeRun.run.lives, 2);
  const freshRunTry = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-2', hole: 0, lives: STICKER_FLING_LIVES, status: 'playing' }),
  });
  assert.equal(freshRunTry.stale, true, 'a new run cannot replace a live server run');
  assert.equal(freshRunTry.run.runId, 'run-check-1');
  assert.equal(freshRunTry.run.lives, 2);
  assert.equal(freshRunTry.run.hole, 2);
  const refillTry = await battle.saveRun({
    mode: 'real',
    address: battleHolder,
    tokenId: 1,
    run: runSnapshot({ runId: 'run-check-1', hole: 2, lives: STICKER_FLING_LIVES }),
  });
  assert.equal(refillTry.stale, true, 'a live run cannot gain lives');
  assert.equal(refillTry.run.lives, 2);
  battleNow += 30 * 24 * 60 * 60 * 1000;
  const laterOwner = await battle.progressFor(battleHolder);
  assert.equal(laterOwner.progress['1'].run.runId, 'run-check-1', 'a live run does not expire');
  assert.equal(laterOwner.progress['1'].run.lives, 2);
  const otherOwner = await battle.progressFor(algosdk.generateAccount().addr.toString());
  assert.equal(otherOwner.progress['1'].run, undefined, 'runs stay private to the card owner');
  // Finishing a run after coming back starts a full rest from the finish time.
  const finishedRun = await battle.reportRunLost({ mode: 'real', address: battleHolder, tokenId: 1 });
  assert.equal(battleStore.state.progress['1'].run, undefined, 'ending the run clears the server run');
  assert.equal(
    Date.parse(finishedRun.progress.runCooldownUntil) - battleNow,
    LEVEL_COOLDOWN_MS,
    'a finished run rests for the full cooldown'
  );
  await assert.rejects(
    () => battle.saveRun({
      mode: 'real',
      address: battleHolder,
      tokenId: 1,
      run: runSnapshot({ runId: 'run-check-3', hole: 0, lives: STICKER_FLING_LIVES, status: 'playing' }),
    }),
    (err) => err.code === 'RUN_COOLDOWN' && err.status === 429,
    'a new run is rejected while the card rests'
  );
  // A live run that somehow existed during rest still gets a full rest when it ends.
  battleNow += 60 * 60 * 1000;
  battleStore.state.progress['1'].run = { runId: 'run-legacy', owner: battleHolder };
  const legacyEnd = await battle.reportRunLost({ mode: 'real', address: battleHolder, tokenId: 1 });
  assert.equal(battleStore.state.progress['1'].run, undefined, 'a restored live run is cleared on finish');
  assert.equal(
    Date.parse(legacyEnd.progress.runCooldownUntil) - battleNow,
    LEVEL_COOLDOWN_MS,
    'finishing a restored run gives a full rest from the finish time'
  );
  pass('Sticker Flick server runs: fresh start gated by rest and stage 1, no jumps, no life refill, no expiry, full rest after finish');

  // A failed ARC-69 update retries with backoff and can be retried by hand.
  const failedAt = new Date(battleNow).toISOString();
  battleStore.state.progress['1'] = {
    ...battleStore.state.progress['1'],
    chain: { status: 'failed', txId: null, confirmedRound: null, error: 'All Algorand nodes failed: test', at: failedAt },
  };
  stubChainFail = true;
  const autoBattle = createBattleManager({
    store: battleStore,
    collection,
    algod: stubAlgod,
    treasury,
    config: { publicBaseUrl: PUBLIC },
    network: config.network,
    seeds: battleSeeds,
    now: () => battleNow,
    rng: () => 0.5,
    chainRetryDelays: [10, 20],
  });
  try {
    const failedRetry = await autoBattle.retryChain({
      mode: 'real',
      address: battleHolder,
      tokenId: 1,
      baseUrl: PUBLIC,
    });
    assert.equal(failedRetry.chain.status, 'failed', 'a node failure leaves the update failed');
    stubChainFail = false;
    let autoDone = null;
    for (let i = 0; i < 50 && !autoDone; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const check = await autoBattle.progressFor();
      if (check.progress['1']?.chain?.status === 'confirmed') autoDone = check.progress['1'].chain;
    }
    assert.ok(autoDone, 'a failed update retries later and confirms when nodes recover');
    assert.ok(autoDone.txId, 'automatic retry sends a new ARC-69 update');

    // The manual retry path also works after a failure.
    battleStore.state.progress['1'].chain = {
      status: 'failed',
      txId: null,
      confirmedRound: null,
      error: 'All Algorand nodes failed: test',
      at: new Date(battleNow).toISOString(),
    };
    const manualRetry = await autoBattle.retryChain({
      mode: 'real',
      address: battleHolder,
      tokenId: 1,
      baseUrl: PUBLIC,
    });
    assert.equal(manualRetry.chain.status, 'confirmed', 'manual retry confirms the update');
    assert.ok(manualRetry.chain.txId);
  } finally {
    stubChainFail = false;
  }
  pass('failed ARC-69 updates retry with backoff and a manual retry confirms the note');

  // Leaderboard: top cards by XP, with each card's current on-chain holder.
  const otherHolder = algosdk.generateAccount().addr.toString();
  const tradedHolder = algosdk.generateAccount().addr.toString();
  battleStore.state.assets['7'] = {
    token: 7,
    assetId: '900007',
    metadataBase: PUBLIC,
    assetUrl: `${PUBLIC}/a/7.png#i`,
  };
  battleStore.state.mints.real.push(
    { token: 1, owner: battleHolder, assetId: '900001' },
    { token: 4, owner: battleHolder, assetId: '900004' },
    { token: 6, owner: battleHolder, assetId: '900006' },
    { token: 7, owner: otherHolder, assetId: '900007' }
  );
  battleStore.state.profiles[otherHolder] = { seeds: 5, claims: [] };
  battleStore.state.profiles[tradedHolder] = { seeds: 420, claims: [] };
  battleStore.state.progress['1'] = { ...battleStore.state.progress['1'], xp: 1000, wins: 3, losses: 1, bestStreak: 2 };
  battleStore.state.progress['4'] = { ...battleStore.state.progress['4'], xp: 250, wins: 1, losses: 0, bestStreak: 1 };
  battleStore.state.progress['7'] = { xp: 1500, wins: 5, losses: 0, bestStreak: 5 };
  battleStore.state.progress['demo:2'] = { xp: 90 };
  indexerHolders.set('900001', battleHolder);
  indexerHolders.set('900004', battleHolder);
  indexerHolders.set('900006', battleHolder);
  indexerHolders.set('900007', tradedHolder);
  const realBoard = await battle.leaderboard();
  assert.equal(realBoard.mode, 'real');
  assert.equal(realBoard.cards[0].tokenId, 7, 'top card sorted by XP');
  assert.equal(realBoard.cards[0].holder, tradedHolder, 'card shows its current on-chain holder, not the sale record');
  assert.notEqual(realBoard.cards[0].holder, otherHolder, 'sale record holder differs after a trade');
  assert.equal(realBoard.cards[0].level, levelForXp(1500).level);
  assert.equal(realBoard.wallets[0].address, tradedHolder, 'wallet board groups cards by current on-chain holder');
  assert.equal(realBoard.wallets[0].cards, 1);
  assert.equal(realBoard.wallets[0].seeds, 420, 'wallet board shows the holder earned seeds');
  assert.ok(!realBoard.wallets.some((wallet) => wallet.address === otherHolder), 'old sale wallet drops off after a trade');
  const holderWallet = realBoard.wallets.find((wallet) => wallet.address === battleHolder);
  assert.equal(holderWallet.cards, 3, 'wallet card count adds up all ranked cards');
  assert.equal(holderWallet.xp, 1370, 'wallet XP is the sum of its cards');
  assert.ok(!realBoard.cards.some((card) => card.tokenId === 2), 'legacy demo cards stay out of the board');
  assert.ok(!('demo' in realBoard.wallets[0]), 'wallet rows have no demo flag');
  // The card pop-up uses the same current-holder lookup.
  const sevenHolder = await battle.holderForToken(7);
  assert.equal(sevenHolder.tokenId, 7);
  assert.equal(sevenHolder.holder, tradedHolder, 'card holder lookup uses the current on-chain holder');
  assert.equal(sevenHolder.source, 'chain');
  // If the indexer cannot answer, the sale record wallet is the fallback.
  for (const assetId of ['900001', '900004', '900006', '900007']) indexerFail.add(assetId);
  const fallbackBoard = await battle.leaderboard();
  assert.equal(fallbackBoard.cards[0].holder, otherHolder, 'indexer failure falls back to the sale record');
  const fallbackSeven = await battle.holderForToken(7);
  assert.equal(fallbackSeven.holder, otherHolder, 'card holder falls back to the sale record');
  assert.equal(fallbackSeven.source, 'record');
  indexerFail.clear();
  pass('leaderboard: top cards by XP with current on-chain holder wallet, and top wallets by card XP');

  // Indexer holder lookups are cached, spaced, and capped to protect the free quota.
  assert.equal(INDEXER_DAILY_CAP, 1500);
  assert.ok(INDEXER_HOLDER_CACHE_MS >= 5 * 60_000);
  assert.ok(INDEXER_REQUEST_GAP_MS >= 1000);
  let cappedNow = 1_700_000_000_000;
  let indexerCalls = 0;
  const cappedIndexer = createIndexer(
    { indexerServer: 'https://idx.test', indexerFallbacks: ['https://idx-backup.test'] },
    {
      cacheMs: 1000,
      dailyCap: 2,
      requestGapMs: 1,
      lookupWaitMs: 1000,
      fetchImpl: async (url) => {
        indexerCalls += 1;
        assert.match(url, /\/v2\/assets\/\d+\/balances\?currency-greater-than=0$/);
        const id = /\/assets\/(\d+)\//.exec(url)[1];
        return {
          ok: true,
          status: 200,
          json: async () => ({
            balances: [{ address: id === '2' ? otherHolder : battleHolder, amount: 1 }],
          }),
        };
      },
      now: () => cappedNow,
    }
  );
  assert.equal(await cappedIndexer.getAssetHolder('1'), battleHolder);
  assert.equal(await cappedIndexer.getAssetHolder('1'), battleHolder, 'cached holder is reused');
  assert.equal(indexerCalls, 1, 'a cached holder makes no new indexer request');
  assert.equal(await cappedIndexer.getAssetHolder('2'), otherHolder);
  assert.equal(indexerCalls, 2);
  assert.equal(cappedIndexer.stats().usedToday, 2);
  await assert.rejects(
    () => cappedIndexer.getAssetHolder('3'),
    (err) => err.code === 'INDEXER_CAP',
    'the daily cap stops new indexer requests'
  );
  assert.equal(indexerCalls, 2, 'no request is sent after the daily cap');
  cappedNow += 24 * 60 * 60 * 1000;
  assert.equal(await cappedIndexer.getAssetHolder('2'), otherHolder, 'cache expires after the short window');
  assert.equal(indexerCalls, 3, 'the cap resets on the next UTC day');
  assert.equal(cappedIndexer.stats().usedToday, 1);
  pass('indexer holder lookups: cached, spaced, capped under the free daily quota');
  pass('AI battle server: ownership checks, Sticker-Fling-only levels, HSED win rewards, ARC-69 note updates');

  // 16. Weekly Battle Royal: Tuesday 22:20 UTC weeks (16:20 CST), one free
  // entry per wallet with a wallet signature, real card levels, ownership at
  // lock, top 5 seed prizes, and safe once-only payouts.
  assert.deepEqual([...ROYAL_PRIZES], [25000, 12500, 6250, 2500, 1250]);
  assert.equal(ROYAL_MIN_ENTRIES, 2);
  const royalStart = Date.UTC(2026, 11, 22, 22, 20, 0);
  assert.equal(new Date(royalStart).getUTCDay(), 2, 'the Royal opens on a Tuesday');
  assert.equal(
    royalStart - Date.UTC(2026, 11, 22, 16, 20, 0),
    6 * 60 * 60 * 1000,
    'Tuesday 16:20 CST is Tuesday 22:20 UTC'
  );
  const royalWeek = royalWeekInfo(royalStart);
  assert.equal(royalWeek.key, '2026-12-22');
  assert.equal(royalWeek.startAt, royalStart, 'the week starts Tuesday 22:20 UTC');
  assert.equal(royalWeek.lockAt, Date.UTC(2026, 11, 29, 22, 20, 0), 'the week locks next Tuesday 22:20 UTC');
  assert.equal(royalWeek.open, true);
  const royalBeforeStart = royalWeekInfo(royalStart - 1);
  assert.equal(royalBeforeStart.key, '2026-12-15', 'one millisecond before 22:20 UTC is still the last week');
  assert.equal(royalBeforeStart.lockAt, royalStart);
  assert.equal(royalBeforeStart.open, true);
  const royalMidWeek = royalWeekInfo(Date.UTC(2026, 11, 25, 12, 0, 0));
  assert.equal(royalMidWeek.key, '2026-12-22', 'Friday noon UTC is still the same week');
  assert.equal(royalMidWeek.open, true);
  const royalNextWeek = royalWeekInfo(Date.UTC(2026, 11, 29, 22, 20, 0));
  assert.equal(royalNextWeek.key, '2026-12-29', 'next Tuesday 22:20 UTC opens the next week');
  assert.equal(royalNextWeek.open, true);

  const strongRoyal = {
    address: 'STRONG', tokenId: 1, name: 'Strong', pal: 'Strong Pal', level: 5,
    maxHp: 100, attack: 30, defense: 10, speed: 10, crit: 0, pierce: 0, heal: 0,
  };
  const weakRoyal = {
    address: 'WEAK', tokenId: 2, name: 'Weak', pal: 'Weak Pal', level: 1,
    maxHp: 40, attack: 5, defense: 2, speed: 5, crit: 0, pierce: 0, heal: 0,
  };
  const royalSim = simulateRoyal([weakRoyal, strongRoyal], () => 0.5);
  assert.equal(royalSim.standings[0].address, 'STRONG', 'the stronger card wins the test fight');
  assert.equal(royalSim.standings[1].place, 2);
  const seededOne = simulateRoyal([weakRoyal, strongRoyal], royalRngFor('2026-12-22'));
  const seededTwo = simulateRoyal([weakRoyal, strongRoyal], royalRngFor('2026-12-22'));
  assert.deepEqual(
    seededOne.standings.map((row) => row.address),
    seededTwo.standings.map((row) => row.address),
    'the same week key gives the same Royal result'
  );

  const royalStore = await createStore(path.join(tempDir, 'royal.json'));
  for (const id of [1, 2, 3, 4, 5, 6]) {
    royalStore.state.assets[String(id)] = {
      token: id,
      assetId: String(910000 + id),
      metadataBase: PUBLIC,
      assetUrl: `${PUBLIC}/a/${id}.png#i`,
    };
  }
  const royalAsset = (token) => Number(910000 + token);
  const royalAccounts = [0, 1, 2, 3, 4].map(() => algosdk.generateAccount());
  const royalWallets = royalAccounts.map((account) => account.addr.toString());
  // Enter the Royal the way the site does: prepare, sign in the wallet, submit.
  async function royalEnter(manager, index, tokenId) {
    const address = royalWallets[index];
    const prepared = await manager.prepareRoyalEntry({ address, tokenId });
    const signedTxn = signFor(royalAccounts[index], prepared.txns)[0];
    return manager.enterRoyal({ address, tokenId, signedTxn });
  }
  stubHoldings.set(royalWallets[0], [{ assetId: royalAsset(1), amount: 1n }]);
  stubHoldings.set(royalWallets[1], [
    { assetId: royalAsset(2), amount: 1n },
    { assetId: royalAsset(5), amount: 1n },
  ]);
  stubHoldings.set(royalWallets[2], [{ assetId: royalAsset(3), amount: 1n }]);
  stubHoldings.set(royalWallets[3], [{ assetId: royalAsset(4), amount: 1n }]);
  stubHoldings.set(royalWallets[4], [{ assetId: royalAsset(6), amount: 1n }]);
  royalStore.state.progress['1'] = { xp: 0 };
  royalStore.state.progress['2'] = { xp: 1000 };
  royalStore.state.progress['3'] = { xp: 300 };
  royalStore.state.progress['4'] = { xp: 120 };
  royalStore.state.progress['5'] = { xp: 0 };
  royalStore.state.progress['6'] = { xp: 0 };
  await royalStore.save();
  const royalSeeds = createSeedKeeper({
    store: royalStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 1000,
  });
  let royalNow = Date.UTC(2026, 11, 23, 12, 0, 0);
  const royal = createBattleManager({
    store: royalStore,
    collection,
    algod: stubAlgod,
    treasury,
    config: { publicBaseUrl: PUBLIC },
    network: config.network,
    seeds: royalSeeds,
    now: () => royalNow,
    rng: () => 0.5,
    royalRng: () => () => 0.5,
  });
  const sentBeforeRoyal = sent.length;

  // HTTP routes respond and reject bad input.
  const royalHttp = await call('GET', '/api/royal');
  assert.equal(royalHttp.status, 200);
  assert.deepEqual(royalHttp.json.prizes, [25000, 12500, 6250, 2500, 1250]);
  assert.equal(royalHttp.json.minEntries, 2);
  assert.equal(royalHttp.json.weekKey, royalWeekInfo(Date.now()).key);
  assert.equal((await call('POST', '/api/royal/enter', { address: 'not-an-address', tokenId: 1 })).status, 400);
  assert.equal((await call('POST', '/api/royal/enter', { address: buyer, tokenId: 999 })).json.error.code, 'BAD_TOKEN');
  const httpRoyalPrep = await call('POST', '/api/royal/prepare', { address: buyer, tokenId: 1 });
  assert.equal(httpRoyalPrep.status, 200);
  assert.equal(httpRoyalPrep.json.action, 'royal-entry');
  assert.equal(httpRoyalPrep.json.weekKey, royalWeekInfo(Date.now()).key);
  assert.equal(httpRoyalPrep.json.txns.length, 1);
  assert.equal((await call('POST', '/api/royal/prepare', { address: 'bad', tokenId: 1 })).status, 400);
  assert.equal((await call('POST', '/api/royal/prepare', { address: buyer, tokenId: 999 })).json.error.code, 'BAD_TOKEN');
  assert.equal(
    (await call('POST', '/api/royal/enter', { address: buyer, tokenId: 1 })).json.error.code,
    'MISSING_SIGNED_TXN',
    'the HTTP enter route requires a wallet signature'
  );
  const httpWrongSigned = signFor(algosdk.generateAccount(), httpRoyalPrep.json.txns)[0];
  const httpBadSig = await call('POST', '/api/royal/enter', {
    address: buyer,
    tokenId: 1,
    signedTxn: httpWrongSigned,
  });
  assert.equal(httpBadSig.status, 400);
  assert.equal(httpBadSig.json.error.code, 'BAD_SIGNATURE', 'the HTTP enter route rejects a bad signature');

  // Join, change card, and one entry per wallet.
  const freshRoyal = await royal.royalState({ address: royalWallets[0] });
  assert.equal(freshRoyal.weekKey, '2026-12-22');
  assert.equal(freshRoyal.entryCount, 0);
  assert.equal(freshRoyal.myEntry, null);

  // Wallet signatures: the wallet owner must sign the right week and card.
  const authPrep = await royal.prepareRoyalEntry({ address: royalWallets[0], tokenId: 1 });
  assert.equal(authPrep.action, 'royal-entry');
  assert.equal(authPrep.weekKey, '2026-12-22');
  assert.equal(authPrep.tokenId, 1);
  assert.equal(authPrep.signers?.length ?? 1, 1);
  assert.equal(authPrep.signerIndexes[0], 0);
  const authTxn = algosdk.decodeUnsignedTransaction(
    new Uint8Array(Buffer.from(authPrep.txns[0], 'base64'))
  );
  assert.equal(authTxn.type, 'pay');
  assert.equal(String(authTxn.payment.amount), '0', 'the Royal entry is a free 0 ALGO message');
  assert.equal(String(authTxn.firstValid), '5000', 'the Royal entry uses the node first round');
  assert.equal(String(authTxn.lastValid), '6000', 'the Royal entry uses the node last round');
  assert.equal(authTxn.genesisID, suggested.genesisID, 'the Royal entry uses the node genesis id');
  const authNote = Buffer.from(authTxn.note).toString('utf8');
  assert.match(authNote, /^toke-pals:royal:entry:v1:2026-12-22:1:\d+$/);
  const wrongSignerPrep = await royal.prepareRoyalEntry({ address: royalWallets[0], tokenId: 1 });
  const wrongSignerSigned = signFor(royalAccounts[1], wrongSignerPrep.txns)[0];
  await assert.rejects(
    () => royal.enterRoyal({ address: royalWallets[0], tokenId: 1, signedTxn: wrongSignerSigned }),
    (err) => err.code === 'BAD_SIGNATURE',
    'a signature from another wallet is rejected'
  );
  const royalGoodSigned = signFor(royalAccounts[0], authPrep.txns)[0];
  const tampered = Buffer.from(royalGoodSigned, 'base64');
  tampered[20] ^= 0x01;
  await assert.rejects(
    () =>
      royal.enterRoyal({
        address: royalWallets[0],
        tokenId: 1,
        signedTxn: tampered.toString('base64'),
      }),
    (err) => err.code === 'BAD_SIGNATURE',
    'a tampered signature is rejected'
  );
  await assert.rejects(
    () => royal.enterRoyal({ address: royalWallets[0], tokenId: 1 }),
    (err) => err.code === 'MISSING_SIGNED_TXN',
    'a Royal entry needs a wallet signature'
  );
  const prepCardTwo = await royal.prepareRoyalEntry({ address: royalWallets[1], tokenId: 2 });
  const signedCardTwo = signFor(royalAccounts[1], prepCardTwo.txns)[0];
  await assert.rejects(
    () => royal.enterRoyal({ address: royalWallets[1], tokenId: 5, signedTxn: signedCardTwo }),
    (err) => err.code === 'ROYAL_AUTH_MISMATCH',
    'a signature for one card cannot enter a different card'
  );
  const prepExpired = await royal.prepareRoyalEntry({ address: royalWallets[0], tokenId: 1 });
  const signedExpired = signFor(royalAccounts[0], prepExpired.txns)[0];
  royalNow += 6 * 60 * 1000;
  await assert.rejects(
    () => royal.enterRoyal({ address: royalWallets[0], tokenId: 1, signedTxn: signedExpired }),
    (err) => err.code === 'ROYAL_AUTH_EXPIRED',
    'an old Royal signature cannot be reused later'
  );
  royalNow -= 6 * 60 * 1000;
  const afterBadAuth = await royal.royalState({ address: royalWallets[0] });
  assert.equal(afterBadAuth.entryCount, 0, 'rejected signatures never create an entry');
  assert.equal(afterBadAuth.myEntry, null);

  await assert.rejects(
    () => royalEnter(royal, 1, 1),
    (err) => err.code === 'NOT_OWNER',
    'a wallet cannot enter a card it does not hold'
  );
  const firstRoyalEntry = await royalEnter(royal, 0, 1);
  assert.equal(firstRoyalEntry.entryCount, 1);
  assert.equal(firstRoyalEntry.myEntry.tokenId, 1);
  assert.equal(firstRoyalEntry.myEntry.level, 1);
  const spareRoyalEntry = await royalEnter(royal, 1, 5);
  assert.equal(spareRoyalEntry.entryCount, 2);
  const originalEnteredAt = spareRoyalEntry.myEntry.enteredAt;
  royalNow += 60_000;
  // A card change also needs the owner's signature for the new card.
  const changePrep = await royal.prepareRoyalEntry({ address: royalWallets[1], tokenId: 2 });
  const changeBadSigned = signFor(royalAccounts[0], changePrep.txns)[0];
  await assert.rejects(
    () => royal.enterRoyal({ address: royalWallets[1], tokenId: 2, signedTxn: changeBadSigned }),
    (err) => err.code === 'BAD_SIGNATURE',
    'a card change with a bad signature is rejected'
  );
  const changedRoyalEntry = await royal.enterRoyal({
    address: royalWallets[1],
    tokenId: 2,
    signedTxn: signFor(royalAccounts[1], changePrep.txns)[0],
  });
  assert.equal(changedRoyalEntry.entryCount, 2, 'one entry per wallet when the card changes');
  assert.equal(changedRoyalEntry.myEntry.tokenId, 2);
  assert.equal(changedRoyalEntry.myEntry.enteredAt, originalEnteredAt, 'card change keeps the original entry time');
  assert.equal(changedRoyalEntry.myEntry.level, 5, 'the Royal uses the real card level');
  await royalEnter(royal, 2, 3);
  await royalEnter(royal, 3, 4);
  const fullRoyalWeek = await royalEnter(royal, 4, 6);
  assert.equal(fullRoyalWeek.entryCount, 5);
  assert.equal(fullRoyalWeek.entries.length, 5);

  // Lock the week: all 5 places pay once, no NFT writes, no battle rest/XP.
  royalNow = Date.UTC(2026, 11, 29, 22, 20, 5);
  const royalAfterLock = await royal.royalState({ address: royalWallets[0] });
  assert.equal(royalAfterLock.weekKey, '2026-12-29');
  assert.equal(royalAfterLock.entryCount, 0);
  const royalWeekOne = royalAfterLock.history.find((week) => week.weekKey === '2026-12-22');
  assert.ok(royalWeekOne, 'the locked week appears in the Royal history');
  assert.equal(royalWeekOne.void, false);
  assert.equal(royalWeekOne.entryCount, 5);
  assert.equal(royalWeekOne.standings.length, 5);
  assert.deepEqual(royalWeekOne.standings.map((row) => row.place), [1, 2, 3, 4, 5]);
  assert.deepEqual(royalWeekOne.standings.map((row) => row.prize), [25000, 12500, 6250, 2500, 1250]);
  assert.deepEqual(royalWeekOne.payouts.map((payout) => payout.amount), [25000, 12500, 6250, 2500, 1250]);
  assert.ok(royalWeekOne.payouts.every((payout) => payout.paid), 'every top 5 prize is paid');
  for (const payout of royalWeekOne.payouts) {
    assert.equal(royalStore.state.profiles[payout.address].seeds, payout.amount, `wallet gets ${payout.amount} seeds`);
  }
  const winnerAddress = royalWeekOne.standings[0].address;
  const fifthAddress = royalWeekOne.standings[4].address;
  assert.equal(royalStore.state.profiles[winnerAddress].seeds, 25000);
  assert.equal(royalStore.state.profiles[fifthAddress].seeds, 1250);
  assert.equal((await royalSeeds.profileFor(winnerAddress)).canClaim, true, 'first prize can withdraw seeds');
  assert.equal((await royalSeeds.profileFor(fifthAddress)).canClaim, true, 'fifth prize can withdraw seeds');
  assert.equal(royalStore.state.royal.weeks['2026-12-22'].entries ? Object.keys(royalStore.state.royal.weeks['2026-12-22'].entries).length : 0, 0, 'resolved week drops its entry list');
  assert.equal(royalStore.state.progress['2'].xp, 1000, 'the Royal does not change card mastery');
  assert.equal(royalStore.state.progress['2'].wins, undefined, 'the Royal does not change the battle record');
  assert.equal(sent.length, sentBeforeRoyal, 'the Royal pays seeds in the ledger and writes no NFT notes');
  const seedsAfterRoyalWin = Object.fromEntries(
    royalWeekOne.payouts.map((payout) => [payout.address, royalStore.state.profiles[payout.address].seeds])
  );
  await royal.finalizeRoyal();
  await royal.royalState({ address: royalWallets[0] });
  for (const payout of royalWeekOne.payouts) {
    assert.equal(
      royalStore.state.profiles[payout.address].seeds,
      seedsAfterRoyalWin[payout.address],
      'a retry never pays a Royal prize twice'
    );
  }

  // Direct prize path: large prizes allowed, idempotent id, safe limits.
  const prizeTester = algosdk.generateAccount().addr.toString();
  await assert.rejects(
    () => royalSeeds.awardPrize(prizeTester, 25001, 'too-big'),
    (err) => err.code === 'BAD_PRIZE_AMOUNT'
  );
  await assert.rejects(
    () => royalSeeds.awardPrize(prizeTester, 0, 'zero'),
    (err) => err.code === 'BAD_PRIZE_AMOUNT'
  );
  await assert.rejects(
    () => royalSeeds.awardPrize(prizeTester, 100, ''),
    (err) => err.code === 'BAD_PRIZE_ID'
  );
  await assert.rejects(
    () => royalSeeds.awardPrize('not-an-address', 100, 'bad-address'),
    (err) => err.code === 'BAD_ADDRESS'
  );
  const paidPrize = await royalSeeds.awardPrize(prizeTester, 25000, 'weekly-test-prize');
  assert.equal(paidPrize.accepted, 25000);
  assert.equal(paidPrize.duplicate, false);
  assert.equal(paidPrize.seeds, 25000);
  const repeatPrize = await royalSeeds.awardPrize(prizeTester, 25000, 'weekly-test-prize');
  assert.equal(repeatPrize.duplicate, true);
  assert.equal(repeatPrize.seeds, 25000, 'same prize id does not pay twice');
  await assert.rejects(
    () => royalSeeds.awardPrize(prizeTester, 5000, 'weekly-test-prize'),
    (err) => err.code === 'PRIZE_CONFLICT'
  );
  pass('weekly Battle Royal: Tuesday 22:20 UTC week clock, wallet-signed entry and card change, bad signatures rejected, real card levels, lock ownership check');

  // Week with one entry is void and pays nothing.
  royalNow = Date.UTC(2026, 11, 30, 12, 0, 0);
  await royalEnter(royal, 0, 1);
  const profilesBeforeVoid = JSON.stringify(royalStore.state.profiles);
  royalNow = Date.UTC(2027, 0, 5, 22, 20, 5);
  const weekTwoState = await royal.royalState({ address: royalWallets[0] });
  const royalWeekTwo = weekTwoState.history.find((week) => week.weekKey === '2026-12-29');
  assert.ok(royalWeekTwo, 'the one-entry week is resolved');
  assert.equal(royalWeekTwo.entryCount, 1);
  assert.equal(royalWeekTwo.void, true, 'a week needs at least 2 entries');
  assert.equal(royalWeekTwo.reason, 'NOT_ENOUGH_ENTRIES');
  assert.equal(royalWeekTwo.standings.length, 0);
  assert.equal(royalWeekTwo.payouts.length, 0);
  assert.equal(JSON.stringify(royalStore.state.profiles), profilesBeforeVoid, 'a void week pays no seeds');

  // A card sold before lock is removed; only the remaining entries fight and win.
  royalNow = Date.UTC(2027, 0, 6, 12, 0, 0);
  await royalEnter(royal, 0, 1);
  await royalEnter(royal, 1, 2);
  await royalEnter(royal, 2, 3);
  stubHoldings.set(royalWallets[1], [{ assetId: royalAsset(5), amount: 1n }]);
  royalNow = Date.UTC(2027, 0, 12, 22, 20, 5);
  const weekThreeState = await royal.royalState({ address: royalWallets[1] });
  const royalWeekThree = weekThreeState.history.find((week) => week.weekKey === '2027-01-05');
  assert.ok(royalWeekThree);
  assert.equal(royalWeekThree.void, false);
  assert.equal(royalWeekThree.entryCount, 2, 'entry with a sold card is removed at the lock');
  assert.ok(!royalWeekThree.standings.some((row) => row.address === royalWallets[1]), 'sold card is not in the result');
  assert.deepEqual(royalWeekThree.payouts.map((payout) => payout.amount), [25000, 12500]);
  assert.ok(royalWeekThree.payouts.every((payout) => payout.paid));
  assert.equal(weekThreeState.myEntry, null, 'the sold card entry is gone');
  assert.equal(sent.length, sentBeforeRoyal, 'Royal weeks never write NFT notes');
  pass('weekly Battle Royal prizes: 25k/12.5k/6.25k/2.5k/1.25k seed payouts pay once, retry safely, void under 2 entries');

  // Care system: Poke, Treat and Pet do different things, save a bond meter
  // per card with a daily cap, pay small once-a-day rewards, unlock a Care Pal
  // badge, and keep a cooldown between presses.
  assert.deepEqual([...CARE_ACTIONS], ['poke', 'treat', 'pet']);
  assert.equal(CARE_DAILY_BOND_CAP, 30);
  assert.ok(CARE_COOLDOWN_MS >= 60_000, 'care has a real cooldown between presses');
  assert.ok(CARE_DAILY_XP.poke > 0 && CARE_DAILY_XP.treat === 0 && CARE_DAILY_XP.pet === 0, 'poke pays XP only');
  assert.ok(
    CARE_DAILY_SEEDS.treat > 0 && CARE_DAILY_SEEDS.poke === 0 && CARE_DAILY_SEEDS.pet === 0,
    'treat pays seeds only'
  );
  assert.ok(
    CARE_BOND_BONUS.pet > 0 && CARE_BOND_BONUS.poke === 0 && CARE_BOND_BONUS.treat === 0,
    'pet pays bonus bond only'
  );
  assert.equal(careRestLabel(45_000), '45s');
  assert.equal(careRestLabel(150_000), '2m 30s');
  assert.equal(careDayKey(Date.UTC(2026, 11, 31, 23, 59, 59)), '2026-12-31');
  assert.equal(careDayKey(Date.UTC(2027, 0, 1, 0, 0, 0)), '2027-01-01');
  const blankCare = careSummary(null, Date.UTC(2027, 0, 1, 12, 0, 0), 1);
  assert.equal(blankCare.bond, 0);
  assert.equal(blankCare.dayPoints, 0);
  assert.equal(blankCare.badgeEarned, false);
  assert.equal(blankCare.cooldownUntil, 0);

  const careOwner = royalWallets[0];
  const careCard = 1;
  const careOther = royalWallets[4];
  const careStep = () => {
    royalNow += CARE_COOLDOWN_MS + 1;
  };
  royalNow = Date.UTC(2027, 0, 13, 10, 0, 0);
  const seedsBeforeCare = royalStore.state.profiles[careOwner]?.seeds || 0;
  await assert.rejects(
    () => royal.care({ address: careOther, tokenId: careCard, action: 'poke' }),
    (err) => err.code === 'NOT_OWNER',
    'a wallet that does not hold the card cannot care for it'
  );
  await assert.rejects(
    () => royal.care({ address: careOwner, tokenId: careCard, action: 'dance' }),
    (err) => err.code === 'BAD_CARE_ACTION'
  );
  await assert.rejects(
    () => royal.care({ address: careOwner, tokenId: 999, action: 'poke' }),
    (err) => err.code === 'BAD_TOKEN'
  );

  const carePoke1 = await royal.care({ address: careOwner, tokenId: careCard, action: 'poke' });
  assert.equal(carePoke1.gained.bond, CARE_BOND.poke);
  assert.equal(carePoke1.gained.seeds, 0, 'poke pays no seeds');
  assert.equal(carePoke1.gained.xp, CARE_DAILY_XP.poke, 'poke pays XP');
  assert.equal(carePoke1.care.bond, CARE_BOND.poke);
  assert.equal(carePoke1.care.dayActions.poke, true);
  assert.equal(carePoke1.care.badgeEarned, false);
  assert.equal(carePoke1.progress.xp, CARE_DAILY_XP.poke);
  assert.equal(carePoke1.care.cooldownUntil, royalNow + CARE_COOLDOWN_MS, 'a press starts the cooldown');

  await assert.rejects(
    () => royal.care({ address: careOwner, tokenId: careCard, action: 'poke' }),
    (err) =>
      err.code === 'CARE_COOLDOWN' &&
      Number(err.extra?.retryAfterSeconds) === Math.ceil(CARE_COOLDOWN_MS / 1000),
    'a second press during the cooldown is rejected'
  );
  const careStill = await royal.progressFor(careOwner);
  assert.equal(
    careStill.progress[String(careCard)].care.bond,
    CARE_BOND.poke,
    'a rejected press adds no bond'
  );

  careStep();
  const carePoke2 = await royal.care({ address: careOwner, tokenId: careCard, action: 'poke' });
  assert.equal(carePoke2.gained.bond, CARE_BOND.poke, 'more presses add bond');
  assert.equal(carePoke2.gained.xp, 0, 'poke XP pays only once a day');
  assert.equal(carePoke2.care.bond, CARE_BOND.poke * 2);

  careStep();
  const careTreat1 = await royal.care({ address: careOwner, tokenId: careCard, action: 'treat' });
  assert.equal(careTreat1.gained.bond, CARE_BOND.treat);
  assert.equal(careTreat1.gained.seeds, CARE_DAILY_SEEDS.treat, 'treat pays seeds');
  assert.equal(careTreat1.gained.xp, 0, 'treat pays no XP');
  assert.equal(careTreat1.seedsBalance, seedsBeforeCare + CARE_DAILY_SEEDS.treat);
  assert.equal(
    royalStore.state.profiles[careOwner].seeds,
    seedsBeforeCare + CARE_DAILY_SEEDS.treat,
    'the seed ledger gets the daily treat seeds'
  );
  assert.equal(careTreat1.care.badges.find((badge) => badge.key === 'care').earned, false);

  careStep();
  const careTreat2 = await royal.care({ address: careOwner, tokenId: careCard, action: 'treat' });
  assert.equal(careTreat2.gained.seeds, 0, 'treat seeds pay only once a day');
  assert.equal(careTreat2.gained.bond, CARE_BOND.treat);
  assert.equal(
    royalStore.state.profiles[careOwner].seeds,
    seedsBeforeCare + CARE_DAILY_SEEDS.treat,
    'a second treat the same day pays no seeds'
  );

  careStep();
  const carePet1 = await royal.care({ address: careOwner, tokenId: careCard, action: 'pet' });
  assert.equal(carePet1.gained.seeds, 0, 'pet pays no seeds');
  assert.equal(carePet1.gained.xp, 0, 'pet pays no XP');
  assert.equal(carePet1.gained.bonusBond, CARE_BOND_BONUS.pet, 'first pet today pays bonus bond');
  assert.equal(carePet1.gained.bond, CARE_BOND.pet + CARE_BOND_BONUS.pet);
  assert.equal(carePet1.badgeUnlocked, true, 'using all three actions unlocks the Care Pal badge');
  assert.equal(carePet1.care.badgeEarned, true);
  const dayOnePoints =
    CARE_BOND.poke * 2 + CARE_BOND.treat * 2 + CARE_BOND.pet + CARE_BOND_BONUS.pet;
  assert.equal(carePet1.care.dayPoints, dayOnePoints, 'bond from every press is saved');

  let careCap = null;
  for (let i = 0; i < 12; i += 1) {
    careStep();
    careCap = await royal.care({ address: careOwner, tokenId: careCard, action: 'treat' });
  }
  assert.equal(careCap.care.dayPoints, CARE_DAILY_BOND_CAP, 'bond stops at the daily cap');
  assert.equal(careCap.care.pointsLeft, 0);
  assert.equal(careCap.gained.bond, 0, 'presses over the cap add no bond');
  const bondAtCap = careCap.care.bond;
  careStep();
  const careOverCap = await royal.care({ address: careOwner, tokenId: careCard, action: 'pet' });
  assert.equal(careOverCap.gained.bond, 0);
  assert.equal(careOverCap.care.bond, bondAtCap);
  assert.equal(careOverCap.gained.seeds, 0, 'each action pays seeds only once a day');
  const careProgress = await royal.progressFor(careOwner);
  assert.equal(careProgress.progress[String(careCard)].care.bond, bondAtCap);
  assert.equal(careProgress.progress[String(careCard)].care.maxDailySeeds, 3);
  assert.equal(careProgress.progress[String(careCard)].care.maxDailyXp, 3);

  royalNow = Date.UTC(2027, 0, 14, 0, 0, 5);
  const careNextDay = await royal.care({ address: careOwner, tokenId: careCard, action: 'treat' });
  assert.equal(careNextDay.care.dayPoints, CARE_BOND.treat, 'a new UTC day opens the bond cap again');
  assert.equal(careNextDay.care.bond, bondAtCap + CARE_BOND.treat, 'total bond carries over');
  assert.equal(careNextDay.gained.seeds, CARE_DAILY_SEEDS.treat, 'the daily treat seed pays again next day');
  assert.equal(careNextDay.gained.xp, 0, 'treat still pays no XP');
  assert.equal(careNextDay.care.badgeEarned, true, 'the Care Pal badge stays earned');
  careStep();
  const careNextPoke = await royal.care({ address: careOwner, tokenId: careCard, action: 'poke' });
  assert.equal(careNextPoke.gained.xp, CARE_DAILY_XP.poke, 'poke XP pays again next day');
  assert.equal(
    careNextPoke.progress.xp,
    careOverCap.progress.xp + CARE_DAILY_XP.poke,
    'care XP stays inside the normal XP track'
  );
  assert.equal(careNextPoke.gained.seeds, 0, 'poke never pays seeds');
  pass('care system: Poke pays XP, Treat pays seeds, Pet pays bonus bond, daily cap and cooldown, Care Pal badge');

  // Pod nursery: anyone can care for a card still in the box. It banks a
  // capped bond, XP and seed head start on the card, allows one press per
  // visitor per card per day, and unlocks Pod Raised at three visitors. Pod
  // Treat seeds wait on the card and pay the first owner at adoption.
  assert.ok(CARE_POD_BOND_CAP > 0 && CARE_POD_BOND_CAP <= CARE_DAILY_BOND_CAP, 'pod bond cap is small');
  assert.ok(CARE_POD_XP_CAP > 0 && CARE_POD_XP_CAP < MASTERY_XP[1], 'pod XP head start stays under Lv 2');
  assert.ok(CARE_POD_SEEDS_CAP > 0 && CARE_POD_SEEDS_CAP <= 30, 'pod seed head start is small');
  assert.ok(CARE_POD_BADGE_SUPPORTERS >= 2, 'Pod Raised needs more than one visitor');
  royalStore.state.mints = { real: [{ token: careCard, owner: careOwner, assetId: String(royalAsset(1)) }] };
  const podCard = 4;
  royalStore.state.progress['4'] = { xp: 0 };
  delete royalStore.state.care['4'];
  await royalStore.save();
  // Any pal held in a wallet works for care and play, even before it is
  // adopted from the shop (for example a pal moved by the treasury or a trade).
  stubHoldings.set(treasury.address, [{ assetId: royalAsset(5), amount: 1n }]);
  royalStore.state.progress['5'] = { xp: 0 };
  delete royalStore.state.care['5'];
  const heldUnsoldCare = await royal.care({ address: treasury.address, tokenId: 5, action: 'poke' });
  assert.equal(heldUnsoldCare.gained.bond, CARE_BOND.poke, 'a held unsold pal can be cared for');
  assert.equal(heldUnsoldCare.gained.xp, CARE_DAILY_XP.poke);
  stubHoldings.delete(treasury.address);
  royalNow = Date.UTC(2027, 0, 15, 10, 0, 0);
  const podProfilesBefore = JSON.stringify(royalStore.state.profiles || {});
  await assert.rejects(
    () => royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'x' }),
    (err) => err.code === 'BAD_VISITOR'
  );
  await assert.rejects(
    () => royal.podCare({ tokenId: podCard, action: 'sleep', visitor: 'visitor-0001' }),
    (err) => err.code === 'BAD_CARE_ACTION'
  );
  await assert.rejects(
    () => royal.podCare({ tokenId: careCard, action: 'poke', visitor: 'visitor-0001' }),
    (err) => err.code === 'POD_CARD_OWNED',
    'an adopted card rejects pod care'
  );
  const podV1 = await royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'visitor-0001' });
  assert.equal(podV1.gained.bond, CARE_BOND.poke, 'pod poke adds bond to the card');
  assert.equal(podV1.gained.xp, CARE_DAILY_XP.poke, 'pod poke adds a small XP head start');
  assert.equal(podV1.gained.seeds, 0, 'pod care pays no seeds');
  assert.equal(podV1.progress.xp, CARE_DAILY_XP.poke, 'pod XP sits on the card progress');
  assert.equal(podV1.care.bond, CARE_BOND.poke);
  assert.equal(podV1.care.pod.supporters, 1);
  assert.equal(podV1.care.podBadgeEarned, false);
  assert.equal(podV1.care.cooldownUntil, royalNow + CARE_COOLDOWN_MS, 'pod care starts the cooldown');
  await assert.rejects(
    () => royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'visitor-0002' }),
    (err) => err.code === 'CARE_COOLDOWN',
    'pod care shares the card cooldown'
  );
  careStep();
  await assert.rejects(
    () => royal.podCare({ tokenId: podCard, action: 'treat', visitor: 'visitor-0001' }),
    (err) => err.code === 'POD_CARE_DAILY',
    'one pod press per visitor per card per day'
  );
  const podV2 = await royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'visitor-0002' });
  assert.equal(podV2.gained.xp, CARE_DAILY_XP.poke);
  assert.equal(podV2.gained.bond, CARE_BOND.poke);
  assert.equal(podV2.progress.xp, CARE_DAILY_XP.poke * 2);
  assert.equal(podV2.care.pod.supporters, 2);
  assert.equal(podV2.care.podBadgeEarned, false);
  careStep();
  const podV3 = await royal.podCare({ tokenId: podCard, action: 'pet', visitor: 'visitor-0003' });
  assert.equal(podV3.gained.bond, CARE_BOND.pet, 'pod pet adds bond only');
  assert.equal(podV3.gained.xp, 0, 'pod pet pays no XP');
  assert.equal(podV3.gained.seeds, 0);
  assert.equal(podV3.care.pod.supporters, 3);
  assert.equal(podV3.badgeUnlocked, true, 'three different visitors unlock Pod Raised');
  assert.equal(podV3.care.podBadgeEarned, true);
  assert.equal(podV3.care.badges.find((badge) => badge.key === 'pod').label, 'Pod Raised');

  careStep();
  const podV4 = await royal.podCare({ tokenId: podCard, action: 'treat', visitor: 'visitor-0004' });
  assert.equal(podV4.gained.seeds, CARE_DAILY_SEEDS.treat, 'pod treat saves seeds on the card');
  assert.equal(podV4.care.pod.seeds, CARE_DAILY_SEEDS.treat);
  assert.equal(podV4.care.bond, CARE_BOND.poke * 2 + CARE_BOND.pet + CARE_BOND.treat);
  assert.equal(podV4.care.pod.supporters, 4);
  assert.equal(
    JSON.stringify(royalStore.state.profiles || {}),
    podProfilesBefore,
    'pod treat pays no seeds to a wallet yet'
  );

  let podCap = podV4;
  for (let i = 0; i < 30; i += 1) {
    careStep();
    podCap = await royal.podCare({
      tokenId: podCard,
      action: 'poke',
      visitor: `visitor-${String(i + 10).padStart(4, '0')}`,
    });
  }
  assert.equal(podCap.care.pod.xp, CARE_POD_XP_CAP, 'pod XP stops at the head start cap');
  assert.equal(podCap.care.pod.bond, CARE_POD_BOND_CAP, 'pod bond stops at the head start cap');
  assert.equal(podCap.progress.xp, CARE_POD_XP_CAP, 'card XP keeps the capped pod head start');
  assert.equal(podCap.care.bond, CARE_POD_BOND_CAP, 'card bond keeps the capped pod head start');
  assert.equal(podCap.care.pod.seeds, CARE_DAILY_SEEDS.treat, 'pod pokes do not touch saved seeds');
  careStep();
  const podOverCap = await royal.podCare({ tokenId: podCard, action: 'treat', visitor: 'visitor-0999' });
  assert.equal(podOverCap.gained.bond, 0, 'pod care over the bond cap adds no bond');
  assert.equal(podOverCap.gained.xp, 0, 'pod care over the XP cap adds no XP');
  assert.equal(podOverCap.gained.seeds, CARE_DAILY_SEEDS.treat, 'pod treat still saves seeds until the seed cap');
  assert.equal(podOverCap.care.pod.bond, CARE_POD_BOND_CAP);
  assert.equal(podOverCap.care.pod.xp, CARE_POD_XP_CAP);
  let podSeedCap = podOverCap;
  for (let i = 0; i < 8; i += 1) {
    careStep();
    podSeedCap = await royal.podCare({
      tokenId: podCard,
      action: 'treat',
      visitor: `visitor-2${String(i).padStart(3, '0')}`,
    });
  }
  assert.equal(podSeedCap.care.pod.seeds, CARE_POD_SEEDS_CAP, 'pod treat seeds stop at the head start cap');
  assert.equal(podSeedCap.gained.seeds, 0, 'pod treat over the seed cap adds no seeds');
  assert.equal(podSeedCap.gained.bond, 0);
  careStep();
  const podFullPress = await royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'visitor-0998' });
  assert.equal(podFullPress.gained.bond, 0);
  assert.equal(podFullPress.gained.xp, 0);
  assert.equal(podFullPress.gained.seeds, 0);
  assert.equal(podFullPress.care.podBadgeEarned, true, 'Pod Raised stays earned');

  // A new UTC day lets the same visitor care again, but the head start stays capped.
  royalNow = Date.UTC(2027, 0, 16, 0, 0, 5);
  const podNextDay = await royal.podCare({ tokenId: podCard, action: 'poke', visitor: 'visitor-0001' });
  assert.equal(podNextDay.gained.bond, 0, 'the pod head start cap is lifetime, not daily');
  assert.equal(podNextDay.gained.xp, 0);
  assert.equal(podNextDay.gained.seeds, 0);
  assert.equal(podNextDay.care.pod.supporters, 44, 'a returning visitor is not counted twice');
  assert.equal(
    JSON.stringify(royalStore.state.profiles || {}),
    podProfilesBefore,
    'pod care never pays seeds to a wallet before adoption'
  );

  // The first owner gets the saved pod Treat seeds at adoption, paid once.
  const seedsBeforeCredit = royalStore.state.profiles[careOwner]?.seeds || 0;
  const credited = creditPodTreat(royalStore, { token: podCard, owner: careOwner }, royalNow);
  assert.equal(credited, CARE_POD_SEEDS_CAP, 'adoption pays the saved pod Treat seeds to the first owner');
  assert.equal(royalStore.state.profiles[careOwner].seeds, seedsBeforeCredit + CARE_POD_SEEDS_CAP);
  assert.equal(royalStore.state.seedAwards[`podtreat:${podCard}`].amount, CARE_POD_SEEDS_CAP);
  assert.equal(
    creditPodTreat(royalStore, { token: podCard, owner: careOwner }, royalNow),
    0,
    'saved pod Treat seeds pay only once'
  );
  assert.equal(royalStore.state.profiles[careOwner].seeds, seedsBeforeCredit + CARE_POD_SEEDS_CAP);
  const podPaidCare = await royal.progressFor();
  assert.equal(podPaidCare.progress[String(podCard)].care.pod.seeds, 0, 'paid seeds leave the card bank');
  pass('pod nursery: card keeps capped bond and XP, pod Treat saves seeds for the first owner, one press per visitor per day, Pod Raised at 3 visitors');

  // AI battle rounds: choices, guard, Signature Move, strain and hangout
  // effects, care perks, gauntlet, squad, weekly rival, daily puzzle, practice.
  assert.equal(BATTLE_WIN_XP, 10);
  const crewOne = buildBattleFighter(collection.getToken(1), 1);
  assert.equal(crewOne.role, 'Tank', 'the highest trait sets the battle role');
  assert.equal(crewOne.roleFeeds, 'HP and defense');
  assert.ok(crewOne.strainText.length > 0, 'each strain shows its effect');
  assert.ok(crewOne.moveText.length > 0, 'each Signature Move shows its effect');
  assert.equal(hangoutEdge('Couch Fort', 'Star Van'), 1.1, 'hangout ring bonus');
  assert.equal(hangoutEdge('Star Van', 'Couch Fort'), 0.9, 'hangout ring weakness');
  const homeFighter = buildBattleFighter(collection.getToken(1), 1, { arena: 'Couch Fort' });
  assert.ok(homeFighter.homeBonus && homeFighter.maxHp > crewOne.maxHp, 'home hangout gives a small stat bonus');
  assert.equal(bondRestFactor(0), 1);
  assert.equal(bondRestFactor(50), 0.9);
  assert.equal(bondRestFactor(200), 0.8);
  assert.equal(battleWinXpForBadges(0), 10);
  assert.equal(battleWinXpForBadges(1), 11);
  assert.equal(battleWinXpForBadges(5), 12, 'badge XP bonus stays small');

  const duelStore = await createStore(path.join(tempDir, 'duel.json'));
  for (let id = 1; id <= 8; id += 1) {
    duelStore.state.assets[String(id)] = {
      token: id,
      assetId: String(920000 + id),
      metadataBase: PUBLIC,
      assetUrl: `${PUBLIC}/a/${id}.png#i`,
    };
  }
  const duelOwner = algosdk.generateAccount().addr.toString();
  stubHoldings.set(
    duelOwner,
    [1, 3, 4, 5, 6].map((id) => ({ assetId: 920000 + id, amount: 1n }))
  );
  duelStore.state.progress['1'] = { xp: 0, wins: 0, losses: 0, battleCooldownUntil: 0 };
  duelStore.state.progress['3'] = { xp: MASTERY_XP[9], wins: 0, losses: 0, battleCooldownUntil: 0 };
  duelStore.state.progress['4'] = { xp: MASTERY_XP[19], wins: 0, losses: 0, battleCooldownUntil: 0 };
  duelStore.state.progress['5'] = { xp: MASTERY_XP[9], wins: 0, losses: 0, battleCooldownUntil: 0 };
  duelStore.state.progress['6'] = { xp: 0, wins: 0, losses: 0, battleCooldownUntil: 0 };
  let duelNow = 1_900_000_000_000;
  duelStore.state.care = {
    '6': {
      bond: 50,
      used: { poke: true, treat: true, pet: true },
      badges: { care: { at: new Date(duelNow).toISOString() } },
      day: null,
      dayPoints: 0,
      dayActions: {},
      daySeeds: 0,
      dayXp: 0,
      cooldownUntil: 0,
      pod: { bond: 0, xp: 0, visitors: {}, supported: {} },
    },
  };
  await duelStore.save();
  const duelSeeds = createSeedKeeper({
    store: duelStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781911512,
    threshold: 1000,
  });
  const duel = createBattleManager({
    store: duelStore,
    collection,
    algod: stubAlgod,
    treasury,
    config: { publicBaseUrl: PUBLIC },
    network: config.network,
    seeds: duelSeeds,
    now: () => duelNow,
    rng: () => 0.5,
    arenaRng: () => 0,
  });
  // A simple player: use the Signature Move when under 60% HP, else Attack.
  const playOut = async (started, actions = []) => {
    let last = started;
    let index = 0;
    let guard = 0;
    while (!last.done && guard < 200) {
      guard += 1;
      let action = actions[index];
      index += 1;
      if (!action) {
        const lead = last.players?.[last.playerIndex ?? 0];
        action = lead && lead.moveKey && !lead.moveUsed && lead.hp < lead.maxHp * 0.6 ? 'move' : 'attack';
      }
      last = await duel.actBattle({
        address: duelOwner,
        battleId: started.battleId,
        action,
        baseUrl: PUBLIC,
      });
    }
    return last;
  };

  // Random arena: the client cannot pick it. A card gets the home bonus
  // only when its hangout matches the rolled arena.
  const duelHome = createBattleManager({
    store: duelStore,
    collection,
    algod: stubAlgod,
    treasury,
    config: { publicBaseUrl: PUBLIC },
    network: config.network,
    seeds: duelSeeds,
    now: () => duelNow,
    rng: () => 0,
  });
  const homeStart = await duelHome.startBattle({
    address: duelOwner,
    mode: 'practice',
    tokenId: 1,
    arena: 'Star Van',
  });
  assert.equal(homeStart.arena, BATTLE_ARENAS[0], 'the random arena ignores the requested arena');
  assert.equal(homeStart.players[0].homeBonus, true, 'home bonus when the arena matches the hangout');
  assert.equal(
    homeStart.players[0].maxHp,
    buildBattleFighter(collection.getToken(1), 1, { arena: BATTLE_ARENAS[0] }).maxHp,
    'home arena gives +8% stats'
  );

  // Practice: no rest, no HSED, no XP. Guard halves the next hit. Move works once.
  const practiceStart = await duel.startBattle({
    address: duelOwner,
    mode: 'practice',
    tokenId: 1,
    arena: 'Couch Fort',
  });
  assert.equal(practiceStart.mode, 'practice');
  assert.equal(practiceStart.arena, BATTLE_ARENAS[0], 'the arena comes from the random roll');
  assert.ok(practiceStart.turnNote.length > 0, 'turn order is shown before the fight');
  assert.equal(practiceStart.players[0].role, 'Tank');
  assert.equal(practiceStart.enemies[0].tokenId, 211);
  assert.equal(
    practiceStart.players[0].homeBonus,
    true,
    'home bonus when the random arena matches the hangout'
  );
  assert.equal(
    practiceStart.players[0].maxHp,
    buildBattleFighter(collection.getToken(1), 1, { arena: practiceStart.arena }).maxHp,
    'care never changes battle power'
  );
  await assert.rejects(
    () =>
      duel.actBattle({
        address: algosdk.generateAccount().addr.toString(),
        battleId: practiceStart.battleId,
        action: 'attack',
      }),
    (err) => err.code === 'NOT_OWNER'
  );
  await assert.rejects(
    () =>
      duel.actBattle({
        address: duelOwner,
        battleId: practiceStart.battleId,
        action: 'dance',
      }),
    (err) => err.code === 'BAD_ACTION'
  );
  const practiceFresh = await duel.startBattle({
    address: duelOwner,
    mode: 'practice',
    tokenId: 1,
    arena: 'Couch Fort',
  });
  await assert.rejects(
    () =>
      duel.actBattle({
        address: duelOwner,
        battleId: practiceStart.battleId,
        action: 'attack',
      }),
    (err) => err.code === 'BATTLE_NOT_FOUND',
    'a new fight drops the old unfinished one'
  );
  const guardRound = await duel.actBattle({
    address: duelOwner,
    battleId: practiceFresh.battleId,
    action: 'guard',
    baseUrl: PUBLIC,
  });
  assert.equal(guardRound.done, false);
  assert.ok(guardRound.lines.some((line) => /guards\./.test(line.text)), 'guard is logged');
  assert.ok(
    guardRound.lines.some((line) => /guard: half damage/.test(line.text)),
    'guard halves the next hit'
  );
  assert.ok(
    guardRound.players[0].hp > practiceFresh.players[0].maxHp - 9,
    'a guarded hit deals less than a full hit'
  );
  const moveRound = await duel.actBattle({
    address: duelOwner,
    battleId: practiceFresh.battleId,
    action: 'move',
    baseUrl: PUBLIC,
  });
  assert.ok(
    moveRound.lines.some((line) => /Frost Nap/.test(line.text) && /heals/.test(line.text)),
    'the Signature Move is active'
  );
  assert.equal(moveRound.players[0].moveUsed, true);
  await assert.rejects(
    () =>
      duel.actBattle({
        address: duelOwner,
        battleId: practiceFresh.battleId,
        action: 'move',
        baseUrl: PUBLIC,
      }),
    (err) => err.code === 'MOVE_USED'
  );
  const practiceEnd = await playOut(moveRound);
  assert.equal(practiceEnd.done, true);
  assert.ok(practiceEnd.reason.length > 0, 'the result gives a reason');
  assert.equal(practiceEnd.seedReward.amount, 0, 'practice pays no HSED');
  assert.equal(practiceEnd.chain, null, 'practice writes no chain update');
  assert.equal(duelStore.state.progress['1'].battleCooldownUntil || 0, 0, 'practice starts no rest');
  assert.equal(duelStore.state.progress['1'].wins || 0, 0, 'practice changes no record');
  assert.ok(practiceEnd.log.length > 0);
  pass('AI battle rounds: stat roles, turn order, Guard, one-use Signature Move, practice pays nothing');

  // Normal fight: win pays HSED and small XP; bond shortens rest; badges show.
  duelNow += 1;
  const normalStart = await duel.startBattle({
    address: duelOwner,
    mode: 'normal',
    tokenId: 6,
    arena: 'Couch Fort',
  });
  const normalEnd = await playOut(normalStart);
  assert.equal(normalEnd.done, true);
  assert.equal(normalEnd.arena, BATTLE_ARENAS[0], 'the normal fight arena comes from the random roll');
  assert.equal(normalEnd.players[0].tokenId, 6);
  assert.equal(normalEnd.players[0].homeBonus, true, 'home bonus when the random arena matches the hangout');
  assert.equal(normalEnd.won, true, 'the home arena card wins the fixed test fight');
  assert.equal(normalEnd.seedReward.amount, 10, 'a Lv 1 win pays 10 HSED');
  assert.equal(normalEnd.progress.xp, 11, 'Care Pal badge adds +10% battle win XP');
  assert.deepEqual(normalEnd.players[0].badges, ['Care Pal'], 'badges show next to the fighter');
  assert.equal(
    normalEnd.progress.battleCooldownRemainingMs,
    Math.round(BATTLE_COOLDOWN_MS * 0.9),
    'bond 50 shortens the rest by 10%'
  );
  assert.equal(
    normalEnd.players[0].attack,
    buildBattleFighter(collection.getToken(6), 1, { arena: normalStart.arena }).attack,
    'care does not change battle power'
  );
  assert.equal(normalEnd.chain.status, 'confirmed');
  await assert.rejects(
    () =>
      duel.actBattle({
        address: duelOwner,
        battleId: normalStart.battleId,
        action: 'attack',
        baseUrl: PUBLIC,
      }),
    (err) => err.code === 'BATTLE_DONE'
  );
  pass('AI battle win: HSED reward, small XP with badge bonus, bond rest perk, chain update');

  // Gauntlet: 3 rivals in a row, HP carries over, rewards grow per cleared rival.
  duelStore.state.progress['6'] = {
    ...duelStore.state.progress['6'],
    xp: MASTERY_XP[18],
    levelsGained: 0,
    battleCooldownUntil: 0,
  };
  await duelStore.save();
  const gauntletStart = await duel.startBattle({
    address: duelOwner,
    mode: 'gauntlet',
    tokenId: 6,
    arena: 'Couch Fort',
  });
  assert.equal(gauntletStart.stage.total, GAUNTLET_STAGES);
  assert.equal(gauntletStart.enemies.length, GAUNTLET_STAGES);
  assert.ok(
    gauntletStart.enemies.every((fighter) => fighter.level === 18),
    'gauntlet rivals roll L-2, L-1 or L (fixed roll gives Lv 18)'
  );
  const gauntletEnd = await playOut(gauntletStart);
  assert.equal(gauntletEnd.done, true);
  assert.equal(gauntletEnd.won, true, 'a Lv 19 card clears the gauntlet');
  assert.equal(gauntletEnd.stagesCleared, GAUNTLET_STAGES);
  const lv19Win = battleWinSeedsForLevel(19);
  assert.equal(
    gauntletEnd.seedReward.amount,
    lv19Win + Math.round(lv19Win * 1.5) + lv19Win * 2,
    'gauntlet rewards grow per cleared rival'
  );
  assert.equal(gauntletEnd.progress.xp, MASTERY_XP[18] + 11);
  assert.equal(gauntletEnd.chain.status, 'confirmed');
  pass('gauntlet: 3 rivals in a row, HP carries over, rewards grow 1x, 1.5x and 2x');

  // Weekly rival: one fixed rival for everyone this week, wins on a table.
  duelStore.state.progress['6'] = { ...duelStore.state.progress['6'], battleCooldownUntil: 0 };
  await duelStore.save();
  const weeklyInfo = await duel.weeklyState({ address: duelOwner });
  assert.equal(weeklyInfo.rival.level, WEEKLY_RIVAL_LEVEL);
  assert.equal(weeklyInfo.arena, weeklyInfo.rival.hangout, 'the rival fights at home');
  const weeklyStart = await duel.startBattle({ address: duelOwner, mode: 'weekly', tokenId: 6 });
  assert.equal(weeklyStart.enemies[0].tokenId, weeklyInfo.rival.tokenId);
  assert.equal(weeklyStart.arena, weeklyInfo.arena);
  const weeklyEnd = await playOut(weeklyStart);
  assert.equal(weeklyEnd.done, true);
  assert.equal(weeklyEnd.won, true, 'the Lv 19 card beats the weekly rival');
  assert.equal(weeklyEnd.seedReward.amount, battleWinSeedsForLevel(19));
  const weeklyAfter = await duel.weeklyState({ address: duelOwner });
  assert.equal(weeklyAfter.mine.wins, 1, 'the weekly table counts wins');
  assert.equal(weeklyAfter.top[0].address, duelOwner);
  pass('weekly rival: one strong rival for the week, win pays HSED, wins on a table');

  // Squad: pick 3 cards, fight in order, each entered card rests.
  duelStore.state.progress['1'] = {
    ...duelStore.state.progress['1'],
    xp: MASTERY_XP[9],
    battleCooldownUntil: 0,
  };
  await duelStore.save();
  duelNow += 1;
  const squadStart = await duel.startBattle({
    address: duelOwner,
    mode: 'squad',
    tokenIds: [1, 3, 5],
    arena: 'Couch Fort',
  });
  assert.equal(squadStart.players.length, 3);
  assert.equal(squadStart.enemies.length, 3);
  assert.deepEqual(squadStart.players.map((fighter) => fighter.tokenId), [1, 3, 5]);
  await assert.rejects(
    () => duel.startBattle({ address: duelOwner, mode: 'squad', tokenIds: [1, 3], arena: 'Couch Fort' }),
    (err) => err.code === 'BAD_SQUAD'
  );
  const squadEnd = await playOut(squadStart);
  assert.equal(squadEnd.done, true);
  assert.equal(squadEnd.won, true, 'the Lv 10 squad wins its test battle');
  const entered = squadEnd.players.filter((fighter) => fighter.entered);
  assert.ok(entered.length >= 1);
  assert.equal(
    squadEnd.seedReward.amount,
    entered.reduce((sum, fighter) => sum + battleWinSeedsForLevel(fighter.level), 0),
    'each entered card pays its own win reward'
  );
  for (const fighter of squadEnd.players) {
    const id = String(fighter.tokenId);
    const cooling = (duelStore.state.progress[id]?.battleCooldownUntil || 0) > duelNow;
    assert.equal(cooling, fighter.entered, `card ${id} rests only when it fought`);
  }
  pass('squad battle: 3 cards fight in order, entered cards rest and pay their win reward');

  // Squad rivals scale to the card they face, not only the first pick.
  duelStore.state.progress['1'] = { ...duelStore.state.progress['1'], xp: MASTERY_XP[9], battleCooldownUntil: 0 };
  duelStore.state.progress['3'] = { ...duelStore.state.progress['3'], xp: MASTERY_XP[11], battleCooldownUntil: 0 };
  duelStore.state.progress['5'] = { ...duelStore.state.progress['5'], xp: MASTERY_XP[7], battleCooldownUntil: 0 };
  await duelStore.save();
  const mixedSquad = await duel.startBattle({
    address: duelOwner,
    mode: 'squad',
    tokenIds: [1, 3, 5],
  });
  assert.deepEqual(mixedSquad.players.map((fighter) => fighter.level), [10, 12, 8]);
  assert.deepEqual(
    mixedSquad.enemies.map((fighter) => fighter.level),
    [10, 12, 8],
    'each squad rival is the level of the card it faces (fixed roll gives no offset)'
  );

  // Daily puzzle: same 3 rivals, arena and rolls for all players; score table;
  // first win each UTC day pays HSED and never changes the card record.
  const dailyInfo = await duel.dailyState({ address: duelOwner });
  const dailyInfoAgain = await duel.dailyState({});
  assert.deepEqual(
    dailyInfo.rivals.map((rival) => rival.tokenId),
    dailyInfoAgain.rivals.map((rival) => rival.tokenId),
    'the daily puzzle uses the same rivals for everyone'
  );
  assert.equal(dailyInfo.level, DAILY_PUZZLE_LEVEL);
  const beforeDaily = JSON.stringify(duelStore.state.progress['4']);
  duelNow += 1;
  const dailyStart = await duel.startBattle({
    address: duelOwner,
    mode: 'daily',
    tokenId: 4,
  });
  assert.equal(dailyStart.arena, dailyInfo.arena);
  assert.equal(dailyStart.enemies.length, 3);
  assert.deepEqual(
    dailyStart.enemies.map((fighter) => fighter.tokenId),
    dailyInfo.rivals.map((rival) => rival.tokenId)
  );
  assert.ok(dailyStart.enemies.every((fighter) => fighter.level === DAILY_PUZZLE_LEVEL));
  const dailyEnd = await playOut(dailyStart);
  assert.equal(dailyEnd.done, true);
  assert.equal(dailyEnd.won, true, 'the Lv 20 card clears the daily puzzle');
  assert.equal(dailyEnd.seedReward.amount, DAILY_PUZZLE_SEEDS, 'first daily win pays HSED');
  assert.equal(JSON.stringify(duelStore.state.progress['4']), beforeDaily, 'daily puzzle keeps the card record and rest unchanged');
  assert.equal(dailyEnd.chain, null, 'daily puzzle writes no chain update');
  const dailyAfter = await duel.dailyState({ address: duelOwner });
  const expectedDailyScore =
    dailyEnd.stagesCleared * 100 +
    Math.round((dailyEnd.players[0].hp / dailyEnd.players[0].maxHp) * 100);
  assert.equal(dailyAfter.mine.score, expectedDailyScore, 'score is rivals beaten x 100 plus HP left %');
  assert.equal(dailyAfter.mine.rewarded, true);
  assert.equal(dailyAfter.top[0].address, duelOwner);
  const dailyRepeat = await duel.startBattle({ address: duelOwner, mode: 'daily', tokenId: 4 });
  const dailyRepeatEnd = await playOut(dailyRepeat);
  assert.equal(dailyRepeatEnd.won, true, 'the same puzzle gives the same rolls');
  assert.equal(dailyRepeatEnd.seedReward.amount, 0, 'the daily HSED prize pays once per UTC day');
  pass('daily puzzle: same rivals and rolls for all, score table, one HSED prize per UTC day, no rest');

  // Discord /battle: signed slash command, Attack/Guard/Signature Move
  // buttons, private refusals, and the win shows on the website leaderboard.
  const discordPatches = [];
  const discordFetch = async (url, options = {}) => {
    discordPatches.push({
      url: String(url),
      method: options.method || 'GET',
      headers: options.headers || {},
      body: options.body ? JSON.parse(options.body) : null,
    });
    return { ok: true, status: 200, json: async () => ({}), text: async () => '{}' };
  };
  const quietLog = { warn() {}, log() {} };
  const stubSeeds = {
    profileFor: async () => ({
      seeds: 25,
      claimable: 25,
      threshold: 1000,
      canClaim: false,
      claimInProgress: false,
    }),
  };
  const stubMinter = { saleInfo: () => salePriceInfo(2, 420, 5_000_000) };
  const discord = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: '',
    guildId: '',
    battles: duel,
    seeds: stubSeeds,
    minter: stubMinter,
    store: duelStore,
    gameBaseUrl: PUBLIC,
    fetchImpl: discordFetch,
    log: quietLog,
    now: () => duelNow,
  });
  assert.equal(discord.enabled, true);
  assert.equal(discord.canRegister, false);
  assert.equal(cleanBotToken(' Bot\nMTIz.abc.def\u201d '), 'MTIz.abc.def', 'mobile token junk is removed');
  const sampleToken = `${Buffer.from(TEST_DISCORD_APP_ID).toString('base64url')}.abc.defghijklmnopqrstuvwxyz0123456789ABCDEFGHIJ`;
  assert.equal(
    describeBotToken({ token: sampleToken, applicationId: TEST_DISCORD_APP_ID }),
    'ok',
    'a well-formed bot token passes the shape check'
  );
  assert.match(
    describeBotToken({ token: TEST_DISCORD_APP_ID, applicationId: TEST_DISCORD_APP_ID }),
    /application ID/
  );
  assert.match(
    describeBotToken({ token: 'not-a-token', applicationId: TEST_DISCORD_APP_ID }),
    /does not look like a bot token/
  );
  assert.equal(await discord.registerCommands(), false, 'no bot token makes no Discord command call');
  assert.equal(discordPatches.length, 0);
  const signed = (payload) => {
    const rawBody = Buffer.from(JSON.stringify(payload));
    const timestamp = String(Math.floor(duelNow / 1000));
    const signature = crypto
      .sign(null, Buffer.concat([Buffer.from(timestamp), rawBody]), discordKeys.privateKey)
      .toString('hex');
    return { signature, timestamp, rawBody };
  };
  const ping = await discord.handleInteraction(signed({ type: 1 }));
  assert.equal(ping.status, 200);
  assert.deepEqual(ping.body, { type: 1 }, 'Discord PING answers with PONG');
  const badPing = await discord.handleInteraction({
    signature: '00'.repeat(64),
    timestamp: '1',
    rawBody: Buffer.from('{"type":1}'),
  });
  assert.equal(badPing.status, 401, 'a bad signature is rejected');

  // Reset card 6 to Lv 1 so the fixed rolls match the normal test win.
  duelNow += 1;
  duelStore.state.progress['6'] = {
    xp: 0,
    wins: 0,
    losses: 0,
    streak: 0,
    bestStreak: 0,
    levelsGained: 0,
    battleCooldownUntil: 0,
  };
  await duelStore.save();
  const discordUser = '555000111222333444';
  // Card autocomplete: Discord asks for cards the wallet holds while the
  // player types. Choices show no wallet address.
  const autoAck = await discord.handleInteraction(
    signed({
      type: 4,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-auto-token',
      member: { user: { id: discordUser } },
      data: {
        name: 'battle',
        options: [
          { name: 'wallet', type: 3, value: duelOwner },
          { name: 'card', type: 3, value: '', focused: true },
        ],
      },
    })
  );
  assert.equal(autoAck.status, 200);
  assert.equal(autoAck.body.type, 8, 'autocomplete answers with choices');
  assert.deepEqual(
    autoAck.body.data.choices.map((choice) => choice.value),
    ['1', '3', '4', '5', '6'],
    'autocomplete lists the cards the wallet holds'
  );
  assert.ok(
    autoAck.body.data.choices.some((choice) => choice.name.includes('Shroomie')),
    'autocomplete choices show the pal name'
  );
  assert.ok(!JSON.stringify(autoAck.body).includes(duelOwner), 'autocomplete hides the wallet address');
  const autoNarrow = await discord.handleInteraction(
    signed({
      type: 4,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-auto-2-token',
      member: { user: { id: discordUser } },
      data: {
        name: 'battle',
        options: [
          { name: 'wallet', type: 3, value: duelOwner },
          { name: 'card', type: 3, value: '6', focused: true },
        ],
      },
    })
  );
  assert.deepEqual(
    autoNarrow.body.data.choices.map((choice) => choice.value),
    ['6'],
    'typing a card number narrows the list'
  );
  const autoNoWallet = await discord.handleInteraction(
    signed({
      type: 4,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-auto-3-token',
      member: { user: { id: discordUser } },
      data: { name: 'battle', options: [{ name: 'card', type: 3, value: '6', focused: true }] },
    })
  );
  assert.deepEqual(autoNoWallet.body.data.choices, [], 'no wallet means no card list');
  const startAck = await discord.handleInteraction(
    signed({
      type: 2,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-start-token',
      member: { user: { id: discordUser } },
      data: {
        name: 'battle',
        options: [
          { name: 'card', type: 3, value: '6' },
          { name: 'wallet', type: 3, value: duelOwner },
        ],
      },
    })
  );
  assert.equal(startAck.status, 200);
  assert.deepEqual(startAck.body, { type: 5 }, 'the slash command is deferred while ownership is checked');
  await startAck.done;
  const startPatch = discordPatches.at(-1);
  assert.equal(startPatch.method, 'PATCH');
  assert.equal(
    startPatch.url,
    `https://discord.com/api/v10/webhooks/${TEST_DISCORD_APP_ID}/interaction-start-token/messages/@original`
  );
  assert.equal(startPatch.body.components.length, 1);
  const buttons = startPatch.body.components[0].components;
  assert.deepEqual(
    buttons.map((button) => button.label),
    ['Attack', 'Guard', 'Signature Move']
  );
  const startText = JSON.stringify(startPatch.body);
  assert.ok(!startText.includes(duelOwner), 'Discord battle messages never show wallet addresses');
  assert.ok(startText.includes(`${PUBLIC}/play`), 'the battle message links to the game');
  assert.ok(startText.includes('Couch Fort'), 'the battle message shows the random arena');
  const battleId = buttons[0].custom_id.split(':').pop();
  const attackId = `tp:b:a:${battleId}`;
  assert.equal(buttons[0].custom_id, attackId);

  // Another Discord user cannot use the buttons.
  const beforeIntruder = discordPatches.length;
  const intruder = await discord.handleInteraction(
    signed({
      type: 3,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-intruder-token',
      member: { user: { id: '999000111222333444' } },
      data: { custom_id: attackId },
    })
  );
  assert.equal(intruder.status, 200);
  assert.equal(intruder.body.type, 4);
  assert.equal(intruder.body.data.flags, 64, 'a refused click gets a private notice');
  assert.equal(intruder.done, null);
  assert.equal(discordPatches.length, beforeIntruder, 'a refused click does not edit the battle message');
  // Website API cannot act on a Discord battle either.
  await assert.rejects(
    () => duel.actBattle({ address: duelOwner, battleId, action: 'attack' }),
    (err) => err.code === 'NOT_OWNER',
    'a Discord battle only takes actions from its Discord owner'
  );

  // Play the fight with the buttons until it ends.
  let clickCount = 0;
  let finalPatch = null;
  while (clickCount < 60) {
    clickCount += 1;
    const record = duelStore.state.battles[battleId];
    if (!record || record.done) {
      finalPatch = discordPatches.at(-1).body;
      break;
    }
    const lead = record.players[record.playerIndex];
    const wantMove = lead.hp < lead.maxHp * 0.6 && !lead.moveUsed && lead.moveKey;
    const code = wantMove ? 'm' : 'a';
    const clickAck = await discord.handleInteraction(
      signed({
        type: 3,
        application_id: TEST_DISCORD_APP_ID,
        token: `interaction-click-${clickCount}`,
        member: { user: { id: discordUser } },
        data: { custom_id: `tp:b:${code}:${battleId}` },
      })
    );
    assert.equal(clickAck.status, 200);
    assert.deepEqual(clickAck.body, { type: 6 }, 'a button click updates the message after the round');
    await clickAck.done;
  }
  assert.ok(finalPatch, 'the fight ends through buttons');
  assert.equal(finalPatch.components.length, 0, 'buttons go away when the fight is over');
  const finalText = JSON.stringify(finalPatch);
  assert.ok(/Victory for Shroomie/.test(finalText), 'the result shows the win');
  assert.ok(/\+11 XP/.test(finalText), 'the result shows the battle XP');
  assert.ok(/\+10 HSED seeds/.test(finalText), 'the result shows the HSED seed reward');
  assert.ok(!finalText.includes(duelOwner), 'the result hides the wallet address');
  assert.ok(finalText.includes(`${PUBLIC}/play`), 'the result links to the game');
  assert.ok(!/https?:\/\/(?!nugz\.test)/.test(finalText), 'the result has no node links or other URLs');
  assert.equal(duelStore.state.progress['6'].wins, 1, 'the Discord win is saved on the card');
  assert.equal(duelStore.state.progress['6'].xp, 11);
  // A finished battle button gives a private notice and changes nothing.
  const stale = await discord.handleInteraction(
    signed({
      type: 3,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-stale-token',
      member: { user: { id: discordUser } },
      data: { custom_id: attackId },
    })
  );
  assert.equal(stale.body.type, 4);
  assert.equal(stale.body.data.flags, 64, 'a finished battle button answers in private');

  // The win shows on the website leaderboard (card and wallet).
  duelStore.state.mints.real.push({ token: 6, owner: duelOwner, assetId: '920006' });
  await duelStore.save();
  const websiteBoard = await duel.leaderboard();
  const discordCard = websiteBoard.cards.find((card) => card.tokenId === 6);
  assert.ok(discordCard, 'a Discord battle win shows on the website card leaderboard');
  assert.equal(discordCard.wins, 1);
  assert.equal(discordCard.xp, 11);
  assert.equal(discordCard.holder, duelOwner);
  const discordWallet = websiteBoard.wallets.find((wallet) => wallet.address === duelOwner);
  assert.ok(discordWallet, 'a Discord battle win shows on the website wallet leaderboard');
  assert.equal(discordWallet.wins, 1);
  assert.equal(discordWallet.xp, 11);

  // Extra slash commands: help, pal, care, seeds, leaderboard, price and the
  // gauntlet and daily battle starters. All replies hide the wallet address.
  const runDiscordCommand = async (name, options = []) => {
    const before = discordPatches.length;
    const ack = await discord.handleInteraction(
      signed({
        type: 2,
        application_id: TEST_DISCORD_APP_ID,
        token: `cmd-${name}`,
        member: { user: { id: discordUser } },
        data: { name, options },
      })
    );
    assert.equal(ack.status, 200);
    assert.deepEqual(ack.body, { type: 5 }, `/${name} is deferred`);
    await ack.done;
    assert.equal(discordPatches.length, before + 1, `/${name} edits its reply`);
    return discordPatches.at(-1).body;
  };
  const helpReply = await runDiscordCommand('help');
  const helpText = JSON.stringify(helpReply);
  assert.ok(helpText.includes('/battle') && helpText.includes('/gauntlet') && helpText.includes('/daily'));
  assert.ok(helpText.includes('/pal') && helpText.includes('/care') && helpText.includes('/seeds'));
  assert.ok(helpText.includes('/leaderboard') && helpText.includes('/price'));
  assert.ok(helpText.includes('/link'), '/help shows the wallet link command');
  assert.ok(helpText.includes(`${PUBLIC}/play`), '/help links to the game');
  assert.ok(helpText.includes('Care never changes battle power'));
  assert.ok(!helpText.includes(duelOwner), '/help hides wallet addresses');
  const palReply = await runDiscordCommand('pal', [
    { name: 'card', type: 3, value: '6' },
    { name: 'wallet', type: 3, value: duelOwner },
  ]);
  const palText = JSON.stringify(palReply);
  assert.ok(palText.includes('Shroomie') && palText.includes('Care bond'), '/pal shows the card');
  assert.ok(palText.includes(`${PUBLIC}/a/6.png`), '/pal shows the card art');
  assert.ok(!palText.includes(duelOwner), '/pal hides the wallet address');
  const careReply = await runDiscordCommand('care', [
    { name: 'card', type: 3, value: '6' },
    { name: 'wallet', type: 3, value: duelOwner },
  ]);
  const careText = JSON.stringify(careReply);
  assert.ok(careText.includes('Next care') && careText.includes('Bond:'), '/care shows care status');
  assert.ok(careText.includes('Care never changes battle power'));
  assert.ok(!careText.includes(duelOwner), '/care hides the wallet address');
  const seedsReply = await runDiscordCommand('seeds', [{ name: 'wallet', type: 3, value: duelOwner }]);
  const seedsText = JSON.stringify(seedsReply);
  assert.ok(seedsText.includes('Seed balance: 25'), '/seeds shows the balance');
  assert.ok(seedsText.includes('1000'), '/seeds shows the claim threshold');
  assert.ok(!seedsText.includes(duelOwner), '/seeds hides the wallet address');
  const boardReply = await runDiscordCommand('leaderboard');
  const boardText = JSON.stringify(boardReply);
  assert.ok(boardText.includes('Top cards') && boardText.includes('Top wallets'));
  assert.ok(boardText.includes('Shroomie'), '/leaderboard shows the top cards');
  assert.ok(boardText.includes(`${PUBLIC}/play`), '/leaderboard links to the game');
  assert.ok(!boardText.includes(duelOwner), '/leaderboard hides wallet addresses');
  const priceReply = await runDiscordCommand('price');
  const priceText = JSON.stringify(priceReply);
  assert.ok(priceText.includes('5 ALGO'), '/price shows the current price');
  assert.ok(priceText.includes('2 of 420'), '/price shows the sold count');
  assert.ok(priceText.includes('Left at this price'), '/price shows how many are left');
  // Free card 6 for the extra battle modes.
  duelNow += 1;
  duelStore.state.progress['6'] = {
    ...duelStore.state.progress['6'],
    battleCooldownUntil: 0,
  };
  await duelStore.save();
  const gauntletReply = await runDiscordCommand('gauntlet', [
    { name: 'card', type: 3, value: '6' },
    { name: 'wallet', type: 3, value: duelOwner },
  ]);
  const gauntletText = JSON.stringify(gauntletReply);
  assert.ok(gauntletText.includes('Gauntlet'), '/gauntlet starts a gauntlet fight');
  assert.equal(gauntletReply.components.length, 1, '/gauntlet shows battle buttons');
  assert.ok(!gauntletText.includes(duelOwner), '/gauntlet hides the wallet address');
  const dailyReply = await runDiscordCommand('daily', [
    { name: 'card', type: 3, value: '6' },
    { name: 'wallet', type: 3, value: duelOwner },
  ]);
  const dailyText = JSON.stringify(dailyReply);
  assert.ok(dailyText.includes('Daily puzzle'), '/daily starts the daily puzzle');
  assert.equal(dailyReply.components.length, 1, '/daily shows battle buttons');
  assert.ok(!dailyText.includes(duelOwner), '/daily hides the wallet address');

  // Wallet link: /link gives a short private code. The wallet signs one
  // 0-ALGO request in the game. Then commands skip the wallet option.
  const linkAck = await discord.handleInteraction(
    signed({
      type: 2,
      application_id: TEST_DISCORD_APP_ID,
      token: 'cmd-link',
      member: { user: { id: discordUser } },
      data: { name: 'link' },
    })
  );
  assert.equal(linkAck.status, 200);
  assert.equal(linkAck.body.type, 5, '/link is deferred');
  assert.equal(linkAck.body.data?.flags, 64, '/link replies in private');
  await linkAck.done;
  const linkReply = discordPatches.at(-1).body;
  const linkText = JSON.stringify(linkReply);
  const linkCode = /Your code: \*\*([A-Z0-9]{6})\*\*/.exec(
    linkReply.embeds?.[0]?.description || ''
  )?.[1];
  assert.ok(linkCode, '/link shows a short code');
  assert.ok(linkText.includes(`${PUBLIC}/play?link=${linkCode}`), '/link opens the game with the code');
  assert.ok(!linkText.includes(duelOwner), '/link hides wallet addresses');
  const linkAccount = algosdk.generateAccount();
  const linkAddress = linkAccount.addr.toString();
  stubHoldings.set(linkAddress, [
    { assetId: 920006, amount: 1n },
    { assetId: 920008, amount: 1n },
  ]);
  const linkPrep = await prepareDiscordLink({
    store: duelStore,
    algod: stubAlgod,
    code: linkCode.toLowerCase(),
    address: linkAddress,
    now: () => duelNow,
  });
  assert.equal(linkPrep.txns.length, 1, 'the game prepares one wallet request to sign');
  const wrongLinkAccount = algosdk.generateAccount();
  await assert.rejects(
    () =>
      confirmDiscordLink({
        store: duelStore,
        attemptId: linkPrep.attemptId,
        address: wrongLinkAccount.addr.toString(),
        signedTxn: signFor(wrongLinkAccount, linkPrep.txns)[0],
        now: () => duelNow,
      }),
    (err) => err.code === 'SENDER_MISMATCH',
    'a different wallet cannot finish the link'
  );
  await assert.rejects(
    () =>
      confirmDiscordLink({
        store: duelStore,
        attemptId: linkPrep.attemptId,
        address: linkAddress,
        signedTxn: 'not-a-txn',
        now: () => duelNow,
      }),
    (err) => err.code === 'BAD_SIGNATURE',
    'a bad signature cannot finish the link'
  );
  const linkDone = await confirmDiscordLink({
    store: duelStore,
    attemptId: linkPrep.attemptId,
    address: linkAddress,
    signedTxn: signFor(linkAccount, linkPrep.txns)[0],
    now: () => duelNow,
  });
  assert.equal(linkDone.linked, true, 'the signed request links the wallet');
  assert.equal(linkedWallet(duelStore, discordUser), linkAddress, 'the Discord user is linked to the wallet');
  assert.equal(duelStore.state.discord.linkCodes?.[linkCode], undefined, 'a used code stops working');
  const autoLinked = await discord.handleInteraction(
    signed({
      type: 4,
      application_id: TEST_DISCORD_APP_ID,
      token: 'interaction-auto-link',
      member: { user: { id: discordUser } },
      data: { name: 'battle', options: [{ name: 'card', type: 3, value: '', focused: true }] },
    })
  );
  assert.deepEqual(
    autoLinked.body.data.choices.map((choice) => choice.value),
    ['6', '8'],
    'autocomplete uses the linked wallet when the wallet option is skipped'
  );
  assert.ok(
    !JSON.stringify(autoLinked.body).includes(linkAddress),
    'linked autocomplete hides the wallet address'
  );
  const linkedPal = await runDiscordCommand('pal', [{ name: 'card', type: 3, value: '6' }]);
  const linkedPalText = JSON.stringify(linkedPal);
  assert.ok(linkedPalText.includes('Shroomie'), '/pal works with the linked wallet');
  assert.ok(!linkedPalText.includes(linkAddress), '/pal hides the linked wallet address');
  const linkedSeeds = await runDiscordCommand('seeds');
  assert.ok(JSON.stringify(linkedSeeds).includes('Seed balance: 25'), '/seeds uses the linked wallet');
  const linkedNoCard = await runDiscordCommand('pal');
  assert.ok(
    JSON.stringify(linkedNoCard).includes('Pick a card from the list or type its number'),
    '/pal asks for a card when the card option is skipped'
  );
  duelNow += 1;
  duelStore.state.progress['8'] = {
    xp: 0,
    wins: 0,
    losses: 0,
    battleCooldownUntil: 0,
  };
  await duelStore.save();
  const linkedBattle = await runDiscordCommand('battle', [{ name: 'card', type: 3, value: '8' }]);
  const linkedBattleText = JSON.stringify(linkedBattle);
  assert.equal(
    linkedBattle.components.length,
    1,
    `/battle uses the linked wallet with only the card option: ${linkedBattleText}`
  );
  assert.ok(!linkedBattleText.includes(linkAddress), '/battle hides the linked wallet address');
  // An expired link code cannot start a link.
  const expiredCode = await discord.handleInteraction(
    signed({
      type: 2,
      application_id: TEST_DISCORD_APP_ID,
      token: 'cmd-link-expired',
      member: { user: { id: '777000111222333444' } },
      data: { name: 'link' },
    })
  );
  await expiredCode.done;
  const expiredReply = discordPatches.at(-1).body.embeds?.[0]?.description || '';
  const staleCode = /Your code: \*\*([A-Z0-9]{6})\*\*/.exec(expiredReply)?.[1];
  await assert.rejects(
    () =>
      prepareDiscordLink({
        store: duelStore,
        algod: stubAlgod,
        code: staleCode,
        address: linkAddress,
        now: () => duelNow + LINK_CODE_TTL_MS + 1,
      }),
    (err) => err.code === 'LINK_CODE_BAD',
    'an expired code cannot start a link'
  );
  const badLinkPrep = await call('POST', '/api/discord/link/prepare', {
    code: 'ZZZZZZ',
    address: buyer,
  });
  assert.equal(badLinkPrep.status, 404, 'the link API refuses an unknown code');
  assert.equal(badLinkPrep.json.error.code, 'LINK_CODE_BAD');

  // Command registration reads the list, then creates each missing command.
  const regCalls = [];
  const registrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    battles: duel,
    fetchImpl: async (url, options = {}) => {
      regCalls.push({
        url: String(url),
        method: options.method,
        headers: options.headers || {},
        body: options.body,
      });
      return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
    },
    log: quietLog,
  });
  assert.equal(registrar.canRegister, true);
  // The default game link is the live game, not the GitHub Pages art host.
  const defaultLinkMessage = buildBattleMessage(
    { arena: 'Test', round: 1, battleId: 'b1', players: [{ pal: 'A', level: 1, hp: 1, maxHp: 1 }], enemies: [] },
    {}
  );
  assert.ok(
    JSON.stringify(defaultLinkMessage).includes('https://toke-pals.onrender.com/play'),
    'Discord links open the game, not GitHub Pages'
  );
  assert.equal(await registrar.registerCommands(), true);
  assert.equal(regCalls.length, 2, 'one read and one write request');
  assert.equal(regCalls[0].method, 'GET', 'the server reads the current command list first');
  assert.equal(regCalls[1].method, 'PUT', 'the full list goes in one bulk overwrite request');
  assert.ok(
    regCalls.every((call) => call.method !== 'POST' && call.method !== 'PATCH'),
    'commands are not sent one by one, which trips the route limit'
  );
  assert.equal(
    regCalls[1].url,
    `https://discord.com/api/v10/applications/${TEST_DISCORD_APP_ID}/commands`
  );
  // Discord bot auth needs "Bot <token>"; "Bearer" gets a 401.
  assert.ok(regCalls.every((call) => call.headers.Authorization === 'Bot test-bot-token'));
  const registered = JSON.parse(regCalls[1].body);
  assert.equal(registered.length, DISCORD_COMMANDS.length, 'the bulk overwrite carries every command');
  assert.deepEqual(
    registered.map((command) => command.name),
    ['battle', 'gauntlet', 'daily', 'pal', 'care', 'seeds', 'leaderboard', 'price', 'link', 'help']
  );
  assert.equal(registered[0].name, BATTLE_COMMAND.name);
  assert.deepEqual(registered[0].options.map((opt) => opt.name), ['wallet', 'card']);
  assert.equal(
    registered[0].options.find((opt) => opt.name === 'wallet').required,
    false,
    'the wallet option is optional after /link'
  );
  // Discord rule: required options must come before optional ones. A required
  // card after the optional wallet made Discord refuse the whole command list.
  for (const command of registered) {
    let sawOptional = false;
    for (const option of command.options || []) {
      if (option.required) {
        assert.ok(
          !sawOptional,
          `/${command.name} lists a required option after an optional one`
        );
      } else {
        sawOptional = true;
      }
    }
  }
  const linkCommand = registered.find((command) => command.name === 'link');
  assert.equal((linkCommand.options || []).length, 0, '/link takes no options');
  const cardOption = registered[0].options.find((opt) => opt.name === 'card');
  assert.equal(cardOption.type, 3, 'the card option is text for autocomplete');
  assert.equal(cardOption.autocomplete, true, 'the card option asks Discord for choices');
  assert.ok(registered.every((command) => command.description.length <= 100));
  assert.ok(
    registered.every((command) =>
      (command.options || [])
        .filter((opt) => opt.name === 'card')
        .every((opt) => opt.type === 3 && opt.autocomplete === true)
    ),
    'every card option uses the wallet card list'
  );

  // A wake-up with the same command list writes nothing and saves the limit.
  const sameCalls = [];
  const sameRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    fetchImpl: async (url, options = {}) => {
      sameCalls.push({ url: String(url), method: options.method });
      return {
        ok: true,
        status: 200,
        json: async () =>
          DISCORD_COMMANDS.map((command) => ({ id: '1', application_id: TEST_DISCORD_APP_ID, ...command })),
        text: async () => '[]',
      };
    },
    log: quietLog,
  });
  assert.equal(await sameRegistrar.registerCommands(), true);
  assert.deepEqual(
    sameCalls.map((call) => call.method),
    ['GET'],
    'an unchanged command list is not sent again'
  );

  // An older list is replaced by one bulk overwrite PUT: /link is added and
  // the changed /battle options are edited in the same request.
  const oldBattle = {
    ...BATTLE_COMMAND,
    id: 'id-battle',
    options: BATTLE_COMMAND.options.map((option) => ({
      ...option,
      required: true,
      autocomplete: false,
    })),
  };
  const oldList = [
    oldBattle,
    ...DISCORD_COMMANDS.filter((command) => command.name !== 'battle' && command.name !== 'link').map(
      (command) => ({ ...command, id: `id-${command.name}` })
    ),
  ];
  const fixCalls = [];
  const fixRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    fetchImpl: async (url, options = {}) => {
      fixCalls.push({ url: String(url), method: options.method, body: options.body });
      if (options.method === 'GET') {
        return { ok: true, status: 200, json: async () => oldList, text: async () => '[]' };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
    },
    log: quietLog,
  });
  assert.equal(await fixRegistrar.registerCommands(), true);
  assert.deepEqual(fixCalls.map((call) => call.method), ['GET', 'PUT']);
  assert.equal(
    fixCalls[1].url,
    `https://discord.com/api/v10/applications/${TEST_DISCORD_APP_ID}/commands`,
    'a changed list is fixed in one bulk overwrite request'
  );
  const fixed = JSON.parse(fixCalls[1].body);
  assert.deepEqual(
    fixed.find((command) => command.name === 'battle').options.map((option) => option.required),
    [false, false],
    'the edited command gets the new optional options'
  );
  assert.ok(fixed.some((command) => command.name === 'link'), 'the missing /link command is added');

  // With DISCORD_GUILD_ID, the same single write goes to the guild route so
  // commands show at once in that server.
  const guildCalls = [];
  const guildRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '123456789012345678',
    fetchImpl: async (url, options = {}) => {
      guildCalls.push({ url: String(url), method: options.method });
      return { ok: true, status: 200, json: async () => [], text: async () => '[]' };
    },
    log: quietLog,
  });
  assert.equal(guildRegistrar.commandScope, 'guild');
  assert.equal(await guildRegistrar.registerCommands(), true);
  assert.deepEqual(guildCalls.map((call) => call.method), ['GET', 'PUT']);
  assert.equal(
    guildCalls[1].url,
    `https://discord.com/api/v10/applications/${TEST_DISCORD_APP_ID}/guilds/123456789012345678/commands`,
    'guild commands register on the guild route'
  );

  // A 429 saves the wait from retry_after in the ledger and retries after it.
  const rateCalls = [];
  const rateTimers = [];
  const rateLog = [];
  let rateNow = 1_000_000;
  let ratePosts = 0;
  const rateLedger = {
    state: { discord: {} },
    withLock: async (task) => task(),
    save: async () => {},
  };
  const rateRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: rateLedger,
    now: () => rateNow,
    setTimer: (fn, ms) => {
      rateTimers.push(ms);
      return { unref() {} };
    },
    log: {
      warn: (...args) => rateLog.push(args.join(' ')),
      log: (...args) => rateLog.push(args.join(' ')),
    },
    fetchImpl: async (url, options = {}) => {
      rateCalls.push(options.method);
      if (options.method === 'GET') {
        return { ok: true, status: 200, json: async () => oldList, text: async () => '[]' };
      }
      if (options.method === 'PUT') {
        ratePosts += 1;
        if (ratePosts === 1) {
          const limited = { message: 'You are being rate limited.', retry_after: 2 };
          return {
            ok: false,
            status: 429,
            headers: { get: () => null },
            json: async () => limited,
            text: async () => JSON.stringify(limited),
          };
        }
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
    },
  });
  process.env.SUPPRESS_ERROR_LOGS = '';
  assert.equal(await rateRegistrar.registerCommands(), false, 'a 429 stops the writes for now');
  process.env.SUPPRESS_ERROR_LOGS = '1';
  assert.deepEqual(rateCalls, ['GET', 'PUT']);
  assert.deepEqual(rateTimers, [2000], 'the retry waits for retry_after');
  assert.ok(
    rateLog.some(
      (line) => line.includes('rate limited on PUT commands') && line.includes('retry_after 2s')
    ),
    `the log names the call and the wait: ${JSON.stringify(rateLog)}`
  );
  assert.equal(
    rateLedger.state.discord.registerRetryAt,
    undefined,
    'the wait stays in this process, so no restart can inherit it'
  );
  // A wake during the wait sends nothing to Discord.
  assert.equal(await rateRegistrar.registerCommands(), false);
  assert.deepEqual(rateCalls, ['GET', 'PUT'], 'a wake during the wait sends no request');
  assert.deepEqual(rateTimers, [2000, 2000], 'the wait keeps its remaining time');
  // After the wait, the same command write is tried again.
  rateNow += 2001;
  assert.equal(await rateRegistrar.registerCommands(), true, 'the write succeeds after the wait');
  assert.deepEqual(rateCalls, ['GET', 'PUT', 'GET', 'PUT']);

  // Some Discord 429 replies give retry_after in milliseconds. 61461 means
  // about 61 seconds, not 17 hours.
  const msTimers = [];
  const msLog = [];
  let msNow = 5_000_000;
  const msLedger = {
    state: { discord: {} },
    withLock: async (task) => task(),
    save: async () => {},
  };
  const msRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: msLedger,
    now: () => msNow,
    setTimer: (fn, ms) => {
      msTimers.push(ms);
      return { unref() {} };
    },
    log: {
      warn: (...args) => msLog.push(args.join(' ')),
      log: (...args) => msLog.push(args.join(' ')),
    },
    fetchImpl: async (url, options = {}) => {
      if (options.method === 'GET') {
        return { ok: true, status: 200, json: async () => oldList, text: async () => '[]' };
      }
      const limited = {
        message: 'You are being rate limited.',
        retry_after: 61461,
        global: false,
      };
      return {
        ok: false,
        status: 429,
        headers: {
          get: (name) =>
            name === 'retry-after' ? '62' : name === 'x-ratelimit-reset-after' ? '61.461' : null,
        },
        json: async () => limited,
        text: async () => JSON.stringify(limited),
      };
    },
  });
  process.env.SUPPRESS_ERROR_LOGS = '';
  assert.equal(await msRegistrar.registerCommands(), false, 'the millisecond 429 stops the writes for now');
  process.env.SUPPRESS_ERROR_LOGS = '1';
  assert.deepEqual(msTimers, [61461], 'milliseconds are read as milliseconds');
  assert.equal(
    msLedger.state.discord.registerRetryAt,
    undefined,
    'a millisecond wait is not saved in the ledger'
  );
  assert.ok(
    msLog.some(
      (line) => line.includes('rate limited on PUT commands') && line.includes('retry_after 61461ms')
    ),
    `the log shows the millisecond wait: ${JSON.stringify(msLog)}`
  );

  // The same bug can hit a GET (for example 52973 for about 53 seconds), and
  // the headers can also carry milliseconds. The short wait is used.
  const getTimers = [];
  const getLog = [];
  let getNow = 6_000_000;
  const getLedger = {
    state: { discord: {} },
    withLock: async (task) => task(),
    save: async () => {},
  };
  const getRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: getLedger,
    now: () => getNow,
    setTimer: (fn, ms) => {
      getTimers.push(ms);
      return { unref() {} };
    },
    log: {
      warn: (...args) => getLog.push(args.join(' ')),
      log: (...args) => getLog.push(args.join(' ')),
    },
    fetchImpl: async (url, options = {}) => {
      const limited = {
        message: 'You are being rate limited.',
        retry_after: 52973,
        global: false,
      };
      return {
        ok: false,
        status: 429,
        headers: {
          get: (name) =>
            name === 'retry-after' || name === 'x-ratelimit-reset-after' ? '52973' : null,
        },
        json: async () => limited,
        text: async () => JSON.stringify(limited),
      };
    },
  });
  process.env.SUPPRESS_ERROR_LOGS = '';
  assert.equal(await getRegistrar.registerCommands(), false, 'the millisecond GET 429 stops the start for now');
  process.env.SUPPRESS_ERROR_LOGS = '1';
  assert.deepEqual(getTimers, [52973], 'a millisecond GET wait is read as milliseconds');
  assert.equal(
    getLedger.state.discord.registerRetryAt,
    undefined,
    'a GET wait is not saved in the ledger'
  );
  assert.ok(
    getLog.some(
      (line) =>
        line.includes('rate limited on GET commands') &&
        line.includes('retry_after 52973ms') &&
        line.includes('Trying again in 53 seconds')
    ),
    `the log shows the short GET wait: ${JSON.stringify(getLog)}`
  );

  // A saved wait from the old version (17 hours from the unit bug) is not
  // read at all, so a deploy is never stuck waiting.
  const staleTimers = [];
  let staleNow = 9_000_000;
  const staleLedger = {
    state: { discord: { registerRetryAt: staleNow + 17 * 60 * 60 * 1000 } },
    withLock: async (task) => task(),
    save: async () => {},
  };
  const staleCalls = [];
  const staleRegistrar = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: staleLedger,
    now: () => staleNow,
    setTimer: (fn, ms) => {
      staleTimers.push(ms);
      return { unref() {} };
    },
    log: quietLog,
    fetchImpl: async (url, options = {}) => {
      staleCalls.push(options.method);
      if (options.method === 'GET') {
        return { ok: true, status: 200, json: async () => oldList, text: async () => '[]' };
      }
      return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
    },
  });
  assert.equal(await staleRegistrar.registerCommands(), true, 'an old saved wait does not block registration');
  assert.deepEqual(staleCalls, ['GET', 'PUT']);
  assert.equal(staleLedger.state.discord.registerRetryAt, undefined, 'the unused wait is cleared');
  assert.ok(staleLedger.state.discord.commands?.signature, 'the confirmed command list is saved');
  assert.deepEqual(staleTimers, []);

  // Once the list is confirmed, a later start sends nothing to Discord. The
  // free host wakes many times, and every Discord call on wake burned the
  // command-route limit.
  const syncCalls = [];
  const syncLedger = {
    state: { discord: {} },
    withLock: async (task) => task(),
    save: async () => {},
  };
  const syncFetch = async (url, options = {}) => {
    syncCalls.push(options.method);
    if (options.method === 'GET') {
      return {
        ok: true,
        status: 200,
        json: async () => DISCORD_COMMANDS.map((command) => ({ id: '1', ...command })),
        text: async () => '[]',
      };
    }
    return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
  };
  const firstStart = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: syncLedger,
    fetchImpl: syncFetch,
    log: quietLog,
  });
  assert.equal(await firstStart.registerCommands(), true);
  assert.deepEqual(syncCalls, ['GET'], 'a matching list is confirmed with one read and no write');
  const nextStart = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '',
    store: syncLedger,
    fetchImpl: async (url, options = {}) => {
      syncCalls.push(options.method);
      return { ok: true, status: 200, json: async () => [], text: async () => '[]' };
    },
    log: quietLog,
  });
  assert.equal(await nextStart.registerCommands(), true);
  assert.deepEqual(syncCalls, ['GET'], 'a new start with the saved signature sends nothing to Discord');
  // A different scope still registers in that scope.
  const guildStart = createDiscordCommands({
    publicKey: TEST_DISCORD_PUBLIC_HEX,
    applicationId: TEST_DISCORD_APP_ID,
    botToken: 'test-bot-token',
    guildId: '123456789012345678',
    store: syncLedger,
    fetchImpl: async (url, options = {}) => {
      syncCalls.push(options.method);
      return { ok: true, status: 200, json: async () => ({}), text: async () => '[]' };
    },
    log: quietLog,
  });
  assert.equal(await guildStart.registerCommands(), true);
  assert.deepEqual(syncCalls, ['GET', 'GET', 'PUT'], 'guild scope is confirmed on its own route');

  // HTTP endpoint: PING passes Discord signature checks, bad signatures fail.
  const httpSigned = (payload, key = discordKeys.privateKey) => {
    const raw = JSON.stringify(payload);
    const timestamp = String(Math.floor(duelNow / 1000));
    const signature = crypto
      .sign(null, Buffer.concat([Buffer.from(timestamp), Buffer.from(raw)]), key)
      .toString('hex');
    return { raw, timestamp, signature };
  };
  const httpPing = httpSigned({ type: 1 });
  const httpPingRes = await fetch(`${base}/api/discord/interactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature-Ed25519': httpPing.signature,
      'X-Signature-Timestamp': httpPing.timestamp,
    },
    body: httpPing.raw,
  });
  assert.equal(httpPingRes.status, 200);
  assert.deepEqual(await httpPingRes.json(), { type: 1 }, 'the HTTP endpoint answers signed Discord PING');
  const wrongKeys = crypto.generateKeyPairSync('ed25519');
  const httpBad = httpSigned({ type: 1 }, wrongKeys.privateKey);
  const httpBadRes = await fetch(`${base}/api/discord/interactions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'X-Signature-Ed25519': httpBad.signature,
      'X-Signature-Timestamp': httpBad.timestamp,
    },
    body: httpBad.raw,
  });
  assert.equal(httpBadRes.status, 401, 'the HTTP endpoint rejects bad Discord signatures');
  pass('Discord /battle: signed slash command, Attack/Guard/Move buttons, private refusals, win shows on website leaderboard');

  // A quota-limited node is skipped, and later calls go straight to the backup.
  let quotaHits = 0;
  const quotaNode = http.createServer((req, res) => {
    quotaHits += 1;
    res.writeHead(403, { 'content-type': 'text/plain', 'retry-after': '60' });
    res.end('Daily free API quota exceeded.');
  });
  let backupHits = 0;
  const backupNode = http.createServer((req, res) => {
    backupHits += 1;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        'consensus-version': 'test',
        fee: 0,
        'genesis-hash': 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
        'genesis-id': 'testnet-v1.0',
        'last-round': 100,
        'min-fee': 1000,
      })
    );
  });
  await new Promise((resolve) => quotaNode.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => backupNode.listen(0, '127.0.0.1', resolve));
  try {
    const failoverAlgod = createAlgod({
      algodToken: '',
      algodPort: quotaNode.address().port,
      algodServer: `http://127.0.0.1:${quotaNode.address().port}`,
      algodFallbacks: [`http://127.0.0.1:${backupNode.address().port}`],
    });
    const paramsOne = await failoverAlgod.getTransactionParams().do();
    assert.equal(Number(paramsOne.firstValid), 100, 'backup node answers when the first is out of quota');
    const paramsTwo = await failoverAlgod.getTransactionParams().do();
    assert.equal(Number(paramsTwo.firstValid), 100);
    assert.equal(backupHits, 1, 'repeated transaction params reads use the short cache');
    assert.equal(quotaHits, 1, 'a quota-limited node is skipped during its cooldown');
    // dRPC rejects wait-for-block-after for the next round with "Unknown block".
    // Confirmation must not depend on that call.
    const confirmingAlgod = {
      sendRawTransaction: () => ({ do: async () => ({}) }),
      pendingTransactionInformation: () => ({ do: async () => ({ confirmedRound: 102n, poolError: '' }) }),
      statusAfterBlock: () => ({
        do: async () => {
          const err = new Error('Unknown block');
          err.status = 400;
          throw err;
        },
      }),
    };
    const confirmed = await submitGroupAndConfirm(confirmingAlgod, [new Uint8Array([1, 2, 3])], 'TESTTXID', 1);
    assert.equal(confirmed.confirmedRound, '102', 'confirmation polls the transaction and never calls statusAfterBlock');

    // Keyed providers such as Tatum take the key in x-api-key, not ALGOD_TOKEN.
    const seenKeys = [];
    const keyNode = http.createServer((req, res) => {
      seenKeys.push(req.headers['x-api-key']);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          'consensus-version': 'test',
          fee: 0,
          'genesis-hash': 'SGO1GKSzyE7IEPItTxCByw9x8FmnrCDexi9/cOUJOiI=',
          'genesis-id': 'testnet-v1.0',
          'last-round': 100,
          'min-fee': 1000,
        })
      );
    });
    await new Promise((resolve) => keyNode.listen(0, '127.0.0.1', resolve));
    try {
      const keyedAlgod = createAlgod({
        algodToken: '',
        algodPort: keyNode.address().port,
        algodServer: `http://127.0.0.1:${keyNode.address().port}`,
        algodFallbacks: [],
        algodApiKey: 'test-api-key',
        algodApiKeyHeader: 'x-api-key',
      });
      await keyedAlgod.getTransactionParams().do();
      assert.equal(seenKeys[0], 'test-api-key', 'node API key is sent in the configured header');
    } finally {
      await new Promise((resolve) => keyNode.close(resolve));
    }
  } finally {
    await new Promise((resolve) => quotaNode.close(resolve));
    await new Promise((resolve) => backupNode.close(resolve));
  }
  pass('algod failover: a quota-limited node is skipped and confirmation does not need statusAfterBlock');

  console.log(`\n${results.length} checks passed.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
