import crypto from 'node:crypto';
import algosdk from 'algosdk';
import { AppError } from './errors.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

function algodStatus(err) {
  return err?.status ?? err?.response?.status ?? err?.statusCode ?? null;
}

/** True when a node refused a request with quota or rate-limit text. */
function isQuotaMessage(err) {
  const message = `${err?.message || ''} ${err?.response?.text || ''}`;
  return /daily free api quota|quota exceeded|rate limit|too many requests|\bnwu\b/i.test(message);
}

/** True when a request did not reach the node, so another host may serve it. */
function shouldTryNextNode(err, write) {
  const status = algodStatus(err);
  if (status === 402 || status === 403 || status === 408 || status === 425 || status === 429) return true;
  if (isQuotaMessage(err)) return true;
  // A write may already be in a node's pool, so only retry it after a clear refusal.
  if (write) return false;
  if (status !== null && status >= 500 && status <= 599) return true;
  const code = String(err?.cause?.code || err?.code || '');
  const message = String(err?.message || '');
  return /fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket hang up|UND_ERR/i.test(
    `${code} ${message}`
  );
}

/** Read one response header. algosdk stores some headers reversed (value: name). */
function responseHeader(err, name) {
  const wanted = name.toLowerCase();
  const headers = err?.response?.headers || {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === wanted) return value;
    if (String(value).toLowerCase() === wanted) return key;
  }
  return undefined;
}

/** How long to skip a node after a failure. Nodely sends retry-after. */
function nodeCooldownMs(err) {
  const retryAfter = Number(responseHeader(err, 'retry-after'));
  if (Number.isFinite(retryAfter) && retryAfter > 0) {
    return Math.min(24 * 60 * 60 * 1000, Math.max(30 * 1000, retryAfter * 1000));
  }
  const status = algodStatus(err);
  if (status === 403) return 10 * 60 * 1000;
  if (status === 429) return 60 * 1000;
  return 15 * 1000;
}

function describeNodeFailure(err) {
  const status = algodStatus(err);
  if (status) return isQuotaMessage(err) ? `HTTP ${status} quota` : `HTTP ${status}`;
  return 'unreachable';
}

// Reads that every page load repeats. A short cache cuts free-node quota use
// and lets /api/account, /api/holdings and game ownership checks share one
// account lookup. Transaction params stay valid for many rounds, so a few
// seconds of cache is safe and helps when several cards update at once.
const READ_CACHE_MS = {
  accountInformation: 60_000,
  getAssetByID: 5 * 60_000,
  getTransactionParams: 5_000,
};

/**
 * Algod client with failover and a short read cache. Reads and transaction
 * submits try endpoints in configured order. Free public nodes come first,
 * then a keyed backup such as Tatum. A failed host is skipped until its
 * cooldown ends, so the free node takes over again automatically when it
 * recovers. Keys are sent only to the host that owns them.
 */
