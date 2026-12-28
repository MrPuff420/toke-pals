/**
 * Link one Discord account to one Algorand wallet.
 *
 * /link in Discord makes a short code that lasts 10 minutes. In the game the
 * player connects a wallet, enters the code and signs one 0-ALGO payment to
 * self with the code in the note. The signature proves the wallet owner said
 * yes. Nothing is sent to the chain. After that, Discord commands use the
 * linked wallet.
 */
import crypto from 'node:crypto';
import algosdk from 'algosdk';
import { AppError } from './errors.js';
import { friendlyNodeError, isValidAddress, verifySignedTxn } from './algorand.js';

export const LINK_CODE_TTL_MS = 10 * 60_000;
const LINK_ATTEMPT_TTL_MS = 10 * 60_000;
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const CODE_LENGTH = 6;
const NOTE_PREFIX = 'Toke Pals Discord link ';

function ensureMaps(state) {
  if (!state.discord || typeof state.discord !== 'object') state.discord = { posted: {} };
  const discord = state.discord;
  if (!discord.posted || typeof discord.posted !== 'object') discord.posted = {};
  if (!discord.linkCodes || typeof discord.linkCodes !== 'object') discord.linkCodes = {};
  if (!discord.links || typeof discord.links !== 'object') discord.links = {};
  if (!discord.linkAttempts || typeof discord.linkAttempts !== 'object') discord.linkAttempts = {};
  return discord;
}

/** Drop expired codes and attempts so the ledger stays small. */
function cleanup(state, time) {
  const discord = ensureMaps(state);
  let changed = false;
  for (const [code, entry] of Object.entries(discord.linkCodes)) {
    if (!entry || Number(entry.expiresAt) <= time) {
      delete discord.linkCodes[code];
      changed = true;
    }
  }
  for (const [id, entry] of Object.entries(discord.linkAttempts)) {
    if (!entry || Number(entry.expiresAt) <= time) {
      delete discord.linkAttempts[id];
      changed = true;
    }
  }
  return changed;
}

function randomCode() {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i += 1) {
    code += CODE_ALPHABET[crypto.randomInt(0, CODE_ALPHABET.length)];
  }
  return code;
}

/** Uppercase a typed code and drop spaces and dashes. */
export function normalizeLinkCode(value) {
  return String(value || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');
}

/** Wallet linked to one Discord user, or empty text. */
export function linkedWallet(store, discordUserId) {
  const userId = String(discordUserId || '').trim();
  if (!store || !userId) return '';
  const link = store.state?.discord?.links?.[userId];
  const address = String(link?.address || '').trim();
  return isValidAddress(address) ? address : '';
}

/** New short code for this Discord user. Older codes for the user stop working. */
export async function createLinkCode({ store, discordUserId, now = () => Date.now() } = {}) {
  const userId = String(discordUserId || '').trim();
  if (!userId) throw new AppError(400, 'Use /link in Discord to get a code.', 'BAD_DISCORD_USER');
  if (!store) throw new AppError(503, 'Wallet linking is not ready yet.', 'LINK_OFF');
  const time = now();
  return store.withLock(async () => {
    const discord = ensureMaps(store.state);
    cleanup(store.state, time);
    for (const [code, entry] of Object.entries(discord.linkCodes)) {
      if (entry?.discordUserId === userId) delete discord.linkCodes[code];
    }
    let code = '';
    for (let i = 0; i < 20; i += 1) {
      const attempt = randomCode();
      if (!discord.linkCodes[attempt]) {
        code = attempt;
        break;
      }
    }
    if (!code) throw new AppError(503, 'Could not make a link code. Please try again.', 'LINK_BUSY');
    const expiresAt = time + LINK_CODE_TTL_MS;
    discord.linkCodes[code] = { discordUserId: userId, createdAt: time, expiresAt };
    await store.save();
    return { code, expiresAt };
  });
}

/**
 * Build the 0-ALGO transaction the wallet signs for one link code. The code
 * goes in the note, so the wallet shows what the signature is for.
 */
export async function prepareDiscordLink({
  store,
  algod,
  code: rawCode,
  address: rawAddress,
  now = () => Date.now(),
} = {}) {
  const code = normalizeLinkCode(rawCode);
  const address = String(rawAddress || '').trim();
  if (!isValidAddress(address)) {
    throw new AppError(400, 'Connect your Algorand wallet first.', 'BAD_ADDRESS');
  }
  if (!code) throw new AppError(400, 'Enter the code from /link in Discord.', 'BAD_CODE');
  if (!store || !algod) throw new AppError(503, 'Wallet linking is not ready yet.', 'LINK_OFF');
  const time = now();
  await store.withLock(async () => {
    const discord = ensureMaps(store.state);
    cleanup(store.state, time);
    if (!discord.linkCodes[code]) {
      throw new AppError(
        404,
        'That code is not valid or has expired. Run /link in Discord for a new code.',
        'LINK_CODE_BAD'
      );
    }
  });

  let params;
  try {
    params = await algod.getTransactionParams().do();
  } catch (err) {
    throw new AppError(
      502,
      `Could not reach the Algorand node: ${friendlyNodeError(err)}`,
      'NODE_UNAVAILABLE'
    );
  }
  const note = new TextEncoder().encode(`${NOTE_PREFIX}${code}`);
  const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
    sender: address,
    receiver: address,
    amount: 0n,
    note,
    suggestedParams: params,
  });
  const txnId = txn.txID();
  const unsignedBase64 = Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64');
  const attemptId = crypto.randomUUID();
  await store.withLock(async () => {
    const discord = ensureMaps(store.state);
    cleanup(store.state, time);
    const entry = discord.linkCodes[code];
    if (!entry) {
      throw new AppError(
        404,
        'That code is not valid or has expired. Run /link in Discord for a new code.',
        'LINK_CODE_BAD'
      );
    }
    discord.linkAttempts[attemptId] = {
      attemptId,
      code,
      discordUserId: entry.discordUserId,
      address,
      txnId,
      createdAt: time,
      expiresAt: Math.min(Number(entry.expiresAt) || time, time + LINK_ATTEMPT_TTL_MS),
    };
    await store.save();
  });
  return { attemptId, txns: [unsignedBase64] };
}

