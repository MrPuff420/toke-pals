#!/usr/bin/env node
/**
 * End-to-end checks that do not need a funded wallet:
 *  - 420 unique 1024x1024 pal portrait art files and traits
 *  - ARC-3 metadata + image integrity hash + 32-byte metadata hash
 *  - mint-all: every token minted to the treasury in groups of 16 or fewer, resumable
 *  - sale flow: atomic 3-txn group (pay, opt-in, transfer), signatures, random draw, 420 cap
 *  - one-at-a-time lock, cancel, wrong signer, tampered payment, missing treasury
 *  - live TestNet rejection releases the slot
 *  - online ledger (Upstash REST), holdings, metadata URL guard, Signature Moves
 */
process.env.SUPPRESS_ERROR_LOGS = '1';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import algosdk from 'algosdk';
import { buildRuntime } from '../server/index.js';
import { verifySignedTxn } from '../server/algorand.js';
import { createMinter, tokensFromAssetHoldings } from '../server/mint.js';
import { createSeedKeeper } from '../server/seeds.js';
import { mintCollection, missingTokens } from '../server/mint_all.js';
import { createStore, createUpstashRemote } from '../server/store.js';
import { PAL_SLUGS, SIGNATURE_MOVES, signatureMoveFor, stepPal } from '../src/flickPhysics.js';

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