export function createAlgod(network) {
  const primaryHeaders = network.algodApiKey
    ? { [network.algodApiKeyHeader || 'x-api-key']: network.algodApiKey }
    : {};
  const candidates = [
    { server: network.algodServer, token: network.algodToken || '', headers: primaryHeaders },
    ...(Array.isArray(network.algodFallbacks)
      ? network.algodFallbacks.map((server) => ({ server, token: '', headers: {} }))
      : []),
    ...(Array.isArray(network.algodKeyedFallbacks)
      ? network.algodKeyedFallbacks
          .filter((item) => item && item.server && item.apiKey)
          .map((item) => ({
            server: item.server,
            token: '',
            headers: { [item.header || 'x-api-key']: item.apiKey },
          }))
      : []),
  ];
  const seen = new Map();
  const ordered = [];
  for (const candidate of candidates) {
    let parsed;
    try {
      parsed = new URL(candidate.server);
    } catch {
      continue;
    }
    const origin = parsed.origin;
    if (seen.has(origin)) {
      // Keep the first position, but use a duplicate's key if the first was
      // keyless (for example a public list entry plus a keyed entry).
      const existing = seen.get(origin);
      if (Object.keys(existing.headers).length === 0 && Object.keys(candidate.headers).length > 0) {
        existing.headers = candidate.headers;
        existing.token = candidate.token || existing.token;
      }
      continue;
    }
    seen.set(origin, candidate);
    ordered.push(candidate);
  }
  const clients = [];
  const hosts = [];
  for (const spec of ordered) {
    const parsed = new URL(spec.server);
    const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443;
    clients.push(new algosdk.Algodv2(spec.token, spec.server, port, spec.headers));
    hosts.push(parsed.host);
  }
  if (clients.length === 0) {
    return new algosdk.Algodv2(network.algodToken || '', network.algodServer, network.algodPort, primaryHeaders);
  }

  const downUntil = clients.map(() => 0);
  const lastFailure = clients.map(() => null);
  const cache = new Map();

  function clearCached(method, args = []) {
    cache.delete(`${method}:${JSON.stringify(args)}`);
  }

  function failureInfo() {
    return hosts
      .map((host, index) => `${host} ${lastFailure[index] || 'cooling down'}`)
      .join('; ');
  }

  function allNodesFailed() {
    const err = new Error(`All Algorand nodes failed: ${failureInfo()}`);
    err.code = 'NODE_UNAVAILABLE';
    err.status = 502;
    return err;
  }

  async function run(method, args, write) {
    const ttl = write ? 0 : READ_CACHE_MS[method] || 0;
    const key = ttl > 0 ? `${method}:${JSON.stringify(args)}` : null;
    if (key) {
      const hit = cache.get(key);
      if (hit && hit.expires > Date.now()) return hit.value;
    }

    const total = clients.length;
    const now = Date.now();
    let lastError = null;
    let attempted = 0;
    for (let index = 0; index < total; index++) {
      if (downUntil[index] > now) continue;
      attempted += 1;
      try {
        const result = await clients[index][method](...args).do();
        lastFailure[index] = null;
        if (key) {
          if (cache.size > 500) cache.clear();
          cache.set(key, { value: result, expires: Date.now() + ttl });
        }
        return result;
      } catch (err) {
        if (!shouldTryNextNode(err, write)) throw err;
        lastError = err;
        lastFailure[index] = describeNodeFailure(err);
        const wasUp = downUntil[index] <= now;
        downUntil[index] = Date.now() + nodeCooldownMs(err);
        if (wasUp && process.env.SUPPRESS_ERROR_LOGS !== '1') {
          console.warn(
            `[algod] ${hosts[index]} gave ${lastFailure[index]}; using the next node for a while.`
          );
        }
      }
    }
    if (attempted === 0) throw allNodesFailed();
    if (lastError && lastFailure.every((item) => item !== null)) throw allNodesFailed();
    if (lastError) throw lastError;
    throw allNodesFailed();
  }

  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string' || prop === 'then') return undefined;
        if (prop === '__clearCache') return clearCached;
        return (...args) => ({
          do: () => run(prop, args, prop === 'sendRawTransaction'),
        });
      },
    }
  );
}

export function isValidAddress(address) {
  try {
    return typeof address === 'string' && algosdk.isValidAddress(address.trim());
  } catch {
    return false;
  }
}

/** Decode a 25-word Algorand recovery phrase into the treasury account. */
export function accountFromMnemonic(mnemonic) {
  const phrase = String(mnemonic || '').trim().replace(/\s+/g, ' ');
  if (!phrase) return null;
  let account;
  try {
    account = algosdk.mnemonicToSecretKey(phrase);
  } catch {
    throw new Error('TREASURY_MNEMONIC is not a valid 25-word Algorand recovery phrase.');
  }
  return { address: account.addr.toString(), sk: account.sk };
}

/** Drop a cached account read after a transfer or opt-in changes holdings. */
export function clearAccountCache(algod, address) {
  if (algod && typeof algod.__clearCache === 'function') {
    algod.__clearCache('accountInformation', [address]);
  }
}

// Nodely free tier (from 15 Dec 2026): 256,000 work units or 2 GB per UTC day
// per IP/site group, and backend calls get 5 work units per second. An
// indexer asset lookup costs about 3 work units (10 at the historical rate).
// Keep holder lookups far below that shared allowance: cache for 5 minutes,
// start at most one request per second, and stop at 1,500 requests per UTC
// day (about 4,500-15,000 work units, under 6% of the daily allowance).
const HOLDER_TIMEOUT_MS = 6000;
export const INDEXER_HOLDER_CACHE_MS = 5 * 60_000;
export const INDEXER_DAILY_CAP = 1500;
export const INDEXER_REQUEST_GAP_MS = 1000;
export const INDEXER_LOOKUP_WAIT_MS = 1800;

