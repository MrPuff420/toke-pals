import crypto from 'node:crypto';
import algosdk from 'algosdk';
import { AppError } from './errors.js';
import { ROYAL_MAX_PRIZE } from '../shared/royal.js';
import {
  buildSeedClaimGroup,
  clearAccountCache,
  friendlyNodeError,
  getAccountAssetBalance,
  getAssetInfo,
  isValidAddress,
  submitGroupAndConfirm,
  verifySignedTxn,
} from './algorand.js';

const PENDING_TTL_MS = 5 * 60 * 1000;
const SUBMITTED_TTL_MS = 60 * 60 * 1000;
const MAX_SEEDS_PER_REPORT = 500;
const ASSET_CACHE_MS = 30 * 1000;

/**
 * Seed profile and seed-token collection coordinator.
 *
 * Players earn seeds in Sticker Flick. The page reports each cleared stage's
 * seeds for a wallet address, and the ledger keeps the lifetime total. Seeds
 * turn into seed tokens 1 for 1. A withdrawal sends every unclaimed token and
 * needs at least `threshold` unclaimed seeds. The holder signs an opt-in only
 * when their wallet does not hold the token yet, and the treasury signs the
 * transfer in the same atomic group.
 *
 * Seed reports are rate limited per wallet with a token bucket: a short burst,
 * then a steady refill of `ratePerMinute` seeds per minute. Extra seeds stay
 * unaccepted, so a script cannot reach a withdrawal in seconds.
 */
