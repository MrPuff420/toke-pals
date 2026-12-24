import crypto from 'node:crypto';
import algosdk from 'algosdk';
import { AppError } from './errors.js';
import {
  buildSaleGroup,
  clearAccountCache,
  friendlyNodeError,
  isValidAddress,
  submitGroupAndConfirm,
  verifySignedTxn,
} from './algorand.js';
import { SALE_BASE_PRICE_MICRO_ALGOS, salePriceInfo } from '../shared/pricing.js';

const PENDING_TTL_MS = 5 * 60 * 1000;
const SUBMITTED_TTL_MS = 60 * 60 * 1000;

/**
 * Pay the pod Treat seeds saved on a card to its first owner. Runs inside the
 * sale ledger lock. Safe to call twice: the card records the payout once.
 */
export function creditPodTreat(store, record, at = Date.now()) {
  const tokenId = Number(record?.token);
  const owner = String(record?.owner || '').trim();
  if (!tokenId || !owner) return 0;
  const care = store.state.care?.[String(tokenId)];
  const pod = care?.pod;
  if (!pod || pod.seedPaid) return 0;
  const iso = new Date(at).toISOString();
  const amount = Math.max(0, Math.floor(Number(pod.seeds) || 0));
  if (amount <= 0) {
    pod.seedPaid = { address: owner, amount: 0, at: iso };
    return 0;
  }
  store.state.profiles ||= {};
  store.state.seedAwards ||= {};
  let profile = store.state.profiles[owner];
  if (!profile || typeof profile !== 'object') {
    profile = { seeds: 0, claims: [] };
    store.state.profiles[owner] = profile;
  }
  profile.seeds = Math.max(0, Math.floor(Number(profile.seeds) || 0)) + amount;
  if (!Array.isArray(profile.claims)) profile.claims = [];
  const prizeId = `podtreat:${tokenId}`;
  store.state.seedAwards[prizeId] = { prizeId, address: owner, amount, at: iso };
  pod.seedPaid = { address: owner, amount, at: iso };
  return amount;
}

/** Token ids whose ASA is held by the wallet (from on-chain asset ids). */
export function tokensFromAssetHoldings(realMints, assetIds) {
  const held = new Set((assetIds || []).map(String));
  return (realMints || [])
    .filter((record) => record.assetId !== null && record.assetId !== undefined && held.has(String(record.assetId)))
    .map((record) => record.token)
    .sort((a, b) => a - b);
}

/**
 * Sales coordinator.
 *
 * Every token is minted to the treasury before it is sold (`server/mint_all.js`
 * records each token's ASA in `store.state.assets`). A sale draws one random
 * unsold pal that is already minted, then runs one atomic group of three
 * transactions: the buyer pays the treasury, the buyer opts in to the ASA, and
 * the treasury sends that ASA to the buyer. All state changes run through the
 * store lock, and only one live attempt can exist at a time.
 */