/** Check the wallet signature and save the Discord user to wallet link. */
export async function confirmDiscordLink({
  store,
  attemptId: rawId,
  address: rawAddress,
  signedTxn,
  now = () => Date.now(),
} = {}) {
  const attemptId = String(rawId || '').trim();
  const address = String(rawAddress || '').trim();
  if (!attemptId) throw new AppError(400, 'Start the link again from the game.', 'LINK_NOT_FOUND');
  if (!isValidAddress(address)) {
    throw new AppError(400, 'Connect your Algorand wallet first.', 'BAD_ADDRESS');
  }
  if (!store) throw new AppError(503, 'Wallet linking is not ready yet.', 'LINK_OFF');
  const time = now();

  let attempt = null;
  await store.withLock(async () => {
    const discord = ensureMaps(store.state);
    cleanup(store.state, time);
    attempt = discord.linkAttempts[attemptId] || null;
  });
  if (!attempt) {
    throw new AppError(
      404,
      'This link request expired. Enter the code again or run /link in Discord for a new code.',
      'LINK_NOT_FOUND'
    );
  }
  if (attempt.address !== address) {
    throw new AppError(400, 'Use the same wallet that started the link.', 'SENDER_MISMATCH');
  }
  try {
    verifySignedTxn(signedTxn, { txnId: attempt.txnId, address: attempt.address });
  } catch (err) {
    const code = err?.code;
    if (code === 'MISSING_SIGNED_TXN' || code === 'UNSIGNED_TXN') {
      throw new AppError(400, 'Sign the link request in your wallet to finish.', 'MISSING_SIGNED_TXN');
    }
    if (code === 'REKEYED_ACCOUNT') {
      throw new AppError(
        400,
        'This wallet is rekeyed, which linking does not support. Use a standard account.',
        'REKEYED_ACCOUNT'
      );
    }
    throw new AppError(400, 'The wallet signature did not match. Try again.', 'BAD_SIGNATURE');
  }

  await store.withLock(async () => {
    const discord = ensureMaps(store.state);
    cleanup(store.state, time);
    const live = discord.linkAttempts[attemptId];
    if (!live) {
      throw new AppError(
        404,
        'This link request expired. Enter the code again or run /link in Discord for a new code.',
        'LINK_NOT_FOUND'
      );
    }
    // One Discord account per wallet: a new link replaces an older one.
    for (const [userId, link] of Object.entries(discord.links)) {
      if (String(link?.address || '').trim() === live.address && userId !== live.discordUserId) {
        delete discord.links[userId];
      }
    }
    discord.links[live.discordUserId] = {
      address: live.address,
      linkedAt: new Date(time).toISOString(),
    };
    delete discord.linkAttempts[attemptId];
    delete discord.linkCodes[live.code];
    await store.save();
  });
  return { linked: true };
}
