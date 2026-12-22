import crypto from 'node:crypto';
import { AppError } from './errors.js';
import {
  buildAssetCreateTxn,
  friendlyNodeError,
  isValidAddress,
  submitAndConfirm,
  verifySignedTxn,
} from './algorand.js';

const PENDING_TTL_MS = 5 * 60 * 1000;
const SUBMITTED_TTL_MS = 60 * 60 * 1000;
const MODES = new Set(['real', 'demo']);

/** Token ids whose minted ASA is held by the wallet (from on-chain asset ids). */
export function tokensFromAssetHoldings(realMints, assetIds) {
  const held = new Set((assetIds || []).map(String));
  return (realMints || [])
    .filter((record) => record.assetId !== null && record.assetId !== undefined && held.has(String(record.assetId)))
    .map((record) => record.token)
    .sort((a, b) => a - b);
}

function normalizeMode(mode) {
  const value = mode || 'real';
  if (!MODES.has(value)) throw new AppError(400, 'mode must be "real" or "demo".', 'BAD_MODE');
  return value;
}

/**
 * Mint coordinator. All state changes run through the store lock, and only one
 * live attempt can exist per mode, so a new piece can only be minted after the
 * previous mint is confirmed, cancelled or expired. Each attempt draws one
 * uniformly random token from the pieces still in the box, so tokens leave in
 * random order and no token can ever be minted twice in the same ledger.
 */