export function createMinter({
  store,
  collection,
  network,
  algod,
  treasury = null,
  salePriceMicroAlgos = SALE_BASE_PRICE_MICRO_ALGOS, // first-group base price
  notifier = null,
  now = () => Date.now(),
}) {
  /**
   * Check the chain for a purchase that was sent but not recorded, for
   * example because the server restarted or the confirmation poll failed.
   * Returns the confirmed round when the pal transfer landed, else null.
   */
  async function confirmedSale(attempt) {
    if (!attempt || attempt.mode !== 'real') return null;
    if (attempt.transferTxnId) {
      try {
        const info = await algod.pendingTransactionInformation(attempt.transferTxnId).do();
        if (info && info.confirmedRound) return { confirmedRound: String(info.confirmedRound) };
      } catch {
        // The node may not know the transaction yet, or the lookup failed.
      }
    }
    if (attempt.address && attempt.assetId) {
      try {
        clearAccountCache(algod, attempt.address);
        const info = await algod.accountInformation(attempt.address).do();
        const held = (info.assets || []).some(
          (asset) =>
            String(asset.assetId ?? asset['asset-id']) === String(attempt.assetId) &&
            BigInt(asset.amount ?? 0) > 0n
        );
        if (held) return { confirmedRound: null };
      } catch {
        // A node problem leaves the attempt alone.
      }
    }
    return null;
  }

  /** Save a confirmed sale record in the ledger (caller holds the lock and saves). */
  function recordSale(attempt, confirmedRound) {
    delete store.state.attempts[attempt.id];
    const record = {
      token: attempt.token,
      assetId: attempt.assetId,
      txId: attempt.transferTxnId,
      paymentTxId: attempt.paymentTxnId,
      priceMicroAlgos: attempt.priceMicroAlgos,
      owner: attempt.address,
      network: network.key,
      mode: 'real',
      metadataUrl: attempt.metadataUrl,
      assetUrl: attempt.assetUrl || attempt.metadataUrl,
      imageUrl: attempt.imageUrl,
      confirmedRound: confirmedRound ?? null,
      mintedAt: new Date(now()).toISOString(),
    };
    record.podTreatSeeds = creditPodTreat(store, record, now());
    store.state.mints.real.push(record);
    if (notifier) {
      const sold = store.state.mints.real.length;
      const total = collection.total;
      const token = collection.getToken(attempt.token);
      notifier.adopted(store.state, { token, record, sold, total });
      const info = salePriceInfo(sold, total, salePriceMicroAlgos);
      if (info.sold < total && info.sold % info.groupSize === 0 && info.priceAlgo > 0) {
        notifier.priceStep(store.state, {
          sold: info.sold,
          total,
          groupSize: info.groupSize,
          leftAtPrice: info.leftAtPrice,
          priceAlgo: info.priceAlgo,
        });
      }
    }
    return record;
  }

  async function cleanup() {
    const t = now();
    let changed = false;
    for (const [id, attempt] of Object.entries(store.state.attempts)) {
      const expiresAt =
        attempt.status === 'pending'
          ? attempt.createdAt + PENDING_TTL_MS
          : (attempt.startedAt || attempt.createdAt) + SUBMITTED_TTL_MS;
      // A sent sale with no ledger record: check the chain before the lock
      // expires, so a buyer who paid keeps the pal and it cannot be drawn again.
      if (attempt.mode === 'real' && (attempt.status === 'submitting' || t > expiresAt)) {
        const confirmed = await confirmedSale(attempt);
        if (confirmed) {
          recordSale(attempt, confirmed.confirmedRound);
          changed = true;
          continue;
        }
      }
      if (t > expiresAt) {
        delete store.state.attempts[id];
        changed = true;
      }
    }
    return changed;
  }

  function activeAttempt() {
    return Object.values(store.state.attempts)[0] || null;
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
    const match = /^(.*)\/(?:m\/\d+\.json#arc3|a\/\d+\.png#i)$/.exec(String(url || ''));
    return match ? match[1] : null;
  }

  /**
   * The origin committed in the on-chain metadata hash for this token. Tokens
   * minted to the treasury keep the origin recorded at mint time; old-style
   * sale records and pending attempts still count too.
   */
  function metadataBaseForToken(rawId) {
    const id = Number(rawId);
    const asset = store.state.assets[String(id)];
    if (asset && asset.metadataBase) return asset.metadataBase;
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

  function snapshot() {
    const mints = [...store.state.mints.real].sort((a, b) => a.token - b.token);
    const minted = mints.length;
    const soldOut = minted >= collection.total;
    return {
      mode: 'real',
      total: collection.total,
      minted,
      remaining: Math.max(0, collection.total - minted),
      soldOut,
      inProgress: Boolean(activeAttempt()),
      activeAttempt: publicAttempt(activeAttempt()),
      mints,
      updatedAt: new Date(now()).toISOString(),
    };
  }

  function mintedToTreasury() {
    return Object.values(store.state.assets).filter((asset) => asset && asset.assetId).length;
  }

  /** Public sale status for the page and for operators. Price follows real sales. */
  function saleInfo() {
    const mintedCount = mintedToTreasury();
    return {
      ...salePriceInfo(store.state.mints.real.length, collection.total, salePriceMicroAlgos),
      treasuryAddress: treasury ? treasury.address : null,
      mintedCount,
      ready: Boolean(treasury) && mintedCount > 0,
    };
  }

  /**
   * Draw one random token id still unsold in this ledger. Sales only draw from
   * tokens that already have an ASA in the treasury registry.
   */
  function drawAvailableToken() {
    const taken = new Set(store.state.mints.real.map((item) => item.token));
    const pool = [];
    for (let id = 1; id <= collection.total; id += 1) {
      if (taken.has(id)) continue;
      if (!store.state.assets[String(id)]?.assetId) continue;
      pool.push(id);
    }
    if (pool.length === 0) return null;
    return pool[crypto.randomInt(pool.length)];
  }

  async function getState() {
    return store.withLock(async () => {
      if (await cleanup()) {
        await store.save();
        if (notifier) notifier.flush();
      }
      return snapshot();
    });
  }

  /**
   * Map the asset ids held by an address to Toke Pal token ids. Every minted
   * pal counts, sold or still held by the treasury in the box, so the treasury
   * wallet sees the cards it holds on chain.
   */
  async function holdingsFor(address, assetIds) {
    return store.withLock(() => {
      const byAsset = new Map();
      for (const [id, asset] of Object.entries(store.state.assets || {})) {
        if (asset?.assetId) byAsset.set(String(asset.assetId), Number(id));
      }
      for (const record of store.state.mints.real) {
        if (record?.assetId !== null && record?.assetId !== undefined) {
          byAsset.set(String(record.assetId), Number(record.token));
        }
      }
      const held = new Set((assetIds || []).map(String));
      const tokenIds = [
        ...new Set(
          [...held]
            .map((assetId) => byAsset.get(assetId))
            .filter((id) => Number.isInteger(id) && id >= 1 && id <= collection.total)
        ),
      ].sort((a, b) => a - b);
      return { address, tokenIds };
    });
  }

  /** Put a pending attempt back so the buyer can retry after a bad signature. */
  async function releasePending(id) {
    await store.withLock(async () => {
      const current = store.state.attempts[id];
      if (current && current.status === 'submitting') {
        current.status = 'pending';
        delete current.startedAt;
        await store.save();
      }
    });
  }

  /** Delete an attempt that was never broadcast, so the pal can be drawn again. */
  async function dropAttempt(id) {
    await store.withLock(async () => {
      if (store.state.attempts[id]) {
        delete store.state.attempts[id];
        await store.save();
      }
    });
  }

  async function prepare({ address: rawAddress, baseUrl }) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'Connect a valid Algorand wallet before buying.', 'BAD_ADDRESS');
    }

    return store.withLock(async () => {
      if (await cleanup()) {
        await store.save();
        if (notifier) notifier.flush();
      }

      const active = activeAttempt();
      if (active) {
        throw new AppError(
          409,
          `A purchase for Toke Pal #${String(active.token).padStart(3, '0')} is already in progress. ` +
            'Finish or cancel it before starting another one.',
          'MINT_IN_PROGRESS',
          { activeToken: active.token, activeUntil: publicAttempt(active).expiresAt }
        );
      }

      const sold = store.state.mints.real.length;
      if (sold >= collection.total) {
        throw new AppError(409, 'All 420 pieces have been sold. The collection is sold out.', 'SOLD_OUT');
      }
      const salePrice = salePriceInfo(store.state.mints.real.length, collection.total, salePriceMicroAlgos).priceMicroAlgos;

      if (!treasury) {
        throw new AppError(503, 'Sales are not open yet: the treasury wallet is not set.', 'TREASURY_MISSING');
      }
      if (mintedToTreasury() === 0) {
        throw new AppError(503, 'Sales are not open yet: the collection is not minted.', 'NOT_MINTED');
      }

      const tokenId = drawAvailableToken();
      if (!tokenId) {
        throw new AppError(409, 'Every minted pal has been sold. More are on the way.', 'SOLD_OUT');
      }
      const token = collection.getToken(tokenId);
      let metadataUrl;
      let imageUrl;
      try {
        metadataUrl = collection.assertUrlFits(collection.arc69AssetUrl(tokenId, baseUrl));
        imageUrl = collection.imageUrl(tokenId, baseUrl);
      } catch (err) {
        throw new AppError(500, err.message, 'BAD_PUBLIC_URL');
      }

      const attemptId = crypto.randomUUID();
      const createdAt = now();

      // The drawn pal must already be minted to the treasury.
      const asset = store.state.assets[String(tokenId)];
      if (!asset || !asset.assetId) {
        throw new AppError(503, 'Sales are not open yet: this pal is not minted.', 'NOT_MINTED');
      }

      let group;
      try {
        group = await buildSaleGroup(algod, {
          buyer: address,
          treasuryAddress: treasury.address,
          assetId: asset.assetId,
          priceMicroAlgos: salePrice,
          tokenName: token.name,
        });
      } catch (err) {
        throw new AppError(502, `Could not reach the Algorand node: ${friendlyNodeError(err)}`, 'NODE_UNAVAILABLE');
      }

      store.state.attempts[attemptId] = {
        id: attemptId,
        token: tokenId,
        mode: 'real',
        address,
        network: network.key,
        assetId: String(asset.assetId),
        priceMicroAlgos: salePrice,
        paymentTxnId: group.payment.txID(),
        optinTxnId: group.optIn.txID(),
        transferTxnId: group.transfer.txID(),
        transferTxn: group.transferBase64,
        groupId: group.groupId,
        metadataUrl,
        assetUrl: metadataUrl,
        imageUrl,
        createdAt,
        status: 'pending',
      };
      await store.save();

      return {
        attemptId,
        mode: 'real',
        token: tokenId,
        name: token.name,
        assetId: String(asset.assetId),
        // The buyer signs these two: payment to the treasury and ASA opt-in.
        txns: [group.paymentBase64, group.optInBase64],
        // Wallets such as Pera need the whole atomic group. The treasury
        // transfer is included with an empty signers list so the wallet shows
        // it without asking the buyer to sign it.
        groupTxns: [group.paymentBase64, group.optInBase64, group.transferBase64],
        signerIndexes: [0, 1],
        priceMicroAlgos: String(salePrice),
        // 0.1 ALGO is locked as min balance and 0.001 ALGO is the fee.
        requiredMicroAlgos: String(salePrice + 100000 + 2000),
        metadataUrl,
        assetUrl: metadataUrl,
        imageUrl,
        network: network.key,
        expiresAt: createdAt + PENDING_TTL_MS,
      };
    });
  }

  async function submit({ attemptId, signedTxns, signedTxn }) {
    const id = String(attemptId || '');
    let attempt;

    await store.withLock(async () => {
      if (await cleanup()) {
        await store.save();
        if (notifier) notifier.flush();
      }
      attempt = store.state.attempts[id];
      if (!attempt) {
        throw new AppError(404, 'This purchase was not found or has expired. Start again.', 'ATTEMPT_NOT_FOUND');
      }
      if (attempt.status !== 'pending') {
        throw new AppError(409, 'This purchase is already being processed.', 'ATTEMPT_BUSY');
      }
      attempt.status = 'submitting';
      attempt.startedAt = now();
      await store.save();
    });

    // The buyer signed the payment and the opt-in. Accept only the exact
    // transactions this server prepared.
    const list = Array.isArray(signedTxns) ? signedTxns : signedTxn ? [signedTxn] : [];
    let buyerBlobs;
    try {
      if (list.length !== 2) {
        throw new AppError(
          400,
          'Sign both the payment and the opt-in in your wallet, then try again.',
          'MISSING_SIGNED_TXN'
        );
      }
      buyerBlobs = [
        verifySignedTxn(list[0], { txnId: attempt.paymentTxnId, address: attempt.address }),
        verifySignedTxn(list[1], { txnId: attempt.optinTxnId, address: attempt.address }),
      ];
    } catch (err) {
      // Nothing was sent. Put the attempt back so the user can retry.
      await releasePending(id);
      throw err;
    }

    if (!treasury) {
      await dropAttempt(id);
      throw new AppError(503, 'Sales are not open yet: the treasury wallet is not set.', 'TREASURY_MISSING');
    }
    const payTxn = algosdk.decodeSignedTransaction(new Uint8Array(buyerBlobs[0])).txn;
    if (
      payTxn.payment?.receiver?.toString() !== treasury.address ||
      BigInt(payTxn.payment?.amount ?? 0) !== BigInt(attempt.priceMicroAlgos)
    ) {
      await dropAttempt(id);
      throw new AppError(400, 'The payment does not match this purchase. Please start again.', 'TXN_MISMATCH');
    }

    // Add the treasury's signed transfer. It is part of the same atomic group,
    // so the buyer only receives the NFT if the payment also goes through.
    let allBlobs;
    try {
      const transferTxn = algosdk.decodeUnsignedTransaction(
        new Uint8Array(Buffer.from(attempt.transferTxn, 'base64'))
      );
      const signedTransfer = algosdk.signTransaction(transferTxn, treasury.sk);
      if (signedTransfer.txID !== attempt.transferTxnId) {
        throw new Error('Transfer transaction mismatch');
      }
      allBlobs = [...buyerBlobs, signedTransfer.blob];
    } catch {
      await dropAttempt(id);
      throw new AppError(500, 'Could not sign the NFT transfer. Please try again.', 'TREASURY_SIGN_FAILED');
    }

    /** Finish a sale in the ledger, or return the record another request already saved. */
    async function finishSale(confirmedRound) {
      clearAccountCache(algod, attempt.address);
      if (treasury) clearAccountCache(algod, treasury.address);
      return store.withLock(async () => {
        const current = store.state.attempts[id];
        if (current) {
          const record = recordSale(current, confirmedRound);
          await store.save();
          if (notifier) notifier.flush();
          return { minted: record, state: snapshot(), podTreatSeeds: Number(record.podTreatSeeds) || 0 };
        }
        const existing = store.state.mints.real.find(
          (item) => item.paymentTxId === attempt.paymentTxnId || item.txId === attempt.transferTxnId
        );
        if (existing) {
          return { minted: existing, state: snapshot(), podTreatSeeds: Number(existing.podTreatSeeds) || 0 };
        }
        throw new AppError(404, 'This purchase was not found or has expired.', 'ATTEMPT_NOT_FOUND');
      });
    }

    let result;
    try {
      result = await submitGroupAndConfirm(algod, allBlobs, attempt.paymentTxnId);
    } catch (err) {
      // The group may have landed even when the submit call returned an error
      // (for example a node failure during the confirmation poll). Check the
      // chain before deciding what happened.
      const confirmed = await confirmedSale(attempt);
      if (confirmed) {
        return finishSale(confirmed.confirmedRound);
      }
      if (err instanceof AppError && !err.extra?.release) {
        // The group may have been broadcast. Keep the attempt locked until it
        // expires, so the same pal cannot be sold twice.
        throw err;
      }
      // The node rejected the group before it confirmed (for example:
      // insufficient balance). Nothing moved; release the pal for a retry.
      await dropAttempt(id);
      if (err instanceof AppError) {
        if (err.extra) delete err.extra.release;
        throw err;
      }
      throw new AppError(502, `Algorand rejected the transaction: ${friendlyNodeError(err)}`, 'SUBMIT_FAILED');
    }

    return finishSale(result.confirmedRound);
  }

  async function cancel({ attemptId }) {
    const id = String(attemptId || '');
    return store.withLock(async () => {
      if (await cleanup()) {
        await store.save();
        if (notifier) notifier.flush();
      }
      const attempt = store.state.attempts[id];
      if (!attempt) return { cancelled: false };
      if (attempt.status !== 'pending') {
        throw new AppError(409, 'This purchase is already being submitted and can no longer be cancelled.', 'CANNOT_CANCEL');
      }
      delete store.state.attempts[id];
      await store.save();
      return { cancelled: true };
    });
  }

  return { getState, prepare, submit, cancel, metadataBaseForToken, holdingsFor, saleInfo };
}