/**
 * Read the current on-chain holder of an ASA from the indexer. Results are
 * cached and every request uses the daily budget. A lookup waits only a short
 * time; if no slot is free the fetch finishes in the background and the
 * caller can use the sale record until the cache is warm. A failed lookup
 * throws, so the caller can fall back to the sale record.
 */
export function createIndexer(network = {}, options = {}) {
  const cacheMs = Number.isFinite(options.cacheMs) ? options.cacheMs : INDEXER_HOLDER_CACHE_MS;
  const dailyCap = Number.isFinite(options.dailyCap) ? options.dailyCap : INDEXER_DAILY_CAP;
  const requestGapMs = Number.isFinite(options.requestGapMs) ? options.requestGapMs : INDEXER_REQUEST_GAP_MS;
  const lookupWaitMs = Number.isFinite(options.lookupWaitMs) ? options.lookupWaitMs : INDEXER_LOOKUP_WAIT_MS;
  const fetchImpl = options.fetchImpl || fetch;
  const now = options.now || (() => Date.now());

  const servers = [];
  for (const value of [network.indexerServer, ...(network.indexerFallbacks || [])]) {
    if (!value) continue;
    let origin;
    try {
      origin = new URL(value).origin;
    } catch {
      continue;
    }
    if (!servers.includes(origin)) servers.push(origin);
  }
  const cache = new Map();
  const inflight = new Map();
  let dayKey = '';
  let usedToday = 0;
  let nextRequestAt = 0;
  let tail = Promise.resolve();

  function stats() {
    return { day: dayKey, usedToday, dailyCap, cacheSize: cache.size };
  }

  /** Wait for a request slot and count one indexer call against the daily cap. */
  function waitForSlot() {
    const slot = tail.then(async () => {
      const today = new Date(now()).toISOString().slice(0, 10);
      if (today !== dayKey) {
        dayKey = today;
        usedToday = 0;
      }
      if (usedToday >= dailyCap) {
        const err = new Error('The indexer daily request cap is reached.');
        err.code = 'INDEXER_CAP';
        throw err;
      }
      const wait = nextRequestAt - now();
      if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
      nextRequestAt = now() + requestGapMs;
      usedToday += 1;
    });
    tail = slot.then(() => undefined, () => undefined);
    return slot;
  }

  async function fetchHolder(id) {
    try {
      let lastError = null;
      for (const server of servers) {
        await waitForSlot();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), HOLDER_TIMEOUT_MS);
        try {
          const response = await fetchImpl(
            `${server}/v2/assets/${id}/balances?currency-greater-than=0`,
            { signal: controller.signal, headers: { accept: 'application/json' } }
          );
          if (!response.ok) {
            const err = new Error(`Indexer request failed with HTTP ${response.status}.`);
            err.status = response.status;
            lastError = err;
            continue;
          }
          const data = await response.json();
          const balances = Array.isArray(data?.balances) ? data.balances : [];
          const best = balances
            .filter((item) => Number(item?.amount || 0) > 0 && isValidAddress(item?.address))
            .sort((a, b) => Number(b.amount) - Number(a.amount))[0];
          const holder = best ? String(best.address).trim() : null;
          if (cache.size > 500) cache.clear();
          cache.set(id, { value: holder, expires: now() + cacheMs });
          return holder;
        } catch (err) {
          lastError = err;
        } finally {
          clearTimeout(timer);
        }
      }
      throw lastError || new Error('No indexer is set.');
    } catch (err) {
      // When the cap is reached or the indexer is down, a stale cached holder
      // is still better than the old sale record.
      const stale = cache.get(id);
      if (stale) return stale.value;
      throw err;
    }
  }

  async function getAssetHolder(rawAssetId) {
    const id = String(rawAssetId ?? '').trim();
    if (!/^\d+$/.test(id) || servers.length === 0) return null;
    const hit = cache.get(id);
    if (hit && hit.expires > now()) return hit.value;
    let job = inflight.get(id);
    if (!job) {
      job = fetchHolder(id).finally(() => {
        inflight.delete(id);
      });
      inflight.set(id, job);
    }
    if (lookupWaitMs <= 0) return job;
    let timer;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), lookupWaitMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    try {
      return await Promise.race([job, timeout]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    getAssetHolder,
    stats,
    clearCache() {
      cache.clear();
    },
  };
}

