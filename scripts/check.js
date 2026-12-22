#!/usr/bin/env node
/**
 * End-to-end checks that do not need a funded wallet:
 *  - 420 unique 1024x1024 pal portrait art files and traits
 *  - ARC-3 metadata + image integrity hash + 32-byte metadata hash
 *  - real asset-create transaction built from live TestNet params
 *  - one-at-a-time lock, cancel, submit validation, random draw without repeats, 420 cap (demo ledger)
 *  - wallet-signed transaction verified and rejected as expected by TestNet
 */
process.env.SUPPRESS_ERROR_LOGS = '1';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import algosdk from 'algosdk';
import { buildRuntime, createApp } from '../server/index.js';
import { verifySignedTxn } from '../server/algorand.js';
import { createMinter, tokensFromAssetHoldings } from '../server/mint.js';
import { createStore, createUpstashRemote } from '../server/store.js';
import { PAL_SLUGS, SIGNATURE_MOVES, signatureMoveFor, stepPal } from '../src/flickPhysics.js';

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nugz-check-'));
const stateFile = path.join(tempDir, 'mints.json');
const PUBLIC = 'https://nugz.test';
const runtime = await buildRuntime({
  env: {
    ...process.env,
    PUBLIC_BASE_URL: PUBLIC,
    DEMO_ENABLED: 'true',
    UPSTASH_REDIS_REST_URL: '',
    UPSTASH_REDIS_REST_TOKEN: '',
  },
  stateFile,
});
const { app, collection, minter, algod, config } = runtime;