export function createSeedKeeper({
  store,
  algod,
  network,
  treasury = null,
  assetId = 781825618,
  threshold = 1000,
  rateBurst = 10,
  ratePerMinute = 15,
  now = () => Date.now(),
}) {
  const seedAssetId = String(assetId);
  const burstSize = Math.max(1, Number(rateBurst) || 10);
  const seedsPerMinute = Math.max(1, Number(ratePerMinute) || 15);

  function ensureMaps() {
    store.state.profiles ||= {};
    store.state.seedAttempts ||= {};
    store.state.seedAwards ||= {};
  }

  function profileEntry(address) {
    ensureMaps();
    let entry = store.state.profiles[address];
    if (!entry || typeof entry !== 'object') {
      entry = { seeds: 0, claims: [] };
      store.state.profiles[address] = entry;
    }
    entry.seeds = Math.max(0, Math.floor(Number(entry.seeds) || 0));
    if (!Array.isArray(entry.claims)) entry.claims = [];
    return entry;
  }

  function cleanup() {
    ensureMaps();
    const t = now();
    let changed = false;
    for (const [id, attempt] of Object.entries(store.state.seedAttempts)) {
      const expiresAt =
        attempt.status === 'pending'
          ? attempt.createdAt + PENDING_TTL_MS
          : (attempt.startedAt || attempt.createdAt) + SUBMITTED_TTL_MS;
      if (t > expiresAt) {
        delete store.state.seedAttempts[id];
        changed = true;
      }
    }
    return changed;
  }

  function activeAttempt(address) {
    ensureMaps();
    return Object.values(store.state.seedAttempts).find((attempt) => attempt.address === address) || null;
  }

  function summary(entry) {
    const seeds = entry.seeds;
    const claimed = entry.claims.reduce((sum, item) => sum + (Number(item.amount) || 0), 0);
    // 1 seed = 1 seed token. Claimed tokens count against the seed total.
    const claimable = Math.max(0, seeds - claimed);
    return {
      seeds,
      threshold,
      earned: seeds,
      claimed,
      claimable,
      canClaim: claimable >= threshold,
      nextThreshold: claimed + threshold,
      progress: Math.min(claimable, threshold),
      claims: entry.claims.map((item) => ({
        txId: item.txId,
        assetId: item.assetId,
        amount: item.amount,
        claimNumber: item.claimNumber,
        seedsAtClaim: item.seedsAtClaim,
        confirmedRound: item.confirmedRound ?? null,
        at: item.at,
      })),
    };
  }

  let assetCache = null;

  /** Seed token info on this network. Node problems never block the seed profile. */
  async function seedTokenStatus() {
    const t = now();
    if (assetCache && t - assetCache.at < ASSET_CACHE_MS) return assetCache.value;
    let value;
    try {
      const info = await getAssetInfo(algod, seedAssetId);
      value = { assetId: seedAssetId, ...info, nodeOk: true };
    } catch {
      value = { assetId: seedAssetId, exists: false, decimals: 0, name: '', unitName: '', nodeOk: false };
    }
    assetCache = { at: t, value };
    return value;
  }

  function publicSeed(asset) {
    let reason = null;
    if (!treasury) reason = 'TREASURY_MISSING';
    else if (!asset.nodeOk) reason = 'NODE_UNAVAILABLE';
    else if (!asset.exists) reason = 'SEED_ASSET_MISSING';
    return {
      assetId: seedAssetId,
      exists: Boolean(asset.exists),
      decimals: asset.decimals,
      name: asset.name,
      unitName: asset.unitName,
      network: network.key,
      treasury: treasury ? treasury.address : null,
      ready: reason === null,
      reason,
    };
  }

  async function profileFor(rawAddress) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    const data = await store.withLock(async () => {
      if (cleanup()) await store.save();
      return summary(profileEntry(address));
    });
    const asset = await seedTokenStatus();
    return {
      address,
      network: network.key,
      ...data,
      assetId: seedAssetId,
      seed: publicSeed(asset),
      claimInProgress: Boolean(activeAttempt(address)),
    };
  }

  /** Seed arrivals per wallet: a token bucket that refills over time. */
  function refillBucket(entry, t) {
    const current = entry.rate && typeof entry.rate === 'object' ? entry.rate : null;
    if (!current) {
      entry.rate = { tokens: burstSize, at: t };
      return entry.rate;
    }
    const elapsed = Math.max(0, t - (Number(current.at) || t));
    const tokens = Math.min(
      burstSize,
      Math.max(0, Number(current.tokens) || 0) + (elapsed / 60_000) * seedsPerMinute
    );
    entry.rate = { tokens, at: t };
    return entry.rate;
  }

  async function addSeeds(rawAddress, rawAmount) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    const amount = Number(rawAmount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_SEEDS_PER_REPORT) {
      throw new AppError(
        400,
        `Seeds must be a whole number from 1 to ${MAX_SEEDS_PER_REPORT}.`,
        'BAD_SEED_AMOUNT'
      );
    }
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      const entry = profileEntry(address);
      const bucket = refillBucket(entry, now());
      const accepted = Math.min(amount, Math.floor(bucket.tokens));
      bucket.tokens -= accepted;
      const limited = accepted < amount;
      let waitSeconds = 0;
      if (limited) {
        // Seconds until the bucket holds one whole seed again.
        const fraction = bucket.tokens - Math.floor(bucket.tokens);
        waitSeconds = Math.max(1, Math.ceil(((1 - fraction) / seedsPerMinute) * 60));
      }
      if (accepted === 0) {
        await store.save();
        throw new AppError(
          429,
          `Seeds arrive too fast. Wait ${waitSeconds} second${waitSeconds === 1 ? '' : 's'} before sending more seeds.`,
          'SEED_RATE_LIMIT',
          { accepted: 0, requested: amount, limited: true, retryAfterSeconds: waitSeconds, ...summary(entry) }
        );
      }
      entry.seeds += accepted;
      await store.save();
      return {
        address,
        assetId: seedAssetId,
        accepted,
        requested: amount,
        limited,
        retryAfterSeconds: waitSeconds,
        ...summary(entry),
      };
    });
  }

  /**
   * Add seeds from a server-verified source such as an AI battle win. This
   * skips the Sticker Fling report rate limit because the battle server has
   * already checked the card owner and resolved the fight.
   */
  async function awardSeeds(rawAddress, rawAmount) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    const amount = Number(rawAmount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_SEEDS_PER_REPORT) {
      throw new AppError(400, 'Battle seed reward must be a positive whole number.', 'BAD_SEED_AMOUNT');
    }
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      const entry = profileEntry(address);
      entry.seeds += amount;
      await store.save();
      return {
        address,
        assetId: seedAssetId,
        accepted: amount,
        requested: amount,
        limited: false,
        retryAfterSeconds: 0,
        ...summary(entry),
      };
    });
  }

  /**
   * Pay one server-resolved prize such as a Weekly Royal place. Prize ids make
   * the payout idempotent: a retry never adds the seeds a second time. Unlike
   * addSeeds and awardSeeds, this allows a prize larger than 500 seeds.
   */
  async function awardPrize(rawAddress, rawAmount, rawPrizeId) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    const amount = Number(rawAmount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > ROYAL_MAX_PRIZE) {
      throw new AppError(
        400,
        `A Royal prize must be a whole number from 1 to ${ROYAL_MAX_PRIZE} seeds.`,
        'BAD_PRIZE_AMOUNT'
      );
    }
    const prizeId = String(rawPrizeId || '').trim();
    if (!prizeId || prizeId.length > 160) {
      throw new AppError(400, 'A Royal prize needs a prize id.', 'BAD_PRIZE_ID');
    }
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      ensureMaps();
      const existing = store.state.seedAwards[prizeId];
      if (existing) {
        if (existing.address !== address || Number(existing.amount) !== amount) {
          throw new AppError(409, 'This prize was already paid to another entry.', 'PRIZE_CONFLICT');
        }
        return {
          address,
          assetId: seedAssetId,
          accepted: 0,
          requested: amount,
          limited: false,
          retryAfterSeconds: 0,
          duplicate: true,
          ...summary(profileEntry(address)),
        };
      }
      const entry = profileEntry(address);
      entry.seeds += amount;
      store.state.seedAwards[prizeId] = {
        prizeId,
        address,
        amount,
        at: new Date(now()).toISOString(),
      };
      await store.save();
      return {
        address,
        assetId: seedAssetId,
        accepted: amount,
        requested: amount,
        limited: false,
        retryAfterSeconds: 0,
        duplicate: false,
        ...summary(entry),
      };
    });
  }

  async function releasePending(id) {
    await store.withLock(async () => {
      ensureMaps();
      const current = store.state.seedAttempts[id];
      if (current && current.status === 'submitting') {
        current.status = 'pending';
        delete current.startedAt;
        await store.save();
      }
    });
  }

  async function dropAttempt(id) {
    await store.withLock(async () => {
      ensureMaps();
      if (store.state.seedAttempts[id]) {
        delete store.state.seedAttempts[id];
        await store.save();
      }
    });
  }

  async function prepareClaim({ address: rawAddress }) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'Connect a valid Algorand wallet before making a withdrawal.', 'BAD_ADDRESS');
    }
    return store.withLock(async () => {
      if (cleanup()) await store.save();
      const entry = profileEntry(address);
      const info = summary(entry);
      if (info.claimable < threshold) {
        const more = Math.max(1, threshold - info.claimable);
        throw new AppError(
          409,
          `You need ${more} more seed${more === 1 ? '' : 's'} before you can make a withdrawal.`,
          'NOTHING_TO_CLAIM',
          { seeds: info.seeds, threshold, nextThreshold: info.nextThreshold }
        );
      }
      if (!treasury) {
        throw new AppError(
          503,
          'Seed withdrawals are not open yet: the treasury wallet is not set.',
          'TREASURY_MISSING'
        );
      }
      if (activeAttempt(address)) {
        throw new AppError(
          409,
          'A seed withdrawal is already in progress for this wallet. Finish it before starting another.',
          'CLAIM_IN_PROGRESS'
        );
      }

      let asset;
      try {
        asset = await getAssetInfo(algod, seedAssetId);
      } catch (err) {
        throw new AppError(502, `Could not reach the Algorand node: ${friendlyNodeError(err)}`, 'NODE_UNAVAILABLE');
      }
      if (!asset.exists) {
        throw new AppError(
          503,
          `Seed token ASA #${seedAssetId} was not found on ${network.label}. Seed withdrawals are not open on this network yet.`,
          'SEED_ASSET_MISSING'
        );
      }
      // Withdraw every unclaimed seed token: 1 seed = 1 token.
      const amount = info.claimable;
      const amountBase = BigInt(amount) * 10n ** BigInt(asset.decimals);

      let treasuryHeld;
      let holderHeld;
      try {
        treasuryHeld = await getAccountAssetBalance(algod, treasury.address, seedAssetId);
        holderHeld = await getAccountAssetBalance(algod, address, seedAssetId);
      } catch (err) {
        throw new AppError(502, `Could not reach the Algorand node: ${friendlyNodeError(err)}`, 'NODE_UNAVAILABLE');
      }
      if (treasuryHeld.amount < amountBase) {
        throw new AppError(
          503,
          'The seed treasury has no seed tokens to send right now. Try again later.',
          'SEED_TREASURY_EMPTY'
        );
      }

      const needsOptIn = !holderHeld.optedIn;
      let group;
      try {
        group = await buildSeedClaimGroup(algod, {
          holder: address,
          treasuryAddress: treasury.address,
          assetId: seedAssetId,
          amountBase,
          needsOptIn,
        });
      } catch (err) {
        throw new AppError(502, `Could not reach the Algorand node: ${friendlyNodeError(err)}`, 'NODE_UNAVAILABLE');
      }

      const claimId = crypto.randomUUID();
      const createdAt = now();
      ensureMaps();
      store.state.seedAttempts[claimId] = {
        id: claimId,
        address,
        network: network.key,
        assetId: seedAssetId,
        amount,
        amountBase: amountBase.toString(),
        needsOptIn,
        optinTxnId: group.optIn ? group.optIn.txID() : null,
        transferTxnId: group.transfer.txID(),
        transferTxn: group.transferBase64,
        claimNumber: entry.claims.length + 1,
        seedsAtClaim: entry.seeds,
        createdAt,
        status: 'pending',
      };
      await store.save();

      return {
        claimId,
        address,
        assetId: seedAssetId,
        amount,
        amountBase: amountBase.toString(),
        claimNumber: entry.claims.length + 1,
        // The holder signs only the opt-in, and only when they need one.
        txns: group.optInBase64 ? [group.optInBase64] : [],
        // Include the whole atomic group so wallets such as Pera can show the
        // treasury transfer while signing only the holder's opt-in slot.
        groupTxns: group.optInBase64 ? [group.optInBase64, group.transferBase64] : [group.transferBase64],
        signerIndexes: group.optInBase64 ? [0] : [],
        needsOptIn,
        network: network.key,
        expiresAt: createdAt + PENDING_TTL_MS,
      };
    });
  }

  async function submitClaim({ claimId: rawId, signedTxns }) {
    const id = String(rawId || '');
    let attempt;
    await store.withLock(async () => {
      ensureMaps();
      if (cleanup()) await store.save();
      attempt = store.state.seedAttempts[id];
      if (!attempt) {
        throw new AppError(404, 'This seed withdrawal was not found or has expired. Start again.', 'CLAIM_NOT_FOUND');
      }
      if (attempt.status !== 'pending') {
        throw new AppError(409, 'This seed withdrawal is already being processed.', 'CLAIM_BUSY');
      }
      const info = summary(profileEntry(attempt.address));
      if (info.claimable < Number(attempt.amount)) {
        delete store.state.seedAttempts[id];
        await store.save();
        throw new AppError(409, 'There are not enough unclaimed seeds for this withdrawal right now.', 'NOTHING_TO_CLAIM');
      }
      attempt.status = 'submitting';
      attempt.startedAt = now();
      await store.save();
    });

    let holderBlob = null;
    if (attempt.needsOptIn) {
      const list = Array.isArray(signedTxns) ? signedTxns : [];
      try {
        if (list.length !== 1) {
          throw new AppError(
            400,
            'Sign the seed token opt-in in your wallet, then try again.',
            'MISSING_SIGNED_TXN'
          );
        }
        holderBlob = verifySignedTxn(list[0], { txnId: attempt.optinTxnId, address: attempt.address });
      } catch (err) {
        // Nothing was sent. Put the attempt back so the user can retry.
        await releasePending(id);
        throw err;
      }
      const optInTxn = algosdk.decodeSignedTransaction(new Uint8Array(holderBlob)).txn;
      const xfer = optInTxn.assetTransfer;
      if (
        optInTxn.type !== 'axfer' ||
        !xfer ||
        String(xfer.assetIndex) !== String(attempt.assetId) ||
        xfer.receiver.toString() !== attempt.address ||
        optInTxn.sender.toString() !== attempt.address ||
        BigInt(xfer.amount ?? 0) !== 0n
      ) {
        await dropAttempt(id);
        throw new AppError(400, 'The opt-in does not match the seed token. Please start again.', 'TXN_MISMATCH');
      }
    }

    if (!treasury) {
      await dropAttempt(id);
      throw new AppError(503, 'Seed withdrawals are not open yet: the treasury wallet is not set.', 'TREASURY_MISSING');
    }

    let transferBlob;
    try {
      const transferTxn = algosdk.decodeUnsignedTransaction(
        new Uint8Array(Buffer.from(attempt.transferTxn, 'base64'))
      );
      const signedTransfer = algosdk.signTransaction(transferTxn, treasury.sk);
      if (signedTransfer.txID !== attempt.transferTxnId) {
        throw new Error('Transfer transaction mismatch');
      }
      transferBlob = signedTransfer.blob;
    } catch {
      await dropAttempt(id);
      throw new AppError(500, 'Could not sign the seed transfer. Please try again.', 'TREASURY_SIGN_FAILED');
    }

    const blobs = holderBlob ? [holderBlob, transferBlob] : [transferBlob];
    let result;
    try {
      result = await submitGroupAndConfirm(algod, blobs, attempt.transferTxnId);
    } catch (err) {
      if (err instanceof AppError && !err.extra?.release) {
        // The group may have been broadcast. Keep the attempt locked until it
        // expires, so the same reward cannot be sent twice.
        throw err;
      }
      // The node rejected the group before it confirmed. Nothing moved.
      await dropAttempt(id);
      if (err instanceof AppError) {
        if (err.extra) delete err.extra.release;
        throw err;
      }
      throw new AppError(502, `Algorand rejected the transaction: ${friendlyNodeError(err)}`, 'SUBMIT_FAILED');
    }

    const claim = await store.withLock(async () => {
      ensureMaps();
      const current = store.state.seedAttempts[id];
      if (!current) {
        throw new AppError(404, 'This seed withdrawal was not found or has expired.', 'CLAIM_NOT_FOUND');
      }
      const entry = profileEntry(current.address);
      const record = {
        txId: current.transferTxnId,
        assetId: current.assetId,
        amount: current.amount,
        amountBase: current.amountBase,
        claimNumber: current.claimNumber,
        seedsAtClaim: current.seedsAtClaim,
        confirmedRound: result.confirmedRound,
        at: new Date(now()).toISOString(),
      };
      entry.claims.push(record);
      delete store.state.seedAttempts[id];
      await store.save();
      return record;
    });

    clearAccountCache(algod, attempt.address);
    if (treasury) clearAccountCache(algod, treasury.address);
    const profile = await profileFor(attempt.address);
    return { claim, profile };
  }

  async function cancelClaim({ claimId: rawId }) {
    const id = String(rawId || '');
    return store.withLock(async () => {
      ensureMaps();
      if (cleanup()) await store.save();
      const attempt = store.state.seedAttempts[id];
      if (!attempt) return { cancelled: false };
      if (attempt.status !== 'pending') {
        throw new AppError(
          409,
          'This seed withdrawal is already being submitted and can no longer be cancelled.',
          'CANNOT_CANCEL'
        );
      }
      delete store.state.seedAttempts[id];
      await store.save();
      return { cancelled: true };
    });
  }

  return {
    profileFor,
    addSeeds,
    awardSeeds,
    awardPrize,
    prepareClaim,
    submitClaim,
    cancelClaim,
    settings: { assetId: seedAssetId, threshold, rateBurst: burstSize, ratePerMinute: seedsPerMinute },
  };
}