/**
 * Build an unsigned ARC-69 ASA creation transaction for one 1-of-1 NFT.
 * total=1 and decimals=0 make it a non-divisible NFT. The asset URL points at
 * the image and the JSON metadata sits in the note. The treasury stays as
 * manager so game progress can update the metadata and so it can destroy an
 * ASA that was minted wrong. The treasury is also the reserve address. Freeze
 * and clawback remain unset.
 */
export async function buildAssetCreateTxn(algod, { address, token, arc69, suggestedParams }) {
  const params = suggestedParams || (await algod.getTransactionParams().do());
  const txn = algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: address,
    total: 1n,
    decimals: 0,
    defaultFrozen: false,
    assetName: token.name,
    unitName: 'TOKE',
    manager: address,
    reserve: address,
    assetURL: arc69.url,
    assetMetadataHash: new Uint8Array(arc69.imageHash),
    note: arc69.bytes,
    suggestedParams: params,
  });
  return {
    txn,
    txnId: txn.txID(),
    unsignedBase64: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
  };
}

/**
 * Build an unsigned asset config transaction that replaces an ARC-69 note.
 * The manager must sign it. Manager and reserve stay on the treasury; freeze
 * and clawback stay empty.
 */
export async function buildArc69UpdateTxn(algod, { address, assetId, note, suggestedParams }) {
  const params = suggestedParams || (await algod.getTransactionParams().do());
  const bytes = note instanceof Uint8Array ? note : new TextEncoder().encode(String(note ?? ''));
  if (bytes.length < 1 || bytes.length > 1024) {
    throw new Error('ARC-69 metadata must be 1 to 1,024 bytes.');
  }
  const txn = algosdk.makeAssetConfigTxnWithSuggestedParamsFromObject({
    sender: address,
    assetIndex: BigInt(assetId),
    manager: address,
    reserve: address,
    // Freeze and clawback stay empty on these NFTs.
    strictEmptyAddressChecking: false,
    note: bytes,
    suggestedParams: params,
  });
  return {
    txn,
    txnId: txn.txID(),
    unsignedBase64: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
  };
}

/**
 * Build an unsigned asset destroy transaction. The manager signs it, and the
 * asset's creator must hold every unit. The treasury is the creator, the
 * manager and the holder of every unsold pal, so it can destroy one that was
 * minted wrong before it is sold.
 */
export async function buildAssetDestroyTxn(algod, { address, assetId, suggestedParams }) {
  const params = suggestedParams || (await algod.getTransactionParams().do());
  const txn = algosdk.makeAssetDestroyTxnWithSuggestedParamsFromObject({
    sender: address,
    assetIndex: BigInt(assetId),
    suggestedParams: params,
  });
  return {
    txn,
    txnId: txn.txID(),
    unsignedBase64: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
  };
}

/**
 * Build the three transactions for one sale. The buyer signs the payment to
 * the treasury and the opt-in for the NFT; the server signs the treasury's
 * NFT transfer. All three share one group ID, so the chain runs them together
 * or not at all.
 */
export async function buildSaleGroup(algod, { buyer, treasuryAddress, assetId, priceMicroAlgos, tokenName }) {
  const suggestedParams = await algod.getTransactionParams().do();
  const payment = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: buyer,
    receiver: treasuryAddress,
    amount: BigInt(priceMicroAlgos),
    note: new TextEncoder().encode(tokenName),
    suggestedParams,
  });
  const optIn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: buyer,
    receiver: buyer,
    amount: 0n,
    assetIndex: BigInt(assetId),
    suggestedParams,
  });
  const transfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: treasuryAddress,
    receiver: buyer,
    amount: 1n,
    assetIndex: BigInt(assetId),
    suggestedParams,
  });
  algosdk.assignGroupID([payment, optIn, transfer]);
  return {
    payment,
    optIn,
    transfer,
    paymentBase64: Buffer.from(algosdk.encodeUnsignedTransaction(payment)).toString('base64'),
    optInBase64: Buffer.from(algosdk.encodeUnsignedTransaction(optIn)).toString('base64'),
    transferBase64: Buffer.from(algosdk.encodeUnsignedTransaction(transfer)).toString('base64'),
    groupId: Buffer.from(payment.group).toString('base64'),
  };
}

