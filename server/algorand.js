import crypto from 'node:crypto';
import algosdk from 'algosdk';
import { AppError } from './errors.js';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export function createAlgod(network) {
  return new algosdk.Algodv2(network.algodToken, network.algodServer, network.algodPort);
}

export function isValidAddress(address) {
  try {
    return typeof address === 'string' && algosdk.isValidAddress(address.trim());
  } catch {
    return false;
  }
}

/**
 * Build an unsigned ASA creation transaction for one 1-of-1 NFT.
 * total=1 and decimals=0 make it a non-divisible NFT. No manager, reserve,
 * freeze or clawback addresses are set, so the asset is immutable.
 */
export async function buildAssetCreateTxn(algod, { address, token, metadata }) {
  const suggestedParams = await algod.getTransactionParams().do();
  const note = new TextEncoder().encode(token.name);
  const txn = algosdk.makeAssetCreateTxnWithSuggestedParamsFromObject({
    sender: address,
    total: 1n,
    decimals: 0,
    defaultFrozen: false,
    assetName: token.name,
    unitName: 'TOKE',
    assetURL: metadata.url,
    assetMetadataHash: new Uint8Array(metadata.hash),
    note,
    suggestedParams,
  });
  return {
    txn,
    txnId: txn.txID(),
    unsignedBase64: Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64'),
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
      'The signed transaction does not match the mint this server prepared. Please try again.',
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
  // the wallet address that will pay for the mint.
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
      'This wallet is rekeyed, which this minter does not support. Use a standard account.',
      'REKEYED_ACCOUNT'
    );
  }
  return Buffer.from(algosdk.encodeMsgpack(decoded));
}

/** Submit a signed transaction and wait for it to confirm. Returns the new ASA ID. */
export async function submitAndConfirm(algod, signedBlob, txId, waitRounds = 8) {
  let sendError = null;
  try {
    await algod.sendRawTransaction(signedBlob).do();
  } catch (err) {
    sendError = err;
  }
  if (sendError) {
    throw sendError;
  }

  let pending;
  try {
    pending = await algosdk.waitForConfirmation(algod, txId, waitRounds);
  } catch (err) {
    if (/Transaction Rejected:/i.test(String(err?.message || ''))) {
      const reason = String(err.message).replace(/^Transaction Rejected:\s*/i, '');
      throw new AppError(
        502,
        `Algorand rejected the transaction: ${reason.slice(0, 200)}`,
        'TXN_REJECTED',
        { release: true }
      );
    }
    throw new AppError(
      504,
      `Transaction ${txId} was sent, but it is not confirmed yet. Check the explorer before you try again.`,
      'CONFIRMATION_TIMEOUT',
      { txId }
    );
  }

  if (pending.assetIndex === undefined || pending.assetIndex === null) {
    throw new AppError(
      502,
      `Transaction ${txId} confirmed, but the node did not return an asset ID. Check the explorer.`,
      'MISSING_ASSET_ID',
      { txId }
    );
  }

  return {
    assetId: pending.assetIndex.toString(),
    confirmedRound: pending.confirmedRound === undefined ? null : pending.confirmedRound.toString(),
  };
}

function statusOf(err) {
  return err?.status ?? err?.response?.status ?? err?.statusCode ?? null;
}

/** Balance in microAlgos, used to warn about ALGO needed for the next mint. */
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
    return 'the account does not have enough spendable ALGO for this mint (0.1 ALGO is locked and 0.001 ALGO is the fee).';
  }
  if (/underflow/i.test(text)) {
    return 'the account does not have enough ALGO. Each mint needs 0.101 ALGO spendable.';
  }
  if (/txn dead|lastvalid/i.test(text)) {
    return 'the transaction expired before it was sent. Please try again.';
  }
  if (/below min|minimum balance/i.test(text)) {
    return 'the account would drop below its minimum ALGO balance. Add ALGO and try again.';
  }
  return text.length > 180 ? `${text.slice(0, 177).trimEnd()}…` : text;
}