const server = await new Promise((resolve) => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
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

  // 2. API config / collection / art / metadata
  const configRes = await call('GET', '/api/config');
  assert.equal(configRes.status, 200);
  assert.equal(configRes.json.total, 420);
  assert.equal(configRes.json.network.key, 'testnet');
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
  assert.match(meta.background_color, /^[0-9A-F]{6}$/);
  assert.equal(meta.external_url, `${PUBLIC}/?nug=1#nug-1`);
  const artBytes = fs.readFileSync(path.join(collection.artDir, '001.png'));
  assert.equal(meta.image_integrity, 'sha256-' + crypto.createHash('sha256').update(artBytes).digest('base64'));
  assert.equal((await call('GET', '/m/421.json')).status, 404);
  assert.equal((await call('GET', '/a/0.png')).status, 404);
  pass('config, collection, art and ARC-3 metadata endpoints');

  // 3. real transaction shape from live TestNet suggested params
  const account = algosdk.generateAccount();
  const address = account.addr.toString();
  const prepared = await minter.prepare({ mode: 'real', address, baseUrl: PUBLIC });
  assert.ok(
    Number.isInteger(prepared.token) && prepared.token >= 1 && prepared.token <= 420,
    'drawn token id is in range'
  );
  const drawn = collection.getToken(prepared.token);
  assert.equal(prepared.mode, 'real');
  assert.ok(prepared.txn, 'unsigned txn returned');
  const txn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(prepared.txn, 'base64')));
  assert.equal(txn.txID(), prepared.txnId);
  assert.equal(txn.type, 'acfg');
  assert.equal(txn.sender.toString(), address);
  assert.equal(txn.assetConfig.total, 1n);
  assert.equal(txn.assetConfig.decimals, 0);
  assert.equal(txn.assetConfig.defaultFrozen, false);
  assert.equal(txn.assetConfig.assetName, drawn.name);
  assert.equal(txn.assetConfig.unitName, 'TOKE');
  assert.equal(txn.assetConfig.assetURL, `${PUBLIC}/m/${prepared.token}.json#arc3`);
  assert.ok(Buffer.byteLength(txn.assetConfig.assetURL) <= 96);
  assert.equal(txn.assetConfig.manager, undefined);
  assert.equal(txn.assetConfig.reserve, undefined);
  assert.equal(txn.assetConfig.freeze, undefined);
  assert.equal(txn.assetConfig.clawback, undefined);
  const drawnMetaBytes = Buffer.from(await (await fetch(`${base}/m/${prepared.token}.json`)).arrayBuffer());
  assert.equal(JSON.parse(drawnMetaBytes.toString('utf8')).image, `${PUBLIC}/a/${prepared.token}.png`);
  const expectedHash = crypto.createHash('sha256').update(drawnMetaBytes).digest('hex');
  assert.equal(Buffer.from(txn.assetConfig.assetMetadataHash).toString('hex'), expectedHash);
  const sigFromAlgod = await algod.getTransactionParams().do();
  assert.ok(txn.firstValid <= sigFromAlgod.lastValid, 'validity window sane');
  pass('real mint: unsigned ASA-create txn matches metadata (testnet params)');

  // 4. one at a time: second prepare is blocked
  const blocked = await call('POST', '/api/mint/prepare', { mode: 'real', address });
  assert.equal(blocked.status, 409);
  assert.equal(blocked.json.error.code, 'MINT_IN_PROGRESS');
  const stateDuring = await call('GET', '/api/state?mode=real');
  assert.equal(stateDuring.json.inProgress, true);
  assert.equal(stateDuring.json.minted, 0);
  pass('one at a time: second prepare is blocked while one is pending');

  // 5. wrong signature data is rejected and attempt returns to pending
  const bad = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: prepared.attemptId,
    signedTxn: Buffer.from('not-a-transaction').toString('base64'),
  });
  assert.equal(bad.status, 400);
  assert.equal(bad.json.error.code, 'BAD_SIGNED_TXN');
  assert.throws(() => verifySignedTxn('', { txnId: prepared.txnId, address }));

  const other = algosdk.generateAccount();
  const signedByOther = algosdk.signTransaction(txn, other.sk).blob;
  const mismatch = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: prepared.attemptId,
    signedTxn: Buffer.from(signedByOther).toString('base64'),
  });
  assert.equal(mismatch.status, 400);
  assert.equal(mismatch.json.error.code, 'BAD_SIGNATURE');
  assert.equal((await call('GET', '/api/state?mode=real')).json.inProgress, true, 'bad signature leaves attempt pending');

  // 6. legitimately signed by the (unfunded) sender: TestNet must reject, attempt is released
  const signed = algosdk.signTransaction(txn, account.sk).blob;
  const rejected = await call('POST', '/api/mint/submit', {
    mode: 'real',
    attemptId: prepared.attemptId,
    signedTxn: Buffer.from(signed).toString('base64'),
  });
  assert.equal(rejected.status, 502, JSON.stringify(rejected.json));
  assert.equal(rejected.json.error.code, 'SUBMIT_FAILED');
  const stateAfterReject = await call('GET', '/api/state?mode=real');
  assert.equal(stateAfterReject.json.inProgress, false, 'attempt released after node rejection');
  assert.equal(stateAfterReject.json.minted, 0);
  pass('signed txn validation + live TestNet rejection releases the slot');

  // 7. cancel releases a pending mint
  const pending2 = await call('POST', '/api/mint/prepare', { mode: 'real', address });
  assert.equal(pending2.status, 200);
  assert.ok(pending2.json.token >= 1 && pending2.json.token <= 420, 'cancelled draw released its token');
  const cancel = await call('POST', '/api/mint/cancel', { mode: 'real', attemptId: pending2.json.attemptId });
  assert.equal(cancel.status, 200);
  assert.equal(cancel.json.cancelled, true);
  const stateAfterCancel = await call('GET', '/api/state?mode=real');
  assert.equal(stateAfterCancel.json.inProgress, false);
  pass('cancel releases the pending attempt');

  // 8. address validation + account endpoint
  assert.equal((await call('POST', '/api/mint/prepare', { mode: 'real', address: 'nope' })).status, 400);
  const accountRes = await call('GET', `/api/account/${address}`);
  assert.equal(accountRes.status, 200);
  assert.equal(accountRes.json.address, address);
  assert.ok(BigInt(accountRes.json.spendableMicroAlgos) >= 0n);
  pass('wallet address validation and balance endpoint');

  // 9. demo ledger: single lock, random draw, full 420 cap, reset
  const demoPrep = await call('POST', '/api/mint/prepare', { mode: 'demo' });
  assert.equal(demoPrep.status, 200);
  const firstDrawn = demoPrep.json.token;
  assert.ok(Number.isInteger(firstDrawn) && firstDrawn >= 1 && firstDrawn <= 420, 'random token id in range');
  assert.equal(demoPrep.json.txn, null);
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
  assert.equal(afterDemo.json.minted, 0, 'demo mint does not change the real ledger');
  pass('demo mint flow: prepare, lock, submit, separate real ledger');

  // Fill the demo ledger quickly through the minter (in-process), then check cap.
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
  pass('420 cap enforced (421st mint is SOLD_OUT), draws are random without repeats, demo resets');

  // 10. real success path against a stub algod: confirm, record asset ID, draw from the rest
  const successStore = await createStore(path.join(tempDir, 'success.json'));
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
  const stubAlgod = {
    getTransactionParams: () => ({ do: async () => suggested }),
    sendRawTransaction: (blob) => ({ do: async () => { sent.push(blob); return { txId: 'stub' }; } }),
    status: () => ({ do: async () => ({ lastRound: 5000n }) }),
    pendingTransactionInformation: () => ({ do: async () => ({ confirmedRound: 5002n, assetIndex: 987654321n }) }),
    statusAfterBlock: () => ({ do: async () => ({ lastRound: 5001n }) }),
  };
  const successMinter = createMinter({
    store: successStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    demoEnabled: false,
  });
  const minterAccount = algosdk.generateAccount();
  const minterAddress = minterAccount.addr.toString();
  const realPrep = await successMinter.prepare({ mode: 'real', address: minterAddress, baseUrl: PUBLIC });
  const unsigned = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(realPrep.txn, 'base64')));
  const signedReal = algosdk.signTransaction(unsigned, minterAccount.sk).blob;
  const realDone = await successMinter.submit({
    mode: 'real',
    attemptId: realPrep.attemptId,
    signedTxn: Buffer.from(signedReal).toString('base64'),
  });
  assert.equal(sent.length, 1, 'signed blob sent once');
  const realToken = realPrep.token;
  assert.equal(realDone.minted.token, realToken);
  assert.equal(realDone.minted.assetId, '987654321');
  assert.equal(realDone.minted.txId, realPrep.txnId);
  assert.equal(realDone.minted.owner, minterAddress);
  assert.equal(realDone.minted.network, 'testnet');
  assert.equal(realDone.minted.mode, 'real');
  assert.equal(realDone.state.minted, 1);
  assert.equal(realDone.state.remaining, 419);
  assert.equal(realDone.state.inProgress, false);
  assert.equal(successStore.state.attempts[realPrep.attemptId], undefined);
  assert.equal(successMinter.metadataBaseForToken(realToken), PUBLIC);
  const secondPrep = await successMinter.prepare({ mode: 'real', address: minterAddress, baseUrl: PUBLIC });
  assert.ok(secondPrep.token >= 1 && secondPrep.token <= 420, 'second draw is in range');
  assert.notEqual(secondPrep.token, realToken, 'a minted token is never drawn again');
  assert.equal((await successMinter.cancel({ mode: 'real', attemptId: secondPrep.attemptId })).cancelled, true);
  pass('real success path: verify signature, confirm, save ASA ID, draw only from remaining tokens');

  // 11. client-supplied public origin when PUBLIC_BASE_URL is not set (reverse proxy case)
  const proxyRuntime = await buildRuntime({
    env: {
      ...process.env,
      PUBLIC_BASE_URL: '',
      DEMO_ENABLED: 'true',
      UPSTASH_REDIS_REST_URL: '',
      UPSTASH_REDIS_REST_TOKEN: '',
    },
    stateFile: path.join(tempDir, 'proxy.json'),
  });
  const proxyServer = await new Promise((resolve) => {
    const s = proxyRuntime.app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const proxyBase = `http://127.0.0.1:${proxyServer.address().port}`;
  try {
    const publicOrigin = 'https://nugz.example';
    await fetch(`${proxyBase}/api/config?base=${encodeURIComponent(publicOrigin)}`);
    const proxiedMeta = await (await fetch(`${proxyBase}/m/7.json`)).json();
    assert.equal(proxiedMeta.image, `${publicOrigin}/a/7.png`);
    assert.equal(proxiedMeta.external_url, `${publicOrigin}/?nug=7#nug-7`);
    const proxyAccount = algosdk.generateAccount();
    const preparedRes = await fetch(`${proxyBase}/api/mint/prepare`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'real', address: proxyAccount.addr.toString(), baseUrl: publicOrigin }),
    });
    const preparedJson = await preparedRes.json();
    assert.equal(preparedRes.status, 200, JSON.stringify(preparedJson));
    const proxyToken = preparedJson.token;
    assert.equal(preparedJson.metadataUrl, `${publicOrigin}/m/${proxyToken}.json#arc3`);
    const preparedMetaBytes = Buffer.from(await (await fetch(`${proxyBase}/m/${proxyToken}.json`)).arrayBuffer());
    const preparedMeta = JSON.parse(preparedMetaBytes.toString('utf8'));
    assert.equal(preparedMeta.image, `${publicOrigin}/a/${proxyToken}.png`);
    const proxiedTxn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(preparedJson.txn, 'base64')));
    assert.equal(
      Buffer.from(proxiedTxn.assetConfig.assetMetadataHash).toString('hex'),
      crypto.createHash('sha256').update(preparedMetaBytes).digest('hex'),
      'metadata hash matches the JSON served for the committed origin'
    );
    await fetch(`${proxyBase}/api/mint/cancel`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'real', attemptId: preparedJson.attemptId }),
    });
  } finally {
    await new Promise((resolve) => proxyServer.close(resolve));
  }
  pass('client public origin is used through a reverse proxy and matches the on-chain hash');

  // 11b. online ledger: Upstash REST storage keeps real mints across restarts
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
  assert.ok(fakeRedis.has('toke-pals:ledger'), 'empty ledger is created in the online store');
  const onlineMinter = createMinter({
    store: onlineStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    demoEnabled: true,
  });
  const onlineDraw = await onlineMinter.prepare({ mode: 'real', address: minterAddress, baseUrl: PUBLIC });
  const onlineTxn = algosdk.decodeUnsignedTransaction(new Uint8Array(Buffer.from(onlineDraw.txn, 'base64')));
  const onlineSigned = algosdk.signTransaction(onlineTxn, minterAccount.sk).blob;
  const onlineDone = await onlineMinter.submit({
    mode: 'real',
    attemptId: onlineDraw.attemptId,
    signedTxn: Buffer.from(onlineSigned).toString('base64'),
  });
  assert.equal(onlineDone.state.minted, 1);
  assert.equal(onlineDone.minted.token, onlineDraw.token);
  // A restart opens a fresh store from the same online data.
  const restartedStore = await createStore(null, { remote: upstashRemote });
  assert.equal(restartedStore.state.mints.real.length, 1);
  assert.equal(restartedStore.state.mints.real[0].token, onlineDraw.token);
  assert.equal(restartedStore.state.mints.real[0].assetId, '987654321');
  assert.equal(Object.keys(restartedStore.state.attempts).length, 0, 'no stale attempts after restart');
  const restartedMinter = createMinter({
    store: restartedStore,
    collection,
    network: config.network,
    algod: stubAlgod,
    demoEnabled: true,
  });
  const afterRestart = await restartedMinter.getState('real');
  assert.equal(afterRestart.minted, 1);
  assert.equal(afterRestart.remaining, 419);
  const retryDraw = await restartedMinter.prepare({ mode: 'real', address: minterAddress, baseUrl: PUBLIC });
  assert.notEqual(retryDraw.token, onlineDraw.token, 'restart keeps the minted token out of the draw');
  assert.equal((await restartedMinter.cancel({ mode: 'real', attemptId: retryDraw.attemptId })).cancelled, true);
  // One failed online write is retried and the mint still completes.
  failNextSet = true;
  const callsBefore = redisCalls;
  const retryDemo = await restartedMinter.prepare({ mode: 'demo', baseUrl: PUBLIC });
  const retryDone = await restartedMinter.submit({ mode: 'demo', attemptId: retryDemo.attemptId });
  assert.equal(retryDone.state.minted, 1);
  assert.ok(redisCalls >= callsBefore + 3, 'a failed online save is retried');
  const lastSaved = JSON.parse(fakeRedis.get('toke-pals:ledger'));
  assert.equal(lastSaved.mints.demo.length, 1, 'final state reached the online store');
  pass('online ledger (Upstash REST) saves each mint, retries failed saves, and survives a restart');

  // 12. metadata URL length guard
  let threw = false;
  try {
    collection.metadataForMint(1, 'https://' + 'a'.repeat(90) + '.example.com');
  } catch (err) {
    threw = /at most 96/.test(err.message);
  }
  assert.ok(threw, 'long metadata URL rejected');
  pass('metadata URL over 96 bytes is rejected with a clear error');

  // 13. NFT holdings: on-chain asset ids map to Toke Pal token ids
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
  const emptyHoldings = await call('GET', `/api/holdings/${address}`);
  assert.equal(emptyHoldings.status, 200, JSON.stringify(emptyHoldings.json));
  assert.deepEqual(emptyHoldings.json.tokenIds, []);
  assert.equal((await call('GET', '/api/holdings/not-an-address')).status, 400);
  pass('holdings endpoint maps wallet assets to owned cards and rejects bad addresses');

  // 14. every pal has a unique Signature Move, and move mods change physics
  const moveNames = PAL_SLUGS.map((slug) => signatureMoveFor(slug)?.name);
  assert.equal(Object.keys(SIGNATURE_MOVES).length, PAL_SLUGS.length, 'all ten pals have a move');
  assert.equal(new Set(moveNames).size, PAL_SLUGS.length, 'move names are unique');
  assert.ok(moveNames.every((name) => typeof name === 'string' && name.length > 0));
  const testArena = { x: 0, y: 0, w: 960, h: 540 };
  const makeLayout = (syrup) => ({
    bowl: { x: 900, y: 500 },
    bumpers: [],
    cookies: [{ x: 190, y: 100, taken: false }],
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
  const magnetEvents = stepPal(magnet, makeLayout(false), testArena, 1 / 60, null, { cookieGrab: 56 });
  assert.equal(plainEvents.cookies.length, 0, 'normal grab misses a cookie 80 px away');
  assert.equal(magnetEvents.cookies.length, 1, 'Tail Chase grabs the cookie from farther away');
  pass('ten unique Signature Moves and working move physics mods');

  console.log(`\n${results.length} checks passed.`);
} finally {
  await new Promise((resolve) => server.close(resolve));
  fs.rmSync(tempDir, { recursive: true, force: true });
}