/**
 * Build the transactions for one seed token collection. The holder signs an
 * opt-in only when they do not hold the seed token yet; the treasury signs
 * the seed transfer. Both share one group ID when two transactions are needed.
 */
export async function buildSeedClaimGroup(algod, { holder, treasuryAddress, assetId, amountBase, needsOptIn }) {
  const suggestedParams = await algod.getTransactionParams().do();
  const txns = [];
  let optIn = null;
  if (needsOptIn) {
    optIn = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
      sender: holder,
      receiver: holder,
      amount: 0n,
      assetIndex: BigInt(assetId),
      suggestedParams,
    });
    txns.push(optIn);
  }
  const transfer = algosdk.makeAssetTransferTxnWithSuggestedParamsFromObject({
    sender: treasuryAddress,
    receiver: holder,
    amount: BigInt(amountBase),
    assetIndex: BigInt(assetId),
    suggestedParams,
  });
  txns.push(transfer);
  if (txns.length > 1) algosdk.assignGroupID(txns);
  return {
    optIn,
    transfer,
    optInBase64: optIn ? Buffer.from(algosdk.encodeUnsignedTransaction(optIn)).toString('base64') : null,
    transferBase64: Buffer.from(algosdk.encodeUnsignedTransaction(transfer)).toString('base64'),
    groupId: transfer.group && transfer.group.length ? Buffer.from(transfer.group).toString('base64') : null,
  };
}

/**
 * Check that a wallet-signed blob is exactly the transaction the server built.
 * The transaction ID is a hash of the canonical transaction bytes, so matching
 * it (plus the sender) guarantees every field is unchanged.
 */
export function verifySignedTxn(signedBase64, { txnId, address }) {
  if (typeof signedBase64 !== 'string' || signedBase64.length === 0) {
    throw new AppError(400, 'The signed transaction is missing.', 'MISSING_SIGNED_TXN');
  }
  if (signedBase64.length > 200_000) {
    throw new AppError(400, 'The signed transaction is too large.', 'BAD_SIGNED_TXN');
  }

  let decoded;
  try {
    const bytes = new Uint8Array(Buffer.from(signedBase64, 'base64'));
    decoded = algosdk.decodeSignedTransaction(bytes);
  } catch {
    throw new AppError(400, 'The wallet returned an unreadable transaction.', 'BAD_SIGNED_TXN');
  }

  const txn = decoded.txn;
  if (!txn || txn.txID() !== txnId) {
    throw new AppError(
      400,
      'The signed transaction does not match the purchase this server prepared. Please try again.',
      'TXN_MISMATCH'
    );
  }
  if (txn.sender.toString() !== address) {
    throw new AppError(400, 'The transaction was signed by a different account.', 'SENDER_MISMATCH');
  }
  if (!decoded.sig) {
    throw new AppError(400, 'The transaction is not signed by the connected wallet.', 'UNSIGNED_TXN');
  }

  // Verify the Ed25519 signature over the canonical transaction bytes against
  // the wallet address that will pay for the purchase.
  let signatureOk = false;
  try {
    const publicKey = algosdk.decodeAddress(address).publicKey;
    const keyObject = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(publicKey)]),
      format: 'der',
      type: 'spki',
    });
    signatureOk = crypto.verify(
      null,
      Buffer.from(txn.bytesToSign()),
      keyObject,
      Buffer.from(decoded.sig)
    );
  } catch {
    signatureOk = false;
  }
  if (!signatureOk) {
    throw new AppError(
      400,
      'The transaction signature does not match the connected wallet. Sign it with the same account and try again.',
      'BAD_SIGNATURE'
    );
  }
  if (decoded.sgnr && decoded.sgnr.toString() !== address) {
    throw new AppError(
      400,
      'This wallet is rekeyed, which this shop does not support. Use a standard account.',
      'REKEYED_ACCOUNT'
    );
  }
  return Buffer.from(algosdk.encodeMsgpack(decoded));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wait for a sent transaction to confirm by polling its status. Unlike
 * algosdk.waitForConfirmation, this never calls statusAfterBlock: some public
 * nodes (for example dRPC) reject the next round with "Unknown block" before
 * that round exists, which made a sent purchase look unconfirmed.
 */
