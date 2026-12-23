import algosdk from 'algosdk';
import { buildAssetCreateTxn, waitForTxConfirmation } from './algorand.js';

// Algorand allows at most 16 transactions in one atomic group.
export const MAX_GROUP = 16;
// Each ASA creation locks 0.1 ALGO as the creator's min balance, plus a 0.001 ALGO fee.
export const ATOMIC_PER_ASSET = 101_000;

/** Token ids (in order) that do not have an ASA in the registry yet. */
export function missingTokens(store, total) {
  const missing = [];
  for (let id = 1; id <= total; id += 1) {
    const asset = store.state.assets[String(id)];
    if (!asset || !asset.assetId) missing.push(id);
  }
  return missing;
}

/**
 * Mint the collection to the treasury wallet, up front, so every pal is ready
 * to sell. One ASA per token, created in atomic groups of at most 16. Each
 * token's asset id is saved to the ledger as soon as its group confirms, so a
 * later run picks up where the last one stopped and never mints a token twice.
 */
export async function mintCollection({
  store,
  collection,
  algod,
  treasury,
  baseUrl,
  limit = 0,
  waitRounds = 10,
  log = () => {},
}) {
  const total = collection.total;
  const missing = missingTokens(store, total);
  const target = limit > 0 ? missing.slice(0, limit) : missing;
  let minted = 0;

  for (let offset = 0; offset < target.length; offset += MAX_GROUP) {
    const batch = target.slice(offset, offset + MAX_GROUP);
    let params;
    try {
      params = await algod.getTransactionParams().do();
    } catch (err) {
      throw new Error(`Could not reach the Algorand node: ${err?.message || err}`);
    }

    const items = [];
    for (const id of batch) {
      const token = collection.getToken(id);
      const arc69 = collection.arc69ForMint(id, baseUrl);
      const built = await buildAssetCreateTxn(algod, {
        address: treasury.address,
        token,
        arc69,
        suggestedParams: params,
      });
      items.push({ id, token, arc69, txn: built.txn, txnId: built.txnId });
    }

    algosdk.assignGroupID(items.map((item) => item.txn));
    // A group ID is part of the signed bytes, so the transaction ID changes
    // once the group is assigned. Read the final IDs here.
    for (const item of items) item.txnId = item.txn.txID();
    const signed = items.map((item) => algosdk.signTransaction(item.txn, treasury.sk).blob);

    try {
      await algod.sendRawTransaction(signed).do();
    } catch (err) {
      throw new Error(`The node rejected the mint group: ${err?.message || err}`);
    }

    for (const item of items) {
      let pending;
      try {
        pending = await waitForTxConfirmation(algod, item.txnId, waitRounds);
      } catch (err) {
        throw new Error(
          `Mint transaction ${item.txnId} for Toke Pal #${item.id} was sent but not confirmed: ${err?.message || err}. Run again to resume.`
        );
      }
      if (pending.assetIndex === undefined || pending.assetIndex === null) {
        throw new Error(`Transaction ${item.txnId} confirmed but returned no asset id. Run again to resume.`);
      }
      await store.withLock(async () => {
        store.state.assets[String(item.id)] = {
          token: item.id,
          assetId: String(pending.assetIndex),
          txId: item.txnId,
          confirmedRound: pending.confirmedRound === undefined ? null : pending.confirmedRound.toString(),
          metadataStandard: 'arc69',
          assetUrl: item.arc69.url,
          metadataBase: baseUrl,
          mintedAt: new Date().toISOString(),
        };
        await store.save();
      });
      minted += 1;
      log(`Toke Pal #${String(item.id).padStart(3, '0')} -> ASA ${pending.assetIndex}`);
    }
  }

  return { minted, total, mintedCount: total - missing.length + minted };
}