const cleanEnv = {
  ALGORAND_NETWORK: 'testnet',
  PUBLIC_BASE_URL: PUBLIC,
  DEMO_ENABLED: 'true',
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
    const file = path.join(collection.artDir, `${String(token.id).padStart(3, '0')}.png`);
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
  pass('420 unique 1024x1024 pal portraits with 420 pal/strain/hangout combinations');

  // 2. API config / collection / art / metadata, plus closed sales before minting
  const configRes = await call('GET', '/api/config');
  assert.equal(configRes.status, 200);
  assert.equal(configRes.json.total, 420);
  assert.equal(configRes.json.network.key, 'testnet');
  assert.equal(configRes.json.mintCostMicroAlgos, String(PRICE));
  assert.equal(configRes.json.requiredSpendableMicroAlgos, String(PRICE + 100000 + 2000));
  assert.deepEqual(configRes.json.seeds, { assetId: '781825618', threshold: 100 });
  assert.deepEqual(configRes.json.sale, {
    priceMicroAlgos: PRICE,
    treasuryAddress: treasury.address,
    mintedCount: 0,
    ready: false,
  });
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
  const artBytes = fs.readFileSync(path.join(collection.artDir, '001.png'));
  assert.equal(meta.image_integrity, 'sha256-' + crypto.createHash('sha256').update(artBytes).digest('base64'));
  assert.equal((await call('GET', '/m/421.json')).status, 404);
  assert.equal((await call('GET', '/a/0.png')).status, 404);
  const closedPrep = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(closedPrep.status, 503);
  assert.equal(closedPrep.json.error.code, 'NOT_MINTED');
  pass('config, sale status (closed until minted), collection, art and ARC-3 metadata endpoints');

  // 2b. wallet seed profile over HTTP: address check, lifetime count, limits
  assert.equal((await call('GET', '/api/profile/not-an-address')).status, 400);
  const emptyProfile = await call('GET', `/api/profile/${buyer}`);
  assert.equal(emptyProfile.status, 200, JSON.stringify(emptyProfile.json));
  assert.equal(emptyProfile.json.address, buyer);
  assert.equal(emptyProfile.json.seeds, 0);
  assert.equal(emptyProfile.json.threshold, 100);
  assert.equal(emptyProfile.json.assetId, '781825618');
  assert.equal(emptyProfile.json.claimable, 0);
  assert.equal(emptyProfile.json.canClaim, false);
  assert.equal(emptyProfile.json.nextThreshold, 100);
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
  let nextAsset = 800000n;
  let stubAsset = { exists: true, decimals: 2, name: 'Harvest Seeds testnet', unitName: 'HSed' };
  const stubHoldings = new Map();
  const stubAlgod = {
    getAssetByID: (assetId) => ({
      do: async () => {
        if (!stubAsset.exists || String(assetId) !== '781825618') {
          const err = new Error('asset does not exist');
          err.status = 404;
          throw err;
        }
        return {
          index: 781825618,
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

  // 3. mint all 420 pals to the treasury (stub node): groups, fields, resume, registry
  const mintStore = await createStore(path.join(tempDir, 'mintall.json'));
  assert.equal(missingTokens(mintStore, 420).length, 420);
  const meta1Hash = crypto.createHash('sha256').update(metaBytes).digest('hex');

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
  assert.equal(firstTxn.assetConfig.assetURL, `${PUBLIC}/m/1.json#arc3`);
  assert.ok(Buffer.byteLength(firstTxn.assetConfig.assetURL) <= 96);
  assert.equal(firstTxn.assetConfig.manager, undefined);
  assert.equal(firstTxn.assetConfig.reserve, undefined);
  assert.equal(firstTxn.assetConfig.freeze, undefined);
  assert.equal(firstTxn.assetConfig.clawback, undefined);
  assert.equal(Buffer.from(firstTxn.assetConfig.assetMetadataHash).toString('hex'), meta1Hash);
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
  pass('mint-all: 420 ASAs to the treasury in groups of 16 or fewer, registry saved, resume is a no-op');

  // 3b. seed profile and seed token collection (stub node)
  const sentBeforeSeedTests = sent.length;
  const seedStore = await createStore(path.join(tempDir, 'seeds.json'));
  const seedOpts = {
    store: seedStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781825618,
    threshold: 10,
    rateBurst: 1000,
    ratePerMinute: 1000,
  };
  const seeds = createSeedKeeper(seedOpts);
  const holder = buyer;
  const claimOther = algosdk.generateAccount();
  stubHoldings.clear();
  stubAsset = { exists: true, decimals: 2, name: 'Harvest Seeds testnet', unitName: 'HSed' };
  const seedProfile0 = await seeds.profileFor(holder);
  assert.equal(seedProfile0.seeds, 0);
  assert.equal(seedProfile0.threshold, 10);
  assert.equal(seedProfile0.claimable, 0);
  assert.equal(seedProfile0.canClaim, false);
  assert.equal(seedProfile0.nextThreshold, 10);
  assert.equal(seedProfile0.seed.assetId, '781825618');
  assert.equal(seedProfile0.seed.exists, true);
  assert.equal(seedProfile0.seed.decimals, 2);
  assert.equal(seedProfile0.seed.unitName, 'HSed');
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
  stubHoldings.set(treasury.address, [{ assetId: 781825618n, amount: 5000n }]);
  const claimPrep = await seeds.prepareClaim({ address: holder });
  assert.equal(claimPrep.amount, 12, 'withdraws every unclaimed seed, 1 for 1');
  assert.equal(claimPrep.amountBase, '1200', '12 tokens with 2 decimals is 1200 base units');
  assert.equal(claimPrep.txns.length, 1, 'holder signs the opt-in only');
  const claimOptIn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(claimPrep.txns[0], 'base64')));
  assert.equal(claimOptIn.type, 'axfer');
  assert.equal(claimOptIn.sender.toString(), holder);
  assert.equal(claimOptIn.assetTransfer.receiver.toString(), holder);
  assert.equal(claimOptIn.assetTransfer.amount, 0n);
  assert.equal(claimOptIn.assetTransfer.assetIndex, 781825618n);
  const claimAttempt = seedStore.state.seedAttempts[claimPrep.claimId];
  const claimTransfer = algosdk.decodeUnsignedTransaction(
    new Uint8Array(Buffer.from(claimAttempt.transferTxn, 'base64'))
  );
  assert.equal(claimTransfer.type, 'axfer');
  assert.equal(claimTransfer.sender.toString(), treasury.address);
  assert.equal(claimTransfer.assetTransfer.receiver.toString(), holder);
  assert.equal(claimTransfer.assetTransfer.amount, 1200n);
  assert.equal(claimTransfer.assetTransfer.assetIndex, 781825618n);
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
  assert.equal(claimResult.claim.assetId, '781825618');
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
  stubHoldings.set(holder, [{ assetId: 781825618, amount: 10000 }]);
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
  stubAsset = { exists: true, decimals: 2, name: 'Harvest Seeds testnet', unitName: 'HSed' };

  // Rate limit: a wallet gets a burst, then a slow refill. Reaching 100 seeds
  // for a withdrawal takes minutes even for a script.
  let fakeNow = 1_000_000;
  const rateStore = await createStore(path.join(tempDir, 'seedrate.json'));
  const rateKeeper = createSeedKeeper({
    store: rateStore,
    algod: stubAlgod,
    network: config.network,
    treasury,
    assetId: 781825618,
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
    assetId: 781825618,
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
    demoEnabled: true,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  assert.deepEqual(saleMinter.saleInfo(), {
    priceMicroAlgos: PRICE,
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
  assert.equal(salePrep.metadataUrl, `${PUBLIC}/m/${salePrep.token}.json#arc3`);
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

  const cancelPrep = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.notEqual(cancelPrep.token, goodPrep.token, 'sold pal is never drawn again');
  assert.equal((await saleMinter.cancel({ mode: 'real', attemptId: cancelPrep.attemptId })).cancelled, true);
  assert.equal((await saleMinter.getState('real')).inProgress, false);

  // Sell the rest: every pal leaves exactly once, then the box is sold out.
  const soldTokens = new Set([goodPrep.token]);
  let guard = 0;
  while ((await saleMinter.getState('real')).minted < 420) {
    guard += 1;
    assert.ok(guard <= 420, 'no extra draws after all tokens are sold');
    const p = await saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
    assert.ok(!soldTokens.has(p.token), `token ${p.token} is drawn only once`);
    const s = await saleMinter.submit({
      mode: 'real',
      attemptId: p.attemptId,
      signedTxns: signFor(buyerAccount, p.txns),
    });
    assert.equal(s.minted.token, p.token);
    assert.equal(s.minted.assetId, mintStore.state.assets[String(p.token)].assetId);
    soldTokens.add(p.token);
  }
  assert.equal(soldTokens.size, 420, 'all 420 tokens sold exactly once');
  const finalState = await saleMinter.getState('real');
  assert.equal(finalState.soldOut, true);
  assert.equal(finalState.remaining, 0);
  await assert.rejects(
    () => saleMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC }),
    (err) => err.code === 'SOLD_OUT'
  );
  pass('sale group: pay + opt-in + treasury transfer in one atomic group; sold pals never return; 420 cap holds');

  // 5. sales stay closed without a treasury wallet or without minted pals
  const emptyStore = await createStore(path.join(tempDir, 'empty.json'));
  const noTreasuryMinter = createMinter({
    store: emptyStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    demoEnabled: false,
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
    demoEnabled: false,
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

  const httpPrep = await call('POST', '/api/mint/prepare', { mode: 'real', address: buyer });
  assert.equal(httpPrep.status, 200, JSON.stringify(httpPrep.json));
  assert.equal(httpPrep.json.txns.length, 2);
  assert.equal(httpPrep.json.metadataUrl, `${PUBLIC}/m/${httpPrep.json.token}.json#arc3`);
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
  pass('wallet address validation and balance endpoint');

  // 8. demo ledger: single lock, random draw, full 420 cap, reset
  const demoPrep = await call('POST', '/api/mint/prepare', { mode: 'demo' });
  assert.equal(demoPrep.status, 200);
  const firstDrawn = demoPrep.json.token;
  assert.ok(Number.isInteger(firstDrawn) && firstDrawn >= 1 && firstDrawn <= 420, 'random token id in range');
  assert.equal(demoPrep.json.txn, null);
  assert.equal(demoPrep.json.txns, null);
  assert.equal(demoPrep.json.metadataUrl, `${PUBLIC}/m/${firstDrawn}.json#arc3`);
  const demoBlocked = await call('POST', '/api/mint/prepare', { mode: 'demo' });
  assert.equal(demoBlocked.status, 409);
  assert.equal(demoBlocked.json.error.code, 'MINT_IN_PROGRESS');
  const demoFirst = await call('POST', '/api/mint/submit', { mode: 'demo', attemptId: demoPrep.json.attemptId });
  assert.equal(demoFirst.status, 200);
  assert.equal(demoFirst.json.minted.token, firstDrawn);
  assert.equal(demoFirst.json.minted.mode, 'demo');
  assert.equal(demoFirst.json.state.minted, 1);
  assert.equal(demoFirst.json.state.remaining, 419);
  const afterDemo = await call('GET', '/api/state?mode=real');
  assert.equal(afterDemo.json.minted, 0, 'demo adoption does not change the real ledger');
  pass('demo flow: prepare, lock, submit, separate real ledger');

  const drawOrder = [firstDrawn];
  const seen = new Set(drawOrder);
  for (let i = 2; i <= 420; i += 1) {
    const p = await minter.prepare({ mode: 'demo', baseUrl: PUBLIC });
    assert.ok(!seen.has(p.token), `draw ${i} is a token that is still in the box`);
    seen.add(p.token);
    drawOrder.push(p.token);
    const s = await minter.submit({ mode: 'demo', attemptId: p.attemptId });
    assert.equal(s.minted.token, p.token);
  }
  assert.equal(seen.size, 420, 'every token id 1..420 drawn exactly once');
  for (let id = 1; id <= 420; id += 1) assert.ok(seen.has(id));
  const inOrder = drawOrder.filter((id, index) => id === index + 1).length;
  assert.ok(inOrder < 60, `draws are not in order (${inOrder}/420 landed in their sequential spot)`);
  const full = await call('GET', '/api/state?mode=demo');
  assert.equal(full.json.minted, 420);
  assert.equal(full.json.remaining, 0);
  assert.equal(full.json.soldOut, true);
  const over = await call('POST', '/api/mint/prepare', { mode: 'demo' });
  assert.equal(over.status, 409);
  assert.equal(over.json.error.code, 'SOLD_OUT');
  const reset = await call('POST', '/api/demo/reset');
  assert.equal(reset.status, 200);
  assert.equal(reset.json.state.minted, 0);
  assert.equal(reset.json.state.remaining, 420);
  pass('420 cap enforced (421st draw is SOLD_OUT), draws are random without repeats, demo resets');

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
    assert.equal(proxyCreate.assetConfig.assetURL, `${publicOrigin}/m/1.json#arc3`);
    assert.equal(proxyRuntime.store.state.assets['1'].metadataBase, publicOrigin);
    const proxiedMetaBytes = Buffer.from(await (await fetch(`${proxyBase}/m/1.json`)).arrayBuffer());
    const proxiedMeta = JSON.parse(proxiedMetaBytes.toString('utf8'));
    assert.equal(proxiedMeta.image, `${publicOrigin}/a/1.png`);
    assert.equal(proxiedMeta.external_url, `${publicOrigin}/?nug=1#nug-1`);
    assert.equal(
      Buffer.from(proxyCreate.assetConfig.assetMetadataHash).toString('hex'),
      crypto.createHash('sha256').update(proxiedMetaBytes).digest('hex'),
      'metadata hash matches the JSON served for the minted origin'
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
    assert.equal(preparedJson.metadataUrl, `${publicOrigin}/m/${proxyToken}.json#arc3`);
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
  pass('client public origin is used through a reverse proxy and matches the on-chain metadata hash');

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
    demoEnabled: true,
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
    demoEnabled: true,
    treasury,
    salePriceMicroAlgos: PRICE,
  });
  const afterRestart = await restartedMinter.getState('real');
  assert.equal(afterRestart.minted, 1);
  assert.equal(afterRestart.remaining, 419);
  const retryDraw = await restartedMinter.prepare({ mode: 'real', address: buyer, baseUrl: PUBLIC });
  assert.equal(retryDraw.token, 43, 'restart keeps the sold pal out of the draw');
  assert.equal((await restartedMinter.cancel({ mode: 'real', attemptId: retryDraw.attemptId })).cancelled, true);
  // One failed online write is retried and the demo adoption still completes.
  failNextSet = true;
  const callsBefore = redisCalls;
  const retryDemo = await restartedMinter.prepare({ mode: 'demo', baseUrl: PUBLIC });
  const retryDone = await restartedMinter.submit({ mode: 'demo', attemptId: retryDemo.attemptId });
  assert.equal(retryDone.state.minted, 1);
  assert.ok(redisCalls >= callsBefore + 3, 'a failed online save is retried');
  const lastSaved = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  assert.equal(lastSaved.mints.demo.length, 1, 'final state reached the online store');
  pass('online ledger (Upstash REST) stores the mint registry and sales, retries failed saves, survives a restart');

  // 11. metadata URL length guard
  let threw = false;
  try {
    collection.metadataForMint(1, 'https://' + 'a'.repeat(90) + '.example.com');
  } catch (err) {
    threw = /at most 96/.test(err.message);
  }
  assert.ok(threw, 'long metadata URL rejected');
  pass('metadata URL over 96 bytes is rejected with a clear error');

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

  console.log(`\n${results.length} checks passed.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