export async function waitForTxConfirmation(algod, txId, waitRounds = 8, { intervalMs = 1000, polls: maxPolls } = {}) {
  const polls = Number.isFinite(Number(maxPolls)) && Number(maxPolls) > 0
    ? Math.floor(Number(maxPolls))
    : Math.max(1, Number(waitRounds) || 8) * 4;
  for (let i = 0; i < polls; i += 1) {
    try {
      const pending = await algod.pendingTransactionInformation(txId).do();
      if (pending && pending.confirmedRound) return pending;
      if (pending && pending.poolError) {
        throw new AppError(
          502,
          `Algorand rejected the transaction: ${String(pending.poolError).slice(0, 200)}`,
          'TXN_REJECTED',
          { release: true }
        );
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      // The node may not know the transaction yet, or the lookup failed. Keep waiting.
    }
    if (i < polls - 1) await sleep(intervalMs);
  }
  throw new Error(`Transaction not confirmed after ${waitRounds} rounds`);
}

/**
 * Submit a signed transaction group and wait for it to confirm. An atomic
 * group confirms as a whole or not at all.
 */
export async function submitGroupAndConfirm(algod, blobs, waitTxId, waitRounds = 8, options = {}) {
  let sendError = null;
  try {
    await algod.sendRawTransaction(blobs).do();
  } catch (err) {
    sendError = err;
  }
  if (sendError) throw sendError;

  let pending;
  try {
    pending = await waitForTxConfirmation(algod, waitTxId, waitRounds, options);
  } catch (err) {
    if (err instanceof AppError && err.code === 'TXN_REJECTED') throw err;
    throw new AppError(
      504,
      `Transaction ${waitTxId} was sent, but it is not confirmed yet. Check the explorer before you try again.`,
      'CONFIRMATION_TIMEOUT',
      { txId: waitTxId }
    );
  }

  return {
    confirmedRound: pending.confirmedRound === undefined ? null : pending.confirmedRound.toString(),
  };
}

function statusOf(err) {
  return err?.status ?? err?.response?.status ?? err?.statusCode ?? null;
}

/** Balance in microAlgos, used to warn about ALGO needed for the next purchase. */
export async function getAccountSummary(algod, address) {
  try {
    const info = await algod.accountInformation(address).do();
    const amount = BigInt(info.amount ?? 0);
    const minBalance = BigInt(info.minBalance ?? 0);
    const spendable = amount > minBalance ? amount - minBalance : 0n;
    return {
      address,
      funded: true,
      balanceMicroAlgos: amount.toString(),
      minBalanceMicroAlgos: minBalance.toString(),
      spendableMicroAlgos: spendable.toString(),
    };
  } catch (err) {
    const status = statusOf(err);
    const message = String(err?.message || '');
    if (status === 404 || /account not found/i.test(message)) {
      return {
        address,
        funded: false,
        balanceMicroAlgos: '0',
        minBalanceMicroAlgos: '0',
        spendableMicroAlgos: '0',
      };
    }
    throw err;
  }
}

/** Account ALGO balance and every asset with a nonzero balance, for the admin overview. */
export async function getAccountHoldings(algod, address) {
  try {
    const info = await algod.accountInformation(address).do();
    const amount = BigInt(info.amount ?? 0);
    const minBalance = BigInt(info.minBalance ?? 0);
    const spendable = amount > minBalance ? amount - minBalance : 0n;
    const assets = (info.assets || [])
      .filter((asset) => BigInt(asset.amount ?? 0) > 0n)
      .map((asset) => ({
        assetId: String(asset.assetId ?? asset['asset-id']),
        amount: String(asset.amount),
      }));
    return {
      address,
      funded: true,
      balanceMicroAlgos: amount.toString(),
      minBalanceMicroAlgos: minBalance.toString(),
      spendableMicroAlgos: spendable.toString(),
      assets,
    };
  } catch (err) {
    const status = statusOf(err);
    const message = String(err?.message || '');
    if (status === 404 || /account not found/i.test(message)) {
      return {
        address,
        funded: false,
        balanceMicroAlgos: '0',
        minBalanceMicroAlgos: '0',
        spendableMicroAlgos: '0',
        assets: [],
      };
    }
    throw err;
  }
}

/** Asset IDs with a balance above zero that one account holds. Missing account = none. */
export async function getAccountAssets(algod, address) {
  try {
    const info = await algod.accountInformation(address).do();
    return (info.assets || [])
      .filter((asset) => BigInt(asset.amount ?? 0) > 0n)
      .map((asset) => String(asset.assetId ?? asset['asset-id']));
  } catch (err) {
    const status = statusOf(err);
    const message = String(err?.message || '');
    if (status === 404 || /account not found/i.test(message)) return [];
    throw err;
  }
}

/** Parameters of one ASA on the node's network, or exists:false when missing. */
export async function getAssetInfo(algod, assetId) {
  try {
    const info = await algod.getAssetByID(Number(assetId)).do();
    const params = info?.params || {};
    return {
      exists: true,
      decimals: Number(params.decimals ?? 0),
      name: String(params.name || ''),
      unitName: String(params.unitName || params['unit-name'] || ''),
      url: String(params.url || ''),
      creator: params.creator ? String(params.creator) : null,
      manager: params.manager ? String(params.manager) : null,
      reserve: params.reserve ? String(params.reserve) : null,
      total: String(params.total ?? 0),
    };
  } catch (err) {
    const status = statusOf(err);
    const message = String(err?.message || '');
    if (status === 404 || /asset does not exist/i.test(message)) {
      return { exists: false, decimals: 0, name: '', unitName: '', url: '', creator: null, manager: null, reserve: null, total: '0' };
    }
    throw err;
  }
}

/** Opt-in status and base-unit balance for one ASA in one wallet. */
export async function getAccountAssetBalance(algod, address, assetId) {
  try {
    const info = await algod.accountInformation(address).do();
    const hit = (info.assets || []).find(
      (asset) => String(asset.assetId ?? asset['asset-id']) === String(assetId)
    );
    if (!hit) return { optedIn: false, amount: 0n };
    return { optedIn: true, amount: BigInt(hit.amount ?? 0) };
  } catch (err) {
    const status = statusOf(err);
    const message = String(err?.message || '');
    if (status === 404 || /account not found/i.test(message)) return { optedIn: false, amount: 0n };
    throw err;
  }
}

export function friendlyNodeError(err) {
  const raw =
    err?.response?.body?.message ||
    err?.response?.text ||
    err?.message ||
    'Unknown node error';
  let text = (typeof raw === 'string' ? raw : JSON.stringify(raw))
    .replace(/^AlgodHTTPError[^:]*:\s*/i, '')
    .replace(/^TransactionPool\.Remember:\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (/overspend/i.test(text)) {
    return 'a wallet does not have enough spendable ALGO for this purchase (the buyer needs the price + 0.1 ALGO locked for the NFT + fees; the treasury needs a small fee).';
  }
  if (/underflow/i.test(text)) {
    return 'a wallet does not have enough ALGO. The buyer needs the price + 0.1 ALGO locked for the NFT + fees.';
  }
  if (/txn dead|lastvalid/i.test(text)) {
    return 'the transaction expired before it was sent. Please try again.';
  }
  if (/below min|minimum balance/i.test(text)) {
    return 'a wallet would drop below its minimum ALGO balance. Add ALGO and try again.';
  }
  if (
    /all algorand nodes failed|https?:\/\//i.test(text) ||
    /\bhttp \d{3}\b/i.test(text) ||
    /quota|rate limit|too many requests/i.test(text)
  ) {
    return 'the Algorand network is busy right now. Please try again in a moment.';
  }
  return text.length > 300 ? `${text.slice(0, 297).trimEnd()}…` : text;
}