export function createMinter({ store, collection, network, algod, demoEnabled, now = () => Date.now() }) {
  function cleanup() {
    const t = now();
    let changed = false;
    for (const [id, attempt] of Object.entries(store.state.attempts)) {
      const expiresAt =
        attempt.status === 'pending'
          ? attempt.createdAt + PENDING_TTL_MS
          : (attempt.startedAt || attempt.createdAt) + SUBMITTED_TTL_MS;
      if (t > expiresAt) {
        delete store.state.attempts[id];
        changed = true;
      }
    }
    return changed;
  }

  function activeAttempt(mode) {
    return Object.values(store.state.attempts).find((attempt) => attempt.mode === mode) || null;
  }

  function publicAttempt(attempt) {
    if (!attempt) return null;
    return {
      token: attempt.token,
      mode: attempt.mode,
      status: attempt.status,
      createdAt: attempt.createdAt,
      expiresAt:
        attempt.status === 'pending'
          ? attempt.createdAt + PENDING_TTL_MS
          : (attempt.startedAt || attempt.createdAt) + SUBMITTED_TTL_MS,
    };
  }

  function baseFromMetadataUrl(url) {
    const match = /^(.*)\/m\/\d+\.json#arc3$/.exec(String(url || ''));
    return match ? match[1] : null;
  }

  /**
   * The origin committed in the on-chain metadata hash for this token. Only
   * real mints pin an origin; demo records never go on chain, so they must
   * not shadow the public origin that real metadata is built from.
   */
  function metadataBaseForToken(rawId) {
    const id = Number(rawId);
    const record = store.state.mints.real.find((item) => item.token === id);
    if (record) {
      const base = baseFromMetadataUrl(record.metadataUrl);
      if (base) return base;
    }
    for (const attempt of Object.values(store.state.attempts)) {
      if (attempt.token === id && attempt.mode === 'real') {
        const base = baseFromMetadataUrl(attempt.metadataUrl);
        if (base) return base;
      }
    }
    return null;
  }

  function snapshot(mode) {
    const mints = [...store.state.mints[mode]].sort((a, b) => a.token - b.token);
    const minted = mints.length;
    const soldOut = minted >= collection.total;
    return {
      mode,
      total: collection.total,
      minted,
      remaining: Math.max(0, collection.total - minted),
      soldOut,
      inProgress: Boolean(activeAttempt(mode)),
      activeAttempt: publicAttempt(activeAttempt(mode)),
      mints,
      updatedAt: new Date(now()).toISOString(),
    };
  }

  /** Draw one random token id that is still unminted in this ledger. */
  function drawUnmintedToken(mints) {
    const taken = new Set(mints.map((item) => item.token));
    const pool = [];
    for (let id = 1; id <= collection.total; id += 1) {
      if (!taken.has(id)) pool.push(id);
    }
    if (pool.length === 0) return null;
    return pool[crypto.randomInt(pool.length)];
  }

  async function getState(rawMode) {
    const mode = normalizeMode(rawMode);
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      return snapshot(mode);
    });
  }

  /** Map the asset ids held by an address to Toke Pal token ids. */
  async function holdingsFor(address, assetIds) {
    return store.withLock(() => ({
      address,
      tokenIds: tokensFromAssetHoldings(store.state.mints.real, assetIds),
    }));
  }

  async function prepare({ mode: rawMode, address: rawAddress, baseUrl }) {
    const mode = normalizeMode(rawMode);
    if (mode === 'demo' && !demoEnabled) {
      throw new AppError(403, 'Demo mode is turned off on this server.', 'DEMO_DISABLED');
    }

    const address = mode === 'real' ? String(rawAddress || '').trim() : null;
    if (mode === 'real' && !isValidAddress(address)) {
      throw new AppError(400, 'Connect a valid Algorand wallet before minting.', 'BAD_ADDRESS');
    }

    return store.withLock(async () => {
      if (cleanup()) await store.save();

      const active = activeAttempt(mode);
      if (active) {
        throw new AppError(
          409,
          `A mint for Toke Pal #${String(active.token).padStart(3, '0')} is already in progress. ` +
            'Finish or cancel it before starting another one.',
          'MINT_IN_PROGRESS',
          { activeToken: active.token, activeUntil: publicAttempt(active).expiresAt }
        );
      }

      const mintedCount = store.state.mints[mode].length;
      if (mintedCount >= collection.total) {
        throw new AppError(409, 'All 420 pieces have been minted. The collection is sold out.', 'SOLD_OUT');
      }

      const tokenId = drawUnmintedToken(store.state.mints[mode]);
      if (!tokenId) {
        throw new AppError(409, 'All 420 pieces have been minted. The collection is sold out.', 'SOLD_OUT');
      }
      const token = collection.getToken(tokenId);
      let metadata;
      let metadataUrl;
      let imageUrl;
      try {
        metadata = collection.metadataForMint(tokenId, baseUrl);
        metadataUrl = metadata.url;
        imageUrl = collection.imageUrl(tokenId, baseUrl);
      } catch (err) {
        throw new AppError(500, err.message, 'BAD_PUBLIC_URL');
      }

      const attemptId = crypto.randomUUID();
      const createdAt = now();
      let txn = null;
      let txnId = null;

      if (mode === 'real') {
        try {
          txn = await buildAssetCreateTxn(algod, { address, token, metadata });
          txnId = txn.txnId;
        } catch (err) {
          throw new AppError(
            502,
            `Could not reach the Algorand node: ${friendlyNodeError(err)}`,
            'NODE_UNAVAILABLE'
          );
        }
      }

      const attempt = {
        id: attemptId,
        token: tokenId,
        mode,
        address: mode === 'real' ? address : null,
        network: mode === 'real' ? network.key : 'demo',
        txnId,
        metadataUrl,
        imageUrl,
        createdAt,
        status: 'pending',
      };
      store.state.attempts[attemptId] = attempt;
      await store.save();

      return {
        attemptId,
        mode,
        token: tokenId,
        name: token.name,
        txnId,
        txn: txn ? txn.unsignedBase64 : null,
        metadataUrl,
        imageUrl,
        network: network.key,
        // 0.1 ALGO is locked as min balance and 0.001 ALGO is the fee.
        requiredMicroAlgos: mode === 'real' ? '101000' : '0',
        expiresAt: createdAt + PENDING_TTL_MS,
      };
    });
  }

  async function submit({ mode: rawMode, attemptId, signedTxn }) {
    const mode = normalizeMode(rawMode);
    const id = String(attemptId || '');
    let attempt;

    await store.withLock(async () => {
      if (cleanup()) await store.save();
      attempt = store.state.attempts[id];
      if (!attempt || attempt.mode !== mode) {
        throw new AppError(404, 'This mint attempt was not found or has expired. Start again.', 'ATTEMPT_NOT_FOUND');
      }
      if (attempt.status !== 'pending') {
        throw new AppError(409, 'This mint is already being processed.', 'ATTEMPT_BUSY');
      }
      attempt.status = 'submitting';
      attempt.startedAt = now();
      await store.save();
    });

    if (mode === 'demo') {
      return store.withLock(async () => {
        const current = store.state.attempts[id];
        if (!current) {
          throw new AppError(404, 'This mint attempt was not found or has expired.', 'ATTEMPT_NOT_FOUND');
        }
        const record = {
          token: current.token,
          assetId: null,
          txId: null,
          owner: current.address || null,
          network: 'demo',
          mode: 'demo',
          metadataUrl: current.metadataUrl,
          imageUrl: current.imageUrl,
          mintedAt: new Date(now()).toISOString(),
        };
        delete store.state.attempts[id];
        store.state.mints.demo.push(record);
        await store.save();
        return { minted: record, state: snapshot('demo') };
      });
    }

    // Real path: verify the wallet signed exactly the transaction we prepared.
    let blob;
    try {
      blob = verifySignedTxn(signedTxn, { txnId: attempt.txnId, address: attempt.address });
    } catch (err) {
      // Nothing was sent. Put the attempt back so the user can retry.
      await store.withLock(async () => {
        const current = store.state.attempts[id];
        if (current && current.status === 'submitting') {
          current.status = 'pending';
          delete current.startedAt;
          await store.save();
        }
      });
      throw err;
    }

    let result;
    try {
      result = await submitAndConfirm(algod, blob, attempt.txnId);
    } catch (err) {
      if (err instanceof AppError && !err.extra?.release) {
        // The transaction may have been broadcast. Keep the attempt locked
        // until it expires so the next token cannot be minted twice.
        throw err;
      }
      // The node rejected the transaction before it confirmed (for example:
      // insufficient balance, or a pool error). Release the token for a retry.
      await store.withLock(async () => {
        const current = store.state.attempts[id];
        if (current && current.status === 'submitting') {
          delete store.state.attempts[id];
          await store.save();
        }
      });
      if (err instanceof AppError) {
        delete err.extra.release;
        throw err;
      }
      throw new AppError(
        502,
        `Algorand rejected the transaction: ${friendlyNodeError(err)}`,
        'SUBMIT_FAILED'
      );
    }

    return store.withLock(async () => {
      const current = store.state.attempts[id];
      if (!current) {
        throw new AppError(404, 'This mint attempt was not found or has expired.', 'ATTEMPT_NOT_FOUND');
      }
      const record = {
        token: current.token,
        assetId: result.assetId,
        txId: current.txnId,
        owner: current.address,
        network: network.key,
        mode: 'real',
        metadataUrl: current.metadataUrl,
        imageUrl: current.imageUrl,
        confirmedRound: result.confirmedRound,
        mintedAt: new Date(now()).toISOString(),
      };
      delete store.state.attempts[id];
      store.state.mints.real.push(record);
      await store.save();
      return { minted: record, state: snapshot('real') };
    });
  }

  async function cancel({ mode: rawMode, attemptId }) {
    const mode = normalizeMode(rawMode);
    const id = String(attemptId || '');
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      const attempt = store.state.attempts[id];
      if (!attempt || attempt.mode !== mode) return { cancelled: false };
      if (attempt.status !== 'pending') {
        throw new AppError(409, 'This mint is already being submitted and can no longer be cancelled.', 'CANNOT_CANCEL');
      }
      delete store.state.attempts[id];
      await store.save();
      return { cancelled: true };
    });
  }

  async function resetDemo() {
    if (!demoEnabled) {
      throw new AppError(403, 'Demo mode is turned off on this server.', 'DEMO_DISABLED');
    }
    return store.withLock(async () => {
      store.state.mints.demo = [];
      for (const [id, attempt] of Object.entries(store.state.attempts)) {
        if (attempt.mode === 'demo') delete store.state.attempts[id];
      }
      await store.save();
      return snapshot('demo');
    });
  }

  return { getState, prepare, submit, cancel, resetDemo, metadataBaseForToken, holdingsFor };
}
