import algosdk from 'algosdk';
import crypto from 'node:crypto';
import { AppError } from './errors.js';
import {
  buildArc69UpdateTxn,
  friendlyNodeError,
  getAccountAssetBalance,
  getAccountAssets,
  isValidAddress,
  submitGroupAndConfirm,
  verifySignedTxn,
} from './algorand.js';
import {
  levelForXp,
  restLabel,
  holoCooldownMs,
  BATTLE_COOLDOWN_MS,
  BATTLE_WIN_SEEDS,
  BATTLE_WIN_SEEDS_BY_LEVEL,
  battleWinSeedsForLevel,
  LEVELS_PER_COOLDOWN,
  LEVEL_COOLDOWN_MS,
  MASTERY_MAX,
  MASTERY_XP,
  STICKER_FLING_LIVES,
} from '../shared/mastery.js';
import { HOLES } from '../src/flickPhysics.js';
import {
  ROYAL_AUTH_TTL_MS,
  ROYAL_MIN_ENTRIES,
  ROYAL_PRIZES,
  parseRoyalAuthNote,
  royalAuthNote,
  royalWeekInfo,
} from '../shared/royal.js';
import { royalRngFor, simulateRoyal } from './royal.js';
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
import {
  BATTLE_ARENAS,
  BATTLE_MODE_KEYS,
  DAILY_PUZZLE_LEVEL,
  DAILY_PUZZLE_SEEDS,
  DAILY_PUZZLE_STAGES,
  GAUNTLET_REWARD_MULT,
  GAUNTLET_STAGES,
  SQUAD_SIZE,
  WEEKLY_RIVAL_LEVEL,
  battleWinXpForBadges,
  bondRestFactor,
} from '../shared/battle.js';
import {
  buildBattleFighter,
  createFighter,
  publicBattleFighter,
  publicFighter,
  resolveRound,
  seededRng,
  seededRngState,
  simulateBattle,
  turnOrderNote,
} from './battleEngine.js';

export { BATTLE_WIN_SEEDS, BATTLE_WIN_SEEDS_BY_LEVEL, battleWinSeedsForLevel };
export { buildBattleFighter, simulateBattle };

const MAX_XP_PER_REPORT = 500;
const CHAIN_RETRY_DELAYS_MS = [30_000, 60_000, 120_000, 300_000, 600_000, 1_200_000, 1_800_000];
const CHAIN_RETRY_MAX_ATTEMPTS = 12;
const RUN_STATUSES = new Set(['playing', 'fail', 'hole']);
const RUN_ID_MAX = 80;
const LEADERBOARD_CARDS = 10;
const LEADERBOARD_WALLETS = 10;

const EMPTY_PROGRESS = Object.freeze({
  xp: 0,
  wins: 0,
  losses: 0,
  streak: 0,
  bestStreak: 0,
  levelsGained: 0,
  cooldownUntil: 0,
  runCooldownUntil: 0,
  battleCooldownUntil: 0,
});

function whole(value, fallback = 0) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function finiteNumber(value, fallback = 0) {
  const number = Number(value);
  return Number.isFinite(number) ? number : fallback;
}

function ownerForRun(rawAddress) {
  return String(rawAddress || '').trim();
}

/** Keep only the run fields the game needs, with safe ranges. */
function cleanRun(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const hole = whole(raw.hole, -1);
  const lives = whole(raw.lives, 0);
  if (hole < 0 || hole >= HOLES.length || lives < 1 || lives > STICKER_FLING_LIVES) return null;
  if (!RUN_STATUSES.has(raw.status)) return null;
  const mm = raw.moveMods && typeof raw.moveMods === 'object' ? raw.moveMods : {};
  const layout = raw.layout && typeof raw.layout === 'object' ? raw.layout : {};
  const pal = raw.pal && typeof raw.pal === 'object' ? raw.pal : {};
  const holeStart = raw.holeStart && typeof raw.holeStart === 'object' ? raw.holeStart : {};
  return {
    hole,
    lives,
    status: raw.status,
    flicks: whole(raw.flicks),
    score: whole(raw.score),
    seeds: whole(raw.seeds),
    totalStars: whole(raw.totalStars),
    stars: whole(raw.stars),
    bonus: whole(raw.bonus),
    mult: finiteNumber(raw.mult, 1) > 0 ? finiteNumber(raw.mult, 1) : 1,
    combo: whole(raw.combo),
    moveUsed: Boolean(raw.moveUsed),
    extraFlicks: whole(raw.extraFlicks),
    moveMods: {
      nextPower: finiteNumber(mm.nextPower, 1) > 0 ? finiteNumber(mm.nextPower, 1) : 1,
      nextSugar: Boolean(mm.nextSugar),
      nextShield: Boolean(mm.nextShield),
      nextGrip: Boolean(mm.nextGrip),
      nextMagnet: Boolean(mm.nextMagnet),
      bowlPlus: whole(mm.bowlPlus),
      bowlPull: whole(mm.bowlPull),
      comboCap: whole(mm.comboCap, 6) || 6,
      scoreMul: finiteNumber(mm.scoreMul, 1) > 0 ? finiteNumber(mm.scoreMul, 1) : 1,
      nextLabel: typeof mm.nextLabel === 'string' ? mm.nextLabel.slice(0, 120) : null,
    },
    stageSeeds: whole(raw.stageSeeds),
    lastXp: whole(raw.lastXp),
    levelUp: whole(raw.levelUp),
    holeStart: { score: whole(holeStart.score), seeds: whole(holeStart.seeds) },
    pal: {
      x: finiteNumber(pal.x),
      y: finiteNumber(pal.y),
      vx: finiteNumber(pal.vx),
      vy: finiteNumber(pal.vy),
      tilt: finiteNumber(pal.tilt),
      pop: Math.max(0, Math.min(1, finiteNumber(pal.pop))),
    },
    layout: {
      seeds: Array.isArray(layout.seeds) ? layout.seeds.slice(0, 12).map(Boolean) : [],
      golden: Boolean(layout.golden),
      boosts: Array.isArray(layout.boosts) ? layout.boosts.slice(0, 12).map(Boolean) : [],
      portalCool: Math.max(0, finiteNumber(layout.portalCool)),
    },
    viewH: Math.max(0, finiteNumber(raw.viewH)),
  };
}

function publicRun(raw) {
  const clean = cleanRun(raw);
  if (!clean) return null;
  return {
    ...clean,
    runId: typeof raw.runId === 'string' ? raw.runId : '',
    startedAt: raw.startedAt || null,
    updatedAt: raw.updatedAt || null,
  };
}

function throwIfResting(entry, field, at, code, message, tokenId, extra = {}) {
  const until = whole(entry[field]);
  if (until <= at) return;
  const remaining = until - at;
  throw new AppError(429, message(restLabel(remaining)), code, {
    tokenId,
    [field]: new Date(until).toISOString(),
    retryAfterSeconds: Math.ceil(remaining / 1000),
    ...extra,
  });
}

function publicProgress(tokenId, raw = {}, at = Date.now(), includeRun = false) {
  const xp = whole(raw.xp);
  const info = levelForXp(xp);
  const wins = whole(raw.wins);
  const losses = whole(raw.losses);
  const streak = whole(raw.streak);
  const bestStreak = Math.max(streak, whole(raw.bestStreak));
  const levelsGained = whole(raw.levelsGained);
  const rawCooldown = whole(raw.cooldownUntil);
  const cooldownActive = rawCooldown > at;
  const rawRunCooldown = whole(raw.runCooldownUntil);
  const runCooldownActive = rawRunCooldown > at;
  const rawBattleCooldown = whole(raw.battleCooldownUntil);
  const battleCooldownActive = rawBattleCooldown > at;
  const chain = raw.chain && typeof raw.chain === 'object'
    ? {
        status: String(raw.chain.status || 'none'),
        txId: raw.chain.txId || null,
        confirmedRound: raw.chain.confirmedRound ?? null,
        error: raw.chain.error ? 'The card update did not reach the network.' : null,
        at: raw.chain.at || null,
      }
    : { status: 'none', txId: null, confirmedRound: null, error: null, at: null };
  const progress = {
    tokenId,
    xp,
    level: info.level,
    title: info.title,
    wins,
    losses,
    battles: wins + losses,
    streak,
    bestStreak,
    levelsGained,
    levelsPerCooldown: LEVELS_PER_COOLDOWN,
    cooldownUntil: cooldownActive ? new Date(rawCooldown).toISOString() : null,
    cooldownRemainingMs: cooldownActive ? rawCooldown - at : 0,
    runCooldownUntil: runCooldownActive ? new Date(rawRunCooldown).toISOString() : null,
    runCooldownRemainingMs: runCooldownActive ? rawRunCooldown - at : 0,
    battleCooldownUntil: battleCooldownActive ? new Date(rawBattleCooldown).toISOString() : null,
    battleCooldownRemainingMs: battleCooldownActive ? rawBattleCooldown - at : 0,
    updatedAt: raw.updatedAt || null,
    chain,
  };
  if (includeRun) {
    const run = publicRun(raw.run);
    if (run) progress.run = run;
  }
  return progress;
}


/**
 * Card progress and AI battle coordinator.
 *
 * Progress lives in the server ledger for speed and is mirrored into each
 * ARC-69 NFT's on-chain note. Cards need a wallet address that holds the
 * matching ASA. Battle outcomes are resolved here, so the browser cannot
 * claim wins or XP. Winning a battle adds HSED to the wallet seed balance,
 * and higher card levels pay more HSED; battles never change a card's level.
 */
export function createBattleManager({
  store,
  collection,
  algod,
  treasury = null,
  config = {},
  network = null,
  seeds = null,
  indexer = null,
  notifier = null,
  now = () => Date.now(),
  rng = () => crypto.randomInt(0, 1_000_000) / 1_000_000,
  // Optional separate roll for the random arena. Tests can fix it while
  // keeping round rolls deterministic.
  arenaRng = null,
  royalRng = null,
  chainRetryDelays = CHAIN_RETRY_DELAYS_MS,
}) {
  const chainQueues = new Map();
  const pendingWatches = new Map();
  const chainRetryTimers = new Map();
  const chainRetryAttempts = new Map();
  const retryDelays = Array.isArray(chainRetryDelays) && chainRetryDelays.length
    ? chainRetryDelays
    : CHAIN_RETRY_DELAYS_MS;
  // ARC-69 updates confirm in a few seconds. If nodes are slow or out of
  // quota, return "pending" quickly and finish the check in the background.
  const ARC69_WAIT_ROUNDS = 4;

  function ensureProgress() {
    store.state.progress ||= {};
  }

  function ensureCare() {
    store.state.care ||= {};
  }

  /** Stored care record for one card, with safe defaults. */
  function careRecord(tokenId) {
    ensureCare();
    const key = keyFor(tokenId);
    let care = store.state.care[key];
    if (!care || typeof care !== 'object') {
      care = {
        bond: 0,
        used: {},
        badges: {},
        day: null,
        dayPoints: 0,
        dayActions: {},
        daySeeds: 0,
        dayXp: 0,
        cooldownUntil: 0,
        pod: { bond: 0, xp: 0, visitors: {}, supported: {} },
        updatedAt: null,
      };
      store.state.care[key] = care;
    }
    if (!care.used || typeof care.used !== 'object') care.used = {};
    if (!care.badges || typeof care.badges !== 'object') care.badges = {};
    if (!care.dayActions || typeof care.dayActions !== 'object') care.dayActions = {};
    if (!care.pod || typeof care.pod !== 'object') care.pod = { bond: 0, xp: 0, visitors: {}, supported: {} };
    if (!care.pod.visitors || typeof care.pod.visitors !== 'object') care.pod.visitors = {};
    if (!care.pod.supported || typeof care.pod.supported !== 'object') care.pod.supported = {};
    return care;
  }

  /** True once a card has been adopted by a wallet. */
  function isAdoptedCard(tokenId) {
    return (store.state.mints?.real || []).some((record) => Number(record?.token) === tokenId);
  }

  function parseTokenId(raw) {
    const id = Number(raw);
    if (!Number.isInteger(id) || id < 1 || id > collection.total) {
      throw new AppError(400, `Token id must be a whole number from 1 to ${collection.total}.`, 'BAD_TOKEN');
    }
    return id;
  }

  function keyFor(tokenId) {
    return String(tokenId);
  }

  function rawEntry(key) {
    ensureProgress();
    const raw = store.state.progress[key];
    if (raw && typeof raw === 'object') return raw;
    return { ...EMPTY_PROGRESS };
  }

  async function entryFor(tokenId) {
    return store.withLock(async () => {
      ensureProgress();
      return publicProgress(tokenId, rawEntry(keyFor(tokenId)), now(), true);
    });
  }

  /** The wallet must hold the minted ASA. */
  async function validateOwnership(tokenId, rawAddress) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'Connect a valid Algorand wallet before battling.', 'BAD_ADDRESS');
    }
    const asset = store.state.assets[String(tokenId)];
    if (!asset || !asset.assetId) {
      throw new AppError(
        503,
        'This pal is not minted yet. Battles open after the collection is minted.',
        'NOT_MINTED'
      );
    }
    let held;
    try {
      held = await getAccountAssetBalance(algod, address, asset.assetId);
    } catch (err) {
      throw new AppError(
        502,
        `Could not reach the Algorand node: ${friendlyNodeError(err)}`,
        'NODE_UNAVAILABLE'
      );
    }
    if (!held.optedIn || held.amount < 1n) {
      throw new AppError(403, 'This wallet does not hold that Toke Pal.', 'NOT_OWNER');
    }
    return { address, asset };
  }

  async function saveChainState(tokenId, chain) {
    await store.withLock(async () => {
      ensureProgress();
      const entry = store.state.progress[keyFor(tokenId)];
      if (!entry) return;
      entry.chain = chain;
      await store.save();
    });
  }

  async function checkPendingOnce(txId) {
    const info = await algod.pendingTransactionInformation(txId).do();
    if (info?.confirmedRound) {
      return { status: 'confirmed', confirmedRound: String(info.confirmedRound) };
    }
    if (info?.poolError) {
      return { status: 'rejected', error: String(info.poolError).slice(0, 200) };
    }
    return { status: 'pending' };
  }

  /**
   * Watch a sent ARC-69 update until the network confirms it, even if the node
   * is rate-limited or out of quota. The result is saved in the ledger so the
   * battle record and the NFT note stay in step.
   */
  function watchPending(tokenId, txId) {
    if (!txId) return;
    const key = `${tokenId}:${txId}`;
    if (pendingWatches.has(key)) return;
    const startedAt = Date.now();
    let delay = 4000;
    let timer = null;

    const schedule = () => {
      timer = setTimeout(check, delay);
      if (typeof timer.unref === 'function') timer.unref();
      pendingWatches.set(key, timer);
    };

    async function check() {
      let state;
      try {
        state = await checkPendingOnce(txId);
      } catch {
        // Node busy, unreachable or out of quota. Back off while the server runs.
        if (Date.now() - startedAt < 30 * 60 * 1000) {
          delay = Math.min(60000, Math.round(delay * 1.6));
          schedule();
        } else {
          pendingWatches.delete(key);
        }
        return;
      }
      const current = store.state.progress?.[String(tokenId)]?.chain;
      if (!current || current.txId !== txId || current.status !== 'pending') {
        pendingWatches.delete(key);
        return;
      }
      try {
        if (state.status === 'confirmed') {
          await saveChainState(tokenId, {
            status: 'confirmed',
            txId,
            confirmedRound: state.confirmedRound,
            error: null,
            at: new Date(now()).toISOString(),
          });
          pendingWatches.delete(key);
          return;
        }
        if (state.status === 'rejected') {
          if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
            console.warn('[chain] token', tokenId, 'update rejected:', state.error);
          }
          await saveChainState(tokenId, {
            status: 'failed',
            txId,
            confirmedRound: null,
            error: 'The card update did not reach the network.',
            at: new Date(now()).toISOString(),
          });
          pendingWatches.delete(key);
          return;
        }
        if (Date.now() - startedAt < 30 * 60 * 1000) {
          delay = Math.min(30000, Math.max(5000, delay));
          schedule();
        } else {
          pendingWatches.delete(key);
        }
      } catch {
        pendingWatches.delete(key);
        /* Ledger write failed; the next progress load will resume the watch. */
      }
    }

    schedule();
  }

  /** Stop any background retry for one card's NFT update. */
  function clearChainRetry(tokenId) {
    const key = String(tokenId);
    const timer = chainRetryTimers.get(key);
    if (timer) clearTimeout(timer);
    chainRetryTimers.delete(key);
    chainRetryAttempts.delete(key);
  }

  /** Retry a failed NFT update later, with growing delays between tries. */
  function scheduleChainRetry(tokenId, baseUrl, attempt = 1) {
    const key = String(tokenId);
    if (chainRetryTimers.has(key)) return;
    const previous = chainRetryAttempts.get(key) || 0;
    if (previous >= CHAIN_RETRY_MAX_ATTEMPTS) return;
    const nextAttempt = Math.max(1, attempt, previous);
    if (nextAttempt > CHAIN_RETRY_MAX_ATTEMPTS) return;
    chainRetryAttempts.set(key, nextAttempt);
    const delay = Math.max(1, Number(retryDelays[Math.min(nextAttempt - 1, retryDelays.length - 1)]) || 30_000);
    const timer = setTimeout(() => {
      chainRetryTimers.delete(key);
      const current = store.state.progress?.[key]?.chain;
      if (!current || current.status !== 'failed') {
        clearChainRetry(tokenId);
        return;
      }
      syncChain(tokenId, baseUrl, nextAttempt).catch(() => {});
    }, delay);
    if (typeof timer.unref === 'function') timer.unref();
    chainRetryTimers.set(key, timer);
  }

  /**
   * Write the latest progress into the card's ARC-69 note. Updates for one
   * token run one at a time, and each update reads the newest ledger value.
   */
  function syncChain(tokenId, baseUrl, retryAttempt = 0) {
    const queueKey = String(tokenId);
    const run = async () => {
      if (retryAttempt === 0) clearChainRetry(tokenId);
      const at = new Date(now()).toISOString();
      let result;
      let submittedTxId = null;
      try {
        if (!treasury) {
          result = {
            status: 'queued',
            txId: null,
            confirmedRound: null,
            error: 'The treasury wallet is not set.',
            at,
          };
          await saveChainState(tokenId, result);
          return result;
        }
        const asset = store.state.assets[String(tokenId)];
        if (!asset || !asset.assetId) {
          result = {
            status: 'queued',
            txId: null,
            confirmedRound: null,
            error: 'This pal has no ASA yet.',
            at,
          };
          await saveChainState(tokenId, result);
          return result;
        }
        const base = asset.metadataBase || config.publicBaseUrl || baseUrl;
        if (!base) {
          result = {
            status: 'queued',
            txId: null,
            confirmedRound: null,
            error: 'No public metadata URL is set.',
            at,
          };
          await saveChainState(tokenId, result);
          return result;
        }
        const progress = await entryFor(tokenId);
        const arc69 = collection.arc69ForMint(tokenId, base, {
          xp: progress.xp,
          level: progress.level,
          wins: progress.wins,
          losses: progress.losses,
          streak: progress.streak,
          bestStreak: progress.bestStreak,
        });
        const built = await buildArc69UpdateTxn(algod, {
          address: treasury.address,
          assetId: asset.assetId,
          note: arc69.bytes,
        });
        const signed = algosdk.signTransaction(built.txn, treasury.sk);
        submittedTxId = built.txnId;
        const confirmed = await submitGroupAndConfirm(algod, [signed.blob], built.txnId, ARC69_WAIT_ROUNDS, {
          intervalMs: 2000,
          polls: 6,
        });
        result = {
          status: 'confirmed',
          txId: built.txnId,
          confirmedRound: confirmed.confirmedRound,
          error: null,
          at: new Date(now()).toISOString(),
        };
      } catch (err) {
        if (err instanceof AppError && err.code === 'CONFIRMATION_TIMEOUT') {
          // The transaction was sent. Keep the progress and finish confirming
          // it in the background instead of marking the update as failed.
          const txId = err.extra?.txId || submittedTxId;
          result = {
            status: 'pending',
            txId,
            confirmedRound: null,
            error: null,
            at: new Date(now()).toISOString(),
          };
          await saveChainState(tokenId, result);
          watchPending(tokenId, txId);
          return result;
        }
        if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
          console.warn('[chain] token', tokenId, 'update failed:', err);
        }
        result = {
          status: 'failed',
          txId: submittedTxId,
          confirmedRound: null,
          error: 'The card update did not reach the network.',
          at: new Date(now()).toISOString(),
        };
      }
      await saveChainState(tokenId, result);
      if (result.status === 'confirmed') clearChainRetry(tokenId);
      else if (result.status === 'failed') scheduleChainRetry(tokenId, baseUrl, retryAttempt + 1);
      return result;
    };

    const previous = chainQueues.get(queueKey) || Promise.resolve();
    const queued = previous.then(run, run);
    const tracked = queued.finally(() => {
      if (chainQueues.get(queueKey) === tracked) chainQueues.delete(queueKey);
    });
    chainQueues.set(queueKey, tracked);
    return queued;
  }

  /** Retry a failed NFT note update now, for the Retry update button. */
  async function retryChain({ address, tokenId: rawTokenId, baseUrl }) {
    const tokenId = parseTokenId(rawTokenId);
    const before = await entryFor(tokenId);
    if (before.chain?.status !== 'failed') {
      return { mode: 'real', tokenId, chain: before.chain, progress: before };
    }
    await validateOwnership(tokenId, address);
    const chain = await syncChain(tokenId, baseUrl, 0);
    const progress = await entryFor(tokenId);
    return { mode: 'real', tokenId, chain, progress };
  }

  /** Public status for one card a wallet holds: stats, care and rests. */
  async function cardStatus({ address, tokenId: rawTokenId }) {
    const tokenId = parseTokenId(rawTokenId);
    const owner = String(address || '').trim();
    await validateOwnership(tokenId, owner);
    const token = collection.getToken(tokenId);
    const at = now();
    const data = await store.withLock(async () => {
      ensureProgress();
      ensureCare();
      return {
        progress: publicProgress(tokenId, rawEntry(keyFor(tokenId)), at),
        care: careSummary(store.state.care[keyFor(tokenId)], at, tokenId),
      };
    });
    return {
      mode: 'real',
      tokenId,
      name: token.name,
      pal: token.pal,
      holo: Boolean(token.holo),
      hangout: token.hangout,
      move: token.move,
      progress: data.progress,
      care: data.care,
    };
  }

  /**
   * Cards one wallet really holds on chain, with the saved level. Used for the
   * Discord card picker. The result never includes the wallet address.
   */
  async function walletCards({ address: rawAddress, limit = 25 } = {}) {
    const address = String(rawAddress || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'Paste the Algorand wallet that holds the card.', 'BAD_ADDRESS');
    }
    let assetIds;
    try {
      assetIds = await getAccountAssets(algod, address);
    } catch (err) {
      throw new AppError(
        502,
        `Could not reach the Algorand node: ${friendlyNodeError(err)}`,
        'NODE_UNAVAILABLE'
      );
    }
    const held = new Set((assetIds || []).map(String));
    const max = Math.max(1, Math.min(25, Math.floor(Number(limit) || 25)));
    const at = now();
    return store.withLock(async () => {
      ensureProgress();
      const byAsset = new Map();
      for (const [id, asset] of Object.entries(store.state.assets || {})) {
        if (asset?.assetId !== null && asset?.assetId !== undefined) {
          byAsset.set(String(asset.assetId), Number(id));
        }
      }
      for (const record of store.state.mints?.real || []) {
        if (record?.assetId !== null && record?.assetId !== undefined) {
          byAsset.set(String(record.assetId), Number(record.token));
        }
      }
      const tokenIds = [
        ...new Set(
          [...held]
            .map((assetId) => byAsset.get(assetId))
            .filter((id) => Number.isInteger(id) && id >= 1 && id <= collection.total)
        ),
      ]
        .sort((a, b) => a - b)
        .slice(0, max);
      return tokenIds.map((tokenId) => {
        const token = collection.getToken(tokenId) || {};
        const progress = publicProgress(tokenId, rawEntry(keyFor(tokenId)), at);
        return {
          tokenId,
          name: token.name || '',
          pal: token.pal || '',
          holo: Boolean(token.holo),
          level: progress.level || 1,
          xp: progress.xp || 0,
        };
      });
    });
  }

  /**
   * Top cards by Mastery XP, with the wallet that holds each one on chain now.
   * The sale record is only a fallback when the indexer cannot answer.
   */
  async function leaderboard() {
    const snapshot = await store.withLock(async () => {
      ensureProgress();
      const at = now();
      const adoption = new Map();
      for (const record of store.state.mints?.real || []) {
        const token = Number(record?.token);
        if (!Number.isInteger(token)) continue;
        adoption.set(token, {
          holder: record?.owner ? String(record.owner).trim() : null,
          assetId: record?.assetId ? String(record.assetId) : null,
        });
      }
      const rows = [];
      for (const [key, raw] of Object.entries(store.state.progress || {})) {
        if (key.startsWith('demo:')) continue;
        const tokenId = Number(key);
        if (!Number.isInteger(tokenId) || tokenId < 1 || tokenId > collection.total) continue;
        const token = collection.getToken(tokenId);
        if (!token) continue;
        const progress = publicProgress(tokenId, raw, at);
        if (progress.xp <= 0 && progress.wins <= 0 && progress.bestStreak <= 0) continue;
        const record = adoption.get(tokenId);
        rows.push({
          tokenId,
          pal: token.pal,
          name: token.name,
          holo: Boolean(token.holo),
          xp: progress.xp,
          level: progress.level,
          title: progress.title,
          wins: progress.wins,
          losses: progress.losses,
          bestStreak: progress.bestStreak,
          adoptionHolder: record?.holder || null,
          assetId: record?.assetId || store.state.assets?.[String(tokenId)]?.assetId || null,
        });
      }
      return { at, rows };
    });

    const holderByAsset = new Map();
    if (indexer) {
      const assetIds = [...new Set(snapshot.rows.map((row) => row.assetId).filter(Boolean))];
      await Promise.all(
        assetIds.map(async (assetId) => {
          try {
            holderByAsset.set(assetId, await indexer.getAssetHolder(assetId));
          } catch {
            /* Keep the sale record for this card. */
          }
        })
      );
    }
    const rows = snapshot.rows.map((row) => {
      const onChain = row.assetId ? holderByAsset.get(row.assetId) : null;
      const holder = onChain || row.adoptionHolder || null;
      return {
        tokenId: row.tokenId,
        pal: row.pal,
        name: row.name,
        holo: row.holo,
        xp: row.xp,
        level: row.level,
        title: row.title,
        wins: row.wins,
        losses: row.losses,
        bestStreak: row.bestStreak,
        holder,
      };
    });

    rows.sort(
      (a, b) =>
        b.xp - a.xp || b.wins - a.wins || b.bestStreak - a.bestStreak || a.tokenId - b.tokenId
    );
    const cards = rows.slice(0, LEADERBOARD_CARDS).map((row, index) => ({ rank: index + 1, ...row }));

    const seedByWallet = await store.withLock(() => {
      ensureProgress();
      const map = new Map();
      for (const row of rows) {
        if (row.holder && !map.has(row.holder)) {
          map.set(row.holder, whole(store.state.profiles?.[row.holder]?.seeds));
        }
      }
      return map;
    });

    const wallets = new Map();
    for (const row of rows) {
      if (!row.holder) continue;
      let wallet = wallets.get(row.holder);
      if (!wallet) {
        wallet = {
          address: row.holder,
          cards: 0,
          xp: 0,
          wins: 0,
          losses: 0,
          bestLevel: 1,
          bestStreak: 0,
          seeds: seedByWallet.get(row.holder) || 0,
        };
        wallets.set(row.holder, wallet);
      }
      wallet.cards += 1;
      wallet.xp += row.xp;
      wallet.wins += row.wins;
      wallet.losses += row.losses;
      wallet.bestLevel = Math.max(wallet.bestLevel, row.level);
      wallet.bestStreak = Math.max(wallet.bestStreak, row.bestStreak);
    }
    const topWallets = [...wallets.values()]
      .sort(
        (a, b) =>
          b.xp - a.xp || b.wins - a.wins || b.cards - a.cards || String(a.address || '').localeCompare(String(b.address || ''))
      )
      .slice(0, LEADERBOARD_WALLETS)
      .map((wallet, index) => ({ rank: index + 1, ...wallet }));

    return { mode: 'real', updatedAt: new Date(snapshot.at).toISOString(), cards, wallets: topWallets };
  }

  /** Current on-chain holder for one card, with the sale record as fallback. */
  async function holderForToken(rawTokenId) {
    const tokenId = parseTokenId(rawTokenId);
    const record = await store.withLock(() => {
      const mint = (store.state.mints?.real || []).find((item) => Number(item.token) === tokenId);
      const assetId = mint?.assetId || store.state.assets?.[String(tokenId)]?.assetId || null;
      return {
        owner: mint?.owner ? String(mint.owner).trim() : null,
        assetId: assetId ? String(assetId) : null,
      };
    });
    let holder = record.owner;
    let source = record.owner ? 'record' : 'none';
    if (indexer && record.assetId) {
      try {
        const onChain = await indexer.getAssetHolder(record.assetId);
        if (onChain) {
          holder = onChain;
          source = 'chain';
        }
      } catch {
        /* Keep the sale record holder. */
      }
    }
    return { tokenId, holder, assetId: record.assetId, source };
  }

  async function progressFor(rawAddress = null) {
    const owner = String(rawAddress || '').trim();
    const result = await store.withLock(async () => {
      ensureProgress();
      const at = now();
      const progress = {};
      for (const [key, raw] of Object.entries(store.state.progress)) {
        if (key.startsWith('demo:')) continue;
        const tokenId = Number(key);
        if (!Number.isInteger(tokenId) || tokenId < 1 || tokenId > collection.total) continue;
        const includeRun = Boolean(owner && raw.run?.owner === owner);
        const entry = publicProgress(tokenId, raw, at, includeRun);
        const careRaw = store.state.care?.[keyFor(tokenId)];
        if (careRaw) entry.care = careSummary(careRaw, at, tokenId);
        progress[tokenId] = entry;
      }
      return { mode: 'real', progress };
    });
    // Resume any on-chain update that was still pending when the server
    // restarted or went to sleep.
    for (const entry of Object.values(result.progress)) {
      if (entry.chain?.status === 'pending' && entry.chain.txId) {
        watchPending(entry.tokenId, entry.chain.txId);
      } else if (entry.chain?.status === 'failed') {
        scheduleChainRetry(entry.tokenId, config?.publicBaseUrl || '', 1);
      }
    }
    return result;
  }

  async function addXp({ address, tokenId: rawTokenId, amount: rawAmount, baseUrl }) {
    const tokenId = parseTokenId(rawTokenId);
    const amount = Number(rawAmount);
    if (!Number.isInteger(amount) || amount <= 0 || amount > MAX_XP_PER_REPORT) {
      throw new AppError(
        400,
        `XP must be a whole number from 1 to ${MAX_XP_PER_REPORT}.`,
        'BAD_XP_AMOUNT'
      );
    }
    await validateOwnership(tokenId, address);

    const result = await store.withLock(async () => {
      ensureProgress();
      const key = keyFor(tokenId);
      const at = now();
      const entry = rawEntry(key);
      throwIfResting(
        entry,
        'cooldownUntil',
        at,
        'CARD_COOLDOWN',
        (rest) => `This card gained ${LEVELS_PER_COOLDOWN} levels and is resting for ${rest}.`,
        tokenId,
        { levelsGained: whole(entry.levelsGained) }
      );
      throwIfResting(
        entry,
        'runCooldownUntil',
        at,
        'RUN_COOLDOWN',
        (rest) => `This card is resting for ${rest} after a run ended.`,
        tokenId
      );
      const rawCooldown = whole(entry.cooldownUntil);
      if (rawCooldown > 0 && rawCooldown <= at) {
        entry.levelsGained = 0;
        entry.cooldownUntil = 0;
      }
      const before = publicProgress(tokenId, entry, at);
      const levelsBefore = whole(entry.levelsGained);
      entry.xp = before.xp + amount;
      let accepted = amount;
      if (before.level < MASTERY_MAX && levelsBefore < LEVELS_PER_COOLDOWN) {
        const capLevel = Math.min(MASTERY_MAX, before.level + (LEVELS_PER_COOLDOWN - levelsBefore));
        if (capLevel < MASTERY_MAX) {
          const capXp = MASTERY_XP[capLevel - 1];
          if (entry.xp > capXp) {
            entry.xp = capXp;
            accepted = entry.xp - before.xp;
          }
        }
      }
      entry.updatedAt = new Date(at).toISOString();
      const after = publicProgress(tokenId, entry, at);
      const levelUp = after.level > before.level;
      entry.levelsGained = levelsBefore + Math.max(0, after.level - before.level);
      let cooldownStarted = false;
      if (entry.levelsGained >= LEVELS_PER_COOLDOWN) {
        entry.cooldownUntil = at + holoCooldownMs(LEVEL_COOLDOWN_MS, collection.getToken(tokenId)?.holo);
        cooldownStarted = true;
      }
      if (levelUp) {
        entry.chain = {
          status: 'pending',
          txId: null,
          confirmedRound: null,
          error: null,
          at: new Date(at).toISOString(),
        };
      }
      store.state.progress[key] = entry;
      await store.save();
      return { levelUp, cooldownStarted, accepted };
    });

    let chain = {
      status: 'skipped',
      txId: null,
      confirmedRound: null,
      error: null,
    };
    if (result.levelUp) {
      chain = await syncChain(tokenId, baseUrl);
    }
    const progress = await entryFor(tokenId);
    return {
      mode: 'real',
      tokenId,
      gained: result.accepted,
      levelUp: result.levelUp,
      cooldownStarted: result.cooldownStarted,
      progress,
      chain,
    };
  }

  // ----- interactive AI battles: one action per round, resolved on the server -----
  const BATTLE_TTL_MS = 2 * 60 * 60 * 1000;
  const BATTLE_KEEP_MAX = 300;

  function ensureBattles() {
    if (!store.state.battles || typeof store.state.battles !== 'object') store.state.battles = {};
    if (!store.state.battleWeekly || typeof store.state.battleWeekly !== 'object') store.state.battleWeekly = {};
    if (!store.state.battleDaily || typeof store.state.battleDaily !== 'object') store.state.battleDaily = {};
  }

  function pruneBattles(at) {
    ensureBattles();
    for (const [id, item] of Object.entries(store.state.battles)) {
      const startedAt = Date.parse(item?.startedAt || '') || 0;
      if (at - startedAt > BATTLE_TTL_MS) delete store.state.battles[id];
    }
    const ids = Object.keys(store.state.battles);
    if (ids.length > BATTLE_KEEP_MAX) {
      ids.sort(
        (a, b) =>
          (Date.parse(store.state.battles[a]?.startedAt || '') || 0) -
          (Date.parse(store.state.battles[b]?.startedAt || '') || 0)
      );
      for (const old of ids.slice(0, ids.length - BATTLE_KEEP_MAX)) delete store.state.battles[old];
    }
  }

  function careBadgesFor(tokenId) {
    const raw = store.state.care?.[keyFor(tokenId)] || null;
    const summary = careSummary(raw, now(), tokenId);
    return summary.badges.filter((badge) => badge.earned).map((badge) => badge.label);
  }

  function careBondFor(tokenId) {
    const raw = store.state.care?.[keyFor(tokenId)] || null;
    return whole(raw?.bond);
  }

  function levelForCard(tokenId) {
    return levelForXp(whole(rawEntry(keyFor(tokenId)).xp)).level;
  }

  /** One strong rival for every player each Royal week. */
  function weeklyRivalFor(at) {
    const week = royalWeekInfo(at);
    const digest = crypto
      .createHash('sha256')
      .update(`toke-pals:weekly-rival:${week.key}`)
      .digest();
    const tokenId = 1 + (digest.readUInt32BE(0) % collection.total);
    return { week, tokenId, level: WEEKLY_RIVAL_LEVEL };
  }

  /** Today's puzzle: same 3 rivals, arena and rolls for every player. */
  function dailyPuzzleFor(at) {
    const day = careDayKey(at);
    const base = seededRng(`toke-pals:daily:${day}`);
    let draws = 0;
    const roll = () => {
      draws += 1;
      return base();
    };
    const tokenIds = [];
    while (tokenIds.length < DAILY_PUZZLE_STAGES) {
      const id = 1 + Math.floor(roll() * collection.total);
      if (!tokenIds.includes(id)) tokenIds.push(id);
    }
    const arena = BATTLE_ARENAS[Math.floor(roll() * BATTLE_ARENAS.length)];
    return { day, tokenIds, arena, level: DAILY_PUZZLE_LEVEL, draws };
  }

  /** Pick distinct rival cards that are not in the player's own cards. */
  function enemyPool(targetCount, excludeIds, rngFn) {
    const exclude = new Set((excludeIds || []).map(Number));
    const picked = [];
    let guard = 0;
    while (picked.length < targetCount && guard < 200) {
      guard += 1;
      const pool = [];
      for (let id = 1; id <= collection.total; id += 1) {
        if (!exclude.has(id) && !picked.includes(id)) pool.push(id);
      }
      if (!pool.length) break;
      picked.push(pool[Math.min(pool.length - 1, Math.floor(rngFn() * pool.length))]);
    }
    return picked;
  }

  function publicBattle(record) {
    const players = record.players.map((fighter, index) => ({
      ...publicBattleFighter(fighter, index === record.playerIndex),
      badges: careBadgesFor(fighter.tokenId),
      bond: careBondFor(fighter.tokenId),
    }));
    const enemies = record.enemies.map((fighter, index) => ({
      ...publicBattleFighter(fighter, index === record.enemyIndex),
      badges: [],
      bond: 0,
    }));
    return {
      battleId: record.id,
      mode: record.mode,
      arena: record.arena,
      round: record.round,
      status: record.done ? 'done' : 'active',
      done: Boolean(record.done),
      won: record.won,
      reason: record.reason || null,
      turnNote: record.turnNote || '',
      stagesCleared: record.stagesCleared || 0,
      stage: { index: record.enemyIndex, total: record.enemies.length },
      playerIndex: record.playerIndex,
      enemyIndex: record.enemyIndex,
      players,
      enemies,
      log: record.log,
    };
  }

  async function startBattle({
    address,
    tokenId: rawTokenId,
    tokenIds: rawTokenIds,
    baseUrl,
    mode: rawMode,
    discordUserId = null,
  }) {
    const mode = rawMode === undefined || rawMode === null || rawMode === '' ? 'normal' : String(rawMode);
    if (!BATTLE_MODE_KEYS.includes(mode)) {
      throw new AppError(400, 'Battle mode is not valid.', 'BAD_MODE');
    }
    const owner = String(address || '').trim();
    if (!isValidAddress(owner)) {
      throw new AppError(400, 'Connect a valid Algorand wallet before battling.', 'BAD_ADDRESS');
    }
    let ids;
    if (mode === 'squad') {
      if (!Array.isArray(rawTokenIds)) {
        throw new AppError(400, `Pick ${SQUAD_SIZE} cards for a squad battle.`, 'BAD_SQUAD');
      }
      ids = [];
      for (const item of rawTokenIds) {
        const id = parseTokenId(item);
        if (!ids.includes(id)) ids.push(id);
      }
      if (ids.length !== SQUAD_SIZE) {
        throw new AppError(400, `Pick ${SQUAD_SIZE} different cards for a squad battle.`, 'BAD_SQUAD');
      }
    } else {
      ids = [parseTokenId(rawTokenId)];
    }
    for (const id of ids) await validateOwnership(id, owner);
    const useCooldown = mode !== 'practice' && mode !== 'daily';

    return store.withLock(async () => {
      ensureProgress();
      pruneBattles(now());
      const at = now();
      for (const id of ids) {
        if (useCooldown) {
          throwIfResting(
            rawEntry(keyFor(id)),
            'battleCooldownUntil',
            at,
            'BATTLE_COOLDOWN',
            (rest) => `This card rests for ${rest} before its next battle.`,
            id
          );
        }
      }
      // Starting a new fight drops this wallet's unfinished battles on the
      // same cards. Another wallet cannot hold a valid battle on them.
      for (const [otherId, item] of Object.entries(store.state.battles)) {
        if (!item || item.done || !Array.isArray(item.tokenIds)) continue;
        if (!item.tokenIds.some((tokenId) => ids.includes(tokenId))) continue;
        if (item.address === owner) {
          delete store.state.battles[otherId];
        } else {
          throw new AppError(
            409,
            'This card is already in a battle. Finish it first.',
            'BATTLE_ACTIVE',
            { tokenId: item.tokenIds[0] }
          );
        }
      }

      const week = royalWeekInfo(at);
      const levels = ids.map((id) => levelForCard(id));
      let enemyDefs = [];
      let finalArena = null;
      let rngCount = 0;
      let day = null;
      if (mode === 'daily') {
        const puzzle = dailyPuzzleFor(at);
        day = puzzle.day;
        finalArena = puzzle.arena;
        rngCount = puzzle.draws;
        enemyDefs = puzzle.tokenIds.map((tokenId) => ({
          token: collection.getToken(tokenId),
          level: puzzle.level,
        }));
      } else if (mode === 'weekly') {
        const rival = weeklyRivalFor(at);
        const token = collection.getToken(rival.tokenId);
        finalArena = token.hangout;
        enemyDefs = [{ token, level: rival.level }];
      } else if (mode === 'gauntlet') {
        // Rivals are L-2, L-1 or L, one level below the card on average,
        // so a random arena roll stays fair across three fights in a row.
        const baseLevel = levels[0];
        enemyDefs = enemyPool(GAUNTLET_STAGES, ids, rng).map((tokenId) => {
          const offset = Math.floor(rng() * 3) - 2;
          return {
            token: collection.getToken(tokenId),
            level: Math.max(1, Math.min(MASTERY_MAX, baseLevel + offset)),
          };
        });
      } else if (mode === 'squad') {
        // Each rival scales to the squad card it faces, not only the first
        // pick, so card order cannot change the challenge.
        const baseLevel = levels[0];
        enemyDefs = enemyPool(SQUAD_SIZE, ids, rng).map((tokenId, index) => {
          const offset = Math.floor(rng() * 3) - 1;
          const slotLevel = levels[index] ?? baseLevel;
          return {
            token: collection.getToken(tokenId),
            level: Math.max(1, Math.min(MASTERY_MAX, slotLevel + offset)),
          };
        });
      } else {
        const baseLevel = levels[0];
        const [rivalId] = enemyPool(1, ids, rng);
        const offset = Math.floor(rng() * 3) - 1;
        enemyDefs = [
          {
            token: collection.getToken(rivalId),
            level: Math.max(1, Math.min(MASTERY_MAX, baseLevel + offset)),
          },
        ];
      }
      // Fight, Gauntlet, Squad and Practice pick the arena at random. The
      // player cannot pick it. Cards get the home bonus only when their
      // hangout matches the rolled arena.
      if (!finalArena) {
        const arenaRoll = Math.floor((arenaRng || rng)() * BATTLE_ARENAS.length);
        finalArena = BATTLE_ARENAS[Math.min(BATTLE_ARENAS.length - 1, Math.max(0, arenaRoll))];
      }
      if (!enemyDefs.length) {
        throw new AppError(503, 'No rival card is free right now.', 'NO_RIVAL');
      }

      const record = {
        id: crypto.randomUUID(),
        address: owner,
        discordUserId: discordUserId ? String(discordUserId).trim().slice(0, 64) : null,
        mode,
        arena: finalArena,
        tokenIds: ids,
        players: ids.map((id, index) =>
          createFighter(
            buildBattleFighter(collection.getToken(id), levels[index], { arena: finalArena }),
            'player'
          )
        ),
        playerIndex: 0,
        enemies: enemyDefs.map((item) =>
          createFighter(buildBattleFighter(item.token, item.level, { arena: finalArena }), 'enemy')
        ),
        enemyIndex: 0,
        stagesCleared: 0,
        round: 0,
        log: [],
        done: false,
        won: null,
        reason: null,
        turnNote: '',
        day,
        weekKey: mode === 'weekly' ? week.key : null,
        rngCount,
        startedAt: new Date(at).toISOString(),
        updatedAt: new Date(at).toISOString(),
      };
      record.players[0].entered = true;
      record.enemies[0].entered = true;
      record.turnNote = turnOrderNote(record.players[0], record.enemies[0]);
      store.state.battles[record.id] = record;
      await store.save();
      return publicBattle(record);
    });
  }

  /** Save progress, streak, cooldown, XP and rewards for a finished battle. */
  function settleBattleLocked(record, at) {
    const iso = new Date(at).toISOString();
    const mode = record.mode;
    if (mode === 'practice') return { seedAmount: 0, changedTokenIds: [], xpByToken: {} };
    ensureBattles();
    if (mode === 'daily') {
      const day = record.day;
      store.state.battleDaily[day] ||= {};
      const map = store.state.battleDaily[day];
      const hpLeft = record.players.reduce((sum, f) => sum + Math.max(0, f.hp), 0);
      const hpMax = record.players.reduce((sum, f) => sum + f.maxHp, 0) || 1;
      const hpPct = Math.round((hpLeft / hpMax) * 100);
      const score = Math.max(0, whole(record.stagesCleared) * 100 + hpPct);
      const prev = map[record.address];
      let seedAmount = 0;
      let rewarded = Boolean(prev?.rewarded);
      if (record.won && !rewarded) {
        seedAmount = DAILY_PUZZLE_SEEDS;
        rewarded = true;
      }
      map[record.address] = {
        address: record.address,
        score: Math.max(whole(prev?.score), score),
        lastScore: score,
        bestWon: Boolean(prev?.bestWon || record.won),
        rewarded,
        at: iso,
      };
      return { seedAmount, changedTokenIds: [], xpByToken: {} };
    }
    if (mode === 'weekly') {
      store.state.battleWeekly[record.weekKey] ||= {};
      const map = store.state.battleWeekly[record.weekKey];
      const old = map[record.address] || { wins: 0, bestHpPct: 0 };
      const lead = record.players[0];
      const hpPct = Math.round((Math.max(0, lead.hp) / Math.max(1, lead.maxHp)) * 100);
      map[record.address] = {
        address: record.address,
        wins: whole(old.wins) + (record.won ? 1 : 0),
        bestHpPct: Math.max(whole(old.bestHpPct), record.won ? hpPct : 0),
        lastAt: iso,
      };
    }

    const won = Boolean(record.won);
    const entered = record.players.filter((fighter) => fighter.entered);
    const changedTokenIds = [];
    const xpByToken = {};
    for (const fighter of entered) {
      const tokenId = fighter.tokenId;
      const key = keyFor(tokenId);
      const entry = rawEntry(key);
      const care = careSummary(store.state.care?.[key] || null, at, tokenId);
      const badgeCount = care.badges.filter((badge) => badge.earned).length;
      entry.wins = whole(entry.wins) + (won ? 1 : 0);
      entry.losses = whole(entry.losses) + (won ? 0 : 1);
      entry.streak = won ? whole(entry.streak) + 1 : 0;
      entry.bestStreak = Math.max(whole(entry.bestStreak), entry.streak);
      entry.battleCooldownUntil =
        at +
        Math.round(
          holoCooldownMs(BATTLE_COOLDOWN_MS, collection.getToken(tokenId)?.holo) *
            bondRestFactor(care.bond)
        );
      xpByToken[tokenId] = 0;
      if (won) {
        const xpOffer = battleWinXpForBadges(badgeCount);
        const before = publicProgress(tokenId, entry, at);
        const levelResting = whole(entry.cooldownUntil) > at;
        if (!levelResting && before.xp < MASTERY_XP[MASTERY_MAX - 1]) {
          const levelsBefore = whole(entry.levelsGained);
          entry.xp = before.xp + xpOffer;
          let accepted = xpOffer;
          if (before.level < MASTERY_MAX && levelsBefore < LEVELS_PER_COOLDOWN) {
            const capLevel = Math.min(
              MASTERY_MAX,
              before.level + (LEVELS_PER_COOLDOWN - levelsBefore)
            );
            if (capLevel < MASTERY_MAX) {
              const capXp = MASTERY_XP[capLevel - 1];
              if (entry.xp > capXp) {
                entry.xp = capXp;
                accepted = Math.max(0, entry.xp - before.xp);
              }
            }
          }
          const after = publicProgress(tokenId, entry, at);
          const levelUp = after.level > before.level;
          entry.levelsGained = levelsBefore + Math.max(0, after.level - before.level);
          if (levelUp) {
            entry.chain = {
              status: 'pending',
              txId: null,
              confirmedRound: null,
              error: null,
              at: iso,
            };
          }
          xpByToken[tokenId] = accepted;
        }
      }
      entry.updatedAt = iso;
      if (!entry.chain || entry.chain.status !== 'pending') {
        entry.chain = { status: 'pending', txId: null, confirmedRound: null, error: null, at: iso };
      }
      store.state.progress[key] = entry;
      changedTokenIds.push(tokenId);
    }

    let seedAmount = 0;
    if (mode === 'normal' || mode === 'weekly') {
      if (won) seedAmount = battleWinSeedsForLevel(record.players[0].level);
    } else if (mode === 'gauntlet') {
      const base = battleWinSeedsForLevel(record.players[0].level);
      const cleared = Math.min(GAUNTLET_STAGES, whole(record.stagesCleared));
      for (let i = 0; i < cleared; i += 1) {
        seedAmount += Math.round(base * (GAUNTLET_REWARD_MULT[i] || 1));
      }
    } else if (mode === 'squad') {
      if (won) {
        seedAmount = entered.reduce(
          (sum, fighter) => sum + battleWinSeedsForLevel(fighter.level),
          0
        );
      }
    }
    return { seedAmount, changedTokenIds, xpByToken };
  }

  /** Play one round action (attack, guard or move) in an active battle. */
  async function actBattle({
    address,
    battleId,
    action: rawAction,
    baseUrl,
    discordUserId = null,
  }) {
    const owner = String(address || '').trim();
    const id = String(battleId || '');
    const action = String(rawAction || '');
    if (!['attack', 'guard', 'move'].includes(action)) {
      throw new AppError(400, 'Battle action must be attack, guard or move.', 'BAD_ACTION');
    }
    const outcome = await store.withLock(async () => {
      ensureProgress();
      pruneBattles(now());
      const at = now();
      const record = store.state.battles[id];
      if (!record) {
        throw new AppError(404, 'This battle was not found. Start a new fight.', 'BATTLE_NOT_FOUND');
      }
      if (record.address !== owner) {
        throw new AppError(403, 'This battle belongs to another wallet.', 'NOT_OWNER');
      }
      if (record.discordUserId && record.discordUserId !== String(discordUserId || '').trim()) {
        throw new AppError(403, 'This battle belongs to another player.', 'NOT_OWNER');
      }
      if (record.done) {
        throw new AppError(409, 'This battle is already over.', 'BATTLE_DONE');
      }
      const activePlayer = record.players[record.playerIndex];
      if (action === 'move' && activePlayer.moveUsed) {
        throw new AppError(400, 'The Signature Move is already used in this fight.', 'MOVE_USED');
      }
      const beforeLines = record.log.length;
      const activeEnemy = record.enemies[record.enemyIndex];
      const before = {
        playerHp: Math.max(0, activePlayer.hp),
        enemyHp: Math.max(0, activeEnemy.hp),
        playerTokenId: activePlayer.tokenId,
        enemyTokenId: activeEnemy.tokenId,
      };
      let ended;
      if (record.mode === 'daily') {
        const seed = `toke-pals:daily:${record.day}`;
        const source = seededRngState(seed, whole(record.rngCount));
        ended = resolveRound(record, action, source.rng);
        record.rngCount = whole(record.rngCount) + source.drawn();
      } else {
        ended = resolveRound(record, action, rng);
      }
      record.updatedAt = new Date(at).toISOString();
      let final = null;
      if (ended || record.done) {
        record.done = true;
        record.status = 'done';
        final = settleBattleLocked(record, at);
      }
      store.state.battles[record.id] = record;
      await store.save();
      return { record, final, before, lines: record.log.slice(beforeLines) };
    });

    const { record, final, before, lines } = outcome;
    let extras = {};
    if (final) {
      let seedReward = { amount: 0, balance: null, error: null };
      if (final.seedAmount > 0) {
        // One award can be at most 500 seeds, so a big gauntlet pays in parts.
        const chunkSize = 500;
        let left = final.seedAmount;
        let awarded = 0;
        let balance = null;
        try {
          if (!seeds) throw new Error('Seed rewards are not set up.');
          while (left > 0) {
            const chunk = Math.min(chunkSize, left);
            const profile = await seeds.awardSeeds(owner, chunk);
            awarded += chunk;
            left -= chunk;
            balance = profile.seeds;
          }
          seedReward = { amount: awarded, balance, error: null };
        } catch (err) {
          seedReward = {
            amount: awarded,
            balance,
            error: err instanceof AppError ? err.message : friendlyNodeError(err),
          };
        }
      }
      const chains = {};
      const progresses = {};
      for (const tokenId of final.changedTokenIds) {
        chains[tokenId] = await syncChain(tokenId, baseUrl);
        progresses[tokenId] = await entryFor(tokenId);
      }
      const leadId = record.tokenIds[0];
      extras = {
        seedReward,
        chain: chains[leadId] || null,
        chains,
        progress: progresses[leadId] || null,
        progresses,
        xp: final.xpByToken || {},
        totalXp: Object.values(final.xpByToken || {}).reduce(
          (sum, value) => sum + (Number(value) || 0),
          0
        ),
      };
    }
    return { ...publicBattle(record), action, before, lines, ...extras };
  }

  /** True only for the Discord user who started an active Discord battle. */
  function canActInDiscord({ battleId, discordUserId }) {
    const id = String(battleId || '');
    const userId = String(discordUserId || '').trim();
    const record = store.state.battles?.[id];
    return Boolean(
      record && !record.done && record.discordUserId && userId && record.discordUserId === userId
    );
  }

  /** Play one Discord button action. Other Discord users cannot use the battle. */
  async function actDiscordBattle({ battleId, action, discordUserId, baseUrl }) {
    const id = String(battleId || '');
    const userId = String(discordUserId || '').trim();
    if (!userId) {
      throw new AppError(400, 'Discord user is missing.', 'BAD_DISCORD_USER');
    }
    const info = await store.withLock(() => {
      const item = store.state.battles?.[id];
      if (!item) return { found: false };
      return { found: true, address: item.address, discordUserId: item.discordUserId || null };
    });
    if (!info.found) {
      throw new AppError(404, 'This battle was not found. Start a new fight.', 'BATTLE_NOT_FOUND');
    }
    if (info.discordUserId !== userId) {
      throw new AppError(403, 'This battle belongs to another player.', 'NOT_OWNER');
    }
    return actBattle({ address: info.address, battleId: id, action, baseUrl, discordUserId: userId });
  }

  /** Single-card quick fight, played to the end with Attack each round. */
  async function fight({ address, tokenId: rawTokenId, baseUrl, mode: rawMode, arena: rawArena }) {
    const wanted = String(rawMode || '');
    const mode = BATTLE_MODE_KEYS.includes(wanted) ? wanted : 'normal';
    const started = await startBattle({
      address,
      tokenId: rawTokenId,
      mode,
      arena: rawArena,
      baseUrl,
    });
    let last = started;
    let guard = 0;
    while (!last.done && guard < 60) {
      guard += 1;
      last = await actBattle({
        address,
        battleId: started.battleId,
        action: 'attack',
        baseUrl,
      });
    }
    const lead = last.players[0];
    const enemy = last.enemies[0];
    return {
      battleId: started.battleId,
      mode: 'real',
      won: Boolean(last.won),
      enemyLevel: enemy.level,
      player: lead,
      enemy,
      finalHp: { player: lead.hp, enemy: enemy.hp },
      log: last.log,
      progress: last.progress,
      seedReward: last.seedReward,
      chain: last.chain,
    };
  }

  /** This week's rival and the win table. */
  async function weeklyState({ address: rawAddress } = {}) {
    const at = now();
    const rival = weeklyRivalFor(at);
    const token = collection.getToken(rival.tokenId);
    const arena = token.hangout;
    const map = store.state.battleWeekly?.[rival.week.key] || {};
    const top = Object.values(map)
      .sort(
        (a, b) =>
          whole(b.wins) - whole(a.wins) ||
          whole(b.bestHpPct) - whole(a.bestHpPct) ||
          String(a.address).localeCompare(String(b.address))
      )
      .slice(0, 10)
      .map((row, index) => ({
        rank: index + 1,
        wins: whole(row.wins),
        bestHpPct: whole(row.bestHpPct),
        address: row.address,
      }));
    const owner = String(rawAddress || '').trim();
    const mine = owner && map[owner]
      ? { wins: whole(map[owner].wins), bestHpPct: whole(map[owner].bestHpPct) }
      : { wins: 0, bestHpPct: 0 };
    return {
      week: { key: rival.week.key, lockAt: new Date(rival.week.lockAt).toISOString() },
      arena,
      rival: publicFighter(buildBattleFighter(token, rival.level, { arena })),
      mine,
      top,
    };
  }

  /** Today's puzzle: fighters, arena and the score table. */
  async function dailyState({ address: rawAddress } = {}) {
    const at = now();
    const puzzle = dailyPuzzleFor(at);
    const rivals = puzzle.tokenIds.map((tokenId) =>
      publicFighter(
        buildBattleFighter(collection.getToken(tokenId), puzzle.level, { arena: puzzle.arena })
      )
    );
    const map = store.state.battleDaily?.[puzzle.day] || {};
    const top = Object.values(map)
      .sort(
        (a, b) =>
          whole(b.score) - whole(a.score) || String(a.address).localeCompare(String(b.address))
      )
      .slice(0, 10)
      .map((row, index) => ({
        rank: index + 1,
        score: whole(row.score),
        won: Boolean(row.bestWon),
        address: row.address,
      }));
    const owner = String(rawAddress || '').trim();
    const mine = owner && map[owner]
      ? {
          score: whole(map[owner].score),
          rewarded: Boolean(map[owner].rewarded),
          bestWon: Boolean(map[owner].bestWon),
        }
      : { score: 0, rewarded: false, bestWon: false };
    return {
      day: puzzle.day,
      arena: puzzle.arena,
      level: puzzle.level,
      rivals,
      reward: DAILY_PUZZLE_SEEDS,
      mine,
      top,
    };
  }

  async function saveRun({ address, tokenId: rawTokenId, run: rawRun }) {
    const tokenId = parseTokenId(rawTokenId);
    const incoming = cleanRun(rawRun);
    if (!incoming) throw new AppError(400, 'Run state is not valid.', 'BAD_RUN');
    await validateOwnership(tokenId, address);
    const owner = ownerForRun(address);
    const incomingRunId = rawRun && typeof rawRun.runId === 'string'
      ? rawRun.runId.trim().slice(0, RUN_ID_MAX)
      : '';

    return store.withLock(async () => {
      ensureProgress();
      const key = keyFor(tokenId);
      const at = now();
      const iso = new Date(at).toISOString();
      const entry = rawEntry(key);
      const existing = entry.run && typeof entry.run === 'object' && entry.run.owner === owner
        ? entry.run
        : null;
      if (existing) {
        const existingLives = whole(existing.lives);
        const existingHole = whole(existing.hole);
        const sameRun = Boolean(incomingRunId) && incomingRunId === existing.runId;
        const livesGrew = incoming.lives > existingLives;
        const stageFell = incoming.hole < existingHole;
        const stageJumped = incoming.hole > existingHole + 1;
        if (!sameRun || livesGrew || stageFell || stageJumped) {
          // A live run cannot be replaced, refilled, rolled back or jumped ahead.
          return {
            mode: 'real',
            tokenId,
            stale: true,
            run: publicRun(existing),
            progress: publicProgress(tokenId, entry, at, true),
          };
        }
      } else {
        // A new run starts fresh, with all lives, and only while the card is
        // not resting.
        if (incoming.hole !== 0 || incoming.lives !== STICKER_FLING_LIVES) {
          throw new AppError(
            400,
            `A new run must start at stage 1 with ${STICKER_FLING_LIVES} lives.`,
            'BAD_RUN_START'
          );
        }
        throwIfResting(
          entry,
          'cooldownUntil',
          at,
          'CARD_COOLDOWN',
          (rest) => `This card gained ${LEVELS_PER_COOLDOWN} levels and is resting for ${rest}.`,
          tokenId,
          { levelsGained: whole(entry.levelsGained) }
        );
        throwIfResting(
          entry,
          'runCooldownUntil',
          at,
          'RUN_COOLDOWN',
          (rest) => `This card is resting for ${rest} after a run ended.`,
          tokenId
        );
      }

      const runId = existing ? existing.runId : incomingRunId || crypto.randomUUID();
      const stored = {
        ...incoming,
        runId,
        owner,
        startedAt: existing?.startedAt || iso,
        updatedAt: iso,
      };
      entry.run = stored;
      store.state.progress[key] = entry;
      await store.save();
      return {
        mode: 'real',
        tokenId,
        stale: false,
        run: publicRun(stored),
        progress: publicProgress(tokenId, entry, at, true),
      };
    });
  }

  async function reportRunLost({ address, tokenId: rawTokenId }) {
    const tokenId = parseTokenId(rawTokenId);
    await validateOwnership(tokenId, address);
    const owner = ownerForRun(address);

    const runCooldownUntil = await store.withLock(async () => {
      ensureProgress();
      const key = keyFor(tokenId);
      const at = now();
      const entry = rawEntry(key);
      const hasRun = Boolean(
        entry.run && typeof entry.run === 'object' && entry.run.owner === owner
      );
      if (!hasRun) {
        throwIfResting(
          entry,
          'runCooldownUntil',
          at,
          'RUN_COOLDOWN',
          (rest) => `This card is resting for ${rest} after a run ended.`,
          tokenId
        );
      }
      delete entry.run;
      // A restored run still gives the card a full rest from the moment it ends.
      const restUntil = at + holoCooldownMs(LEVEL_COOLDOWN_MS, collection.getToken(tokenId)?.holo);
      entry.runCooldownUntil = Math.max(whole(entry.runCooldownUntil), restUntil);
      entry.updatedAt = new Date(at).toISOString();
      store.state.progress[key] = entry;
      await store.save();
      return entry.runCooldownUntil;
    });

    const progress = await entryFor(tokenId);
    return {
      mode: 'real',
      tokenId,
      runCooldownUntil: new Date(runCooldownUntil).toISOString(),
      progress,
    };
  }

  /**
   * Care for one owned card: Poke, Treat or Pet. Saves bond toward the daily
   * cap, gives the small once-a-day seed and XP reward, and unlocks the Care
   * Pal badge when a card has had all three actions. Rewards never start or
   * extend a rest, and never change battle power.
   */
  async function care({ address, tokenId: rawTokenId, action: rawAction, baseUrl }) {
    const tokenId = parseTokenId(rawTokenId);
    const action = String(rawAction || '').trim();
    if (!CARE_ACTIONS.includes(action)) {
      throw new AppError(400, 'Care action must be poke, treat or pet.', 'BAD_CARE_ACTION');
    }
    await validateOwnership(tokenId, address);
    const owner = String(address || '').trim();

    const result = await store.withLock(async () => {
      ensureProgress();
      ensureCare();
      const at = now();
      const iso = new Date(at).toISOString();
      const day = careDayKey(at);
      const care = careRecord(tokenId);
      if (care.day !== day) {
        care.day = day;
        care.dayPoints = 0;
        care.dayActions = {};
        care.daySeeds = 0;
        care.dayXp = 0;
      }
      const cooldownUntil = whole(care.cooldownUntil);
      if (cooldownUntil > at) {
        const remaining = cooldownUntil - at;
        throw new AppError(
          429,
          `Too fast! Wait ${careRestLabel(remaining)} before caring for this pal again.`,
          'CARE_COOLDOWN',
          { retryAfterSeconds: Math.ceil(remaining / 1000), cooldownUntil }
        );
      }
      const pointsBefore = whole(care.dayPoints);
      const firstToday = !care.dayActions[action];
      const bonusOffer = firstToday ? CARE_BOND_BONUS[action] : 0;
      const bondLeft = Math.max(0, CARE_DAILY_BOND_CAP - whole(care.dayPoints));
      const bondGained = Math.min(CARE_BOND[action] + bonusOffer, bondLeft);
      const bonusBond = Math.min(bonusOffer, bondGained);
      care.dayPoints = whole(care.dayPoints) + bondGained;
      care.bond = whole(care.bond) + bondGained;
      care.dayActions[action] = true;
      care.used[action] = true;

      let badgeUnlocked = false;
      if (!care.badges.care && CARE_ACTIONS.every((name) => care.used[name])) {
        care.badges.care = { at: iso };
        badgeUnlocked = true;
      }

      const seedsOffer = firstToday ? CARE_DAILY_SEEDS[action] : 0;
      const xpOffer = firstToday ? CARE_DAILY_XP[action] : 0;
      let xpAwarded = 0;
      let levelUp = false;

      const key = keyFor(tokenId);
      const entry = rawEntry(key);
      const resting = whole(entry.cooldownUntil) > at;
      const before = publicProgress(tokenId, entry, at);
      if (xpOffer > 0 && !resting && before.xp < MASTERY_XP[MASTERY_MAX - 1]) {
        const levelsBefore = whole(entry.levelsGained);
        entry.xp = before.xp + xpOffer;
        let accepted = xpOffer;
        if (before.level < MASTERY_MAX && levelsBefore < LEVELS_PER_COOLDOWN) {
          const capLevel = Math.min(MASTERY_MAX, before.level + (LEVELS_PER_COOLDOWN - levelsBefore));
          if (capLevel < MASTERY_MAX) {
            const capXp = MASTERY_XP[capLevel - 1];
            if (entry.xp > capXp) {
              entry.xp = capXp;
              accepted = Math.max(0, entry.xp - before.xp);
            }
          }
        }
        const after = publicProgress(tokenId, entry, at);
        levelUp = after.level > before.level;
        entry.levelsGained = levelsBefore + Math.max(0, after.level - before.level);
        if (levelUp) {
          entry.chain = {
            status: 'pending',
            txId: null,
            confirmedRound: null,
            error: null,
            at: iso,
          };
        }
        xpAwarded = accepted;
        entry.updatedAt = iso;
        store.state.progress[key] = entry;
      } else {
        store.state.progress[key] = entry;
      }

      // Seeds are credited in the same ledger save as the care state, so a
      // saved care press always pays its daily seeds. The prize id stays
      // idempotent per wallet, card, UTC day and action.
      let seedsAwarded = 0;
      let seedsBalance = null;
      if (seeds) {
        store.state.profiles ||= {};
        store.state.seedAwards ||= {};
        let profile = store.state.profiles[owner];
        if (!profile || typeof profile !== 'object') {
          profile = { seeds: 0, claims: [] };
          store.state.profiles[owner] = profile;
        }
        profile.seeds = Math.max(0, Math.floor(Number(profile.seeds) || 0));
        if (!Array.isArray(profile.claims)) profile.claims = [];
        const prizeId = `care:${owner}:${tokenId}:${day}:${action}`;
        if (seedsOffer > 0 && !store.state.seedAwards[prizeId]) {
          profile.seeds += seedsOffer;
          store.state.seedAwards[prizeId] = {
            prizeId,
            address: owner,
            amount: seedsOffer,
            at: iso,
          };
          seedsAwarded = seedsOffer;
        }
        seedsBalance = profile.seeds;
      }

      care.cooldownUntil = at + CARE_COOLDOWN_MS;
      care.daySeeds = whole(care.daySeeds) + seedsAwarded;
      care.dayXp = whole(care.dayXp) + xpAwarded;
      care.updatedAt = iso;
      if (notifier && pointsBefore < CARE_DAILY_BOND_CAP && whole(care.dayPoints) >= CARE_DAILY_BOND_CAP) {
        notifier.bondCap(store.state, {
          token: collection.getToken(tokenId),
          tokenId,
          bond: whole(care.bond),
          dayCap: CARE_DAILY_BOND_CAP,
          day,
        });
      }
      await store.save();
      if (notifier) notifier.flush();

      return {
        at,
        day,
        iso,
        seedsAwarded,
        seedsBalance,
        xpAwarded,
        bondGained,
        bonusBond,
        badgeUnlocked,
        levelUp,
        cooldownUntil: care.cooldownUntil,
        progress: publicProgress(tokenId, entry, at),
      };
    });

    let chain = null;
    if (result.levelUp) {
      chain = await syncChain(tokenId, baseUrl);
    }

    const care = await store.withLock(() => {
      ensureCare();
      return careSummary(store.state.care[keyFor(tokenId)], now(), tokenId);
    });
    const progress = { ...result.progress, care };

    return {
      mode: 'real',
      tokenId,
      action,
      care,
      progress,
      gained: {
        bond: result.bondGained,
        bonusBond: result.bonusBond,
        seeds: result.seedsAwarded,
        xp: result.xpAwarded,
      },
      badgeUnlocked: result.badgeUnlocked,
      levelUp: result.levelUp,
      seedsBalance: result.seedsBalance,
      seedError: null,
      chain,
    };
  }

  /**
   * Pod care for a card still in the box: any visitor can give it a small
   * bond, XP and seed head start before someone adopts it. Pod Treat seeds are
   * saved on the card, not paid to a wallet, and wait for the first owner at
   * adoption. One press per visitor per card per day, a 3-minute cooldown, and
   * lifetime pod caps of 30 bond, 12 XP and 15 seeds. Three different visitors
   * earn Pod Raised.
   */
  async function podCare({ tokenId: rawTokenId, action: rawAction, visitor: rawVisitor }) {
    const tokenId = parseTokenId(rawTokenId);
    const action = String(rawAction || '').trim();
    if (!CARE_ACTIONS.includes(action)) {
      throw new AppError(400, 'Care action must be poke, treat or pet.', 'BAD_CARE_ACTION');
    }
    const visitor = String(rawVisitor || '').trim();
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(visitor)) {
      throw new AppError(400, 'Pod care needs a valid visitor id.', 'BAD_VISITOR');
    }
    const visitorHash = crypto.createHash('sha256').update(visitor).digest('hex').slice(0, 16);

    const result = await store.withLock(async () => {
      ensureProgress();
      ensureCare();
      const at = now();
      const iso = new Date(at).toISOString();
      const day = careDayKey(at);
      if (isAdoptedCard(tokenId)) {
        throw new AppError(
          409,
          'This pal already has a home. Only its owner can care for it now.',
          'POD_CARD_OWNED'
        );
      }
      const care = careRecord(tokenId);
      if (care.day !== day) {
        care.day = day;
        care.dayPoints = 0;
        care.dayActions = {};
        care.daySeeds = 0;
        care.dayXp = 0;
      }
      const cooldownUntil = whole(care.cooldownUntil);
      if (cooldownUntil > at) {
        const remaining = cooldownUntil - at;
        throw new AppError(
          429,
          `Too fast! Wait ${careRestLabel(remaining)} before caring for this pal again.`,
          'CARE_COOLDOWN',
          { retryAfterSeconds: Math.ceil(remaining / 1000), cooldownUntil }
        );
      }
      const pod = care.pod;
      // Drop yesterday's visitor list so the map stays small.
      for (const [key, seenDay] of Object.entries(pod.visitors)) {
        if (seenDay !== day) delete pod.visitors[key];
      }
      if (pod.visitors[visitorHash] === day) {
        throw new AppError(
          429,
          'You already cared for this pal today. Come back tomorrow.',
          'POD_CARE_DAILY'
        );
      }

      const podBondLeft = Math.max(0, CARE_POD_BOND_CAP - whole(pod.bond));
      const podXpLeft = Math.max(0, CARE_POD_XP_CAP - whole(pod.xp));
      const podSeedsLeft = Math.max(0, CARE_POD_SEEDS_CAP - whole(pod.seeds));
      const podSeedsBefore = whole(pod.seeds);
      const dayLeft = Math.max(0, CARE_DAILY_BOND_CAP - whole(care.dayPoints));
      const bondGained = Math.min(CARE_BOND[action], podBondLeft, dayLeft);
      const xpOffer = action === 'poke' ? Math.min(CARE_DAILY_XP.poke, podXpLeft) : 0;
      const seedsBanked = action === 'treat' ? Math.min(CARE_DAILY_SEEDS.treat, podSeedsLeft) : 0;

      care.dayPoints = whole(care.dayPoints) + bondGained;
      care.bond = whole(care.bond) + bondGained;
      pod.bond = whole(pod.bond) + bondGained;
      pod.seeds = whole(pod.seeds) + seedsBanked;

      let xpAwarded = 0;
      const key = keyFor(tokenId);
      const entry = rawEntry(key);
      const resting = whole(entry.cooldownUntil) > at;
      const before = publicProgress(tokenId, entry, at);
      if (xpOffer > 0 && !resting && before.xp < MASTERY_XP[MASTERY_MAX - 1]) {
        entry.xp = before.xp + xpOffer;
        const after = publicProgress(tokenId, entry, at);
        xpAwarded = Math.max(0, after.xp - before.xp);
        pod.xp = whole(pod.xp) + xpAwarded;
        entry.updatedAt = iso;
      }
      store.state.progress[key] = entry;

      pod.visitors[visitorHash] = day;
      if (!pod.supported[visitorHash]) {
        pod.supported[visitorHash] = day;
        const supportedKeys = Object.keys(pod.supported);
        if (supportedKeys.length > 200) {
          for (const oldKey of supportedKeys.slice(0, supportedKeys.length - 200)) {
            delete pod.supported[oldKey];
          }
        }
      }
      let badgeUnlocked = false;
      if (!care.badges.pod && Object.keys(pod.supported).length >= CARE_POD_BADGE_SUPPORTERS) {
        care.badges.pod = { at: iso };
        badgeUnlocked = true;
      }

      care.cooldownUntil = at + CARE_COOLDOWN_MS;
      care.daySeeds = whole(care.daySeeds) + seedsBanked;
      care.dayXp = whole(care.dayXp) + xpAwarded;
      care.updatedAt = iso;
      if (notifier && podSeedsBefore < CARE_POD_SEEDS_CAP && whole(pod.seeds) >= CARE_POD_SEEDS_CAP) {
        notifier.podSeeds(store.state, {
          token: collection.getToken(tokenId),
          tokenId,
          seeds: whole(pod.seeds),
        });
      }
      await store.save();
      if (notifier) notifier.flush();

      return {
        xpAwarded,
        bondGained,
        seedsBanked,
        badgeUnlocked,
        progress: publicProgress(tokenId, entry, at),
      };
    });

    const care = await store.withLock(() => {
      ensureCare();
      return careSummary(store.state.care[keyFor(tokenId)], now(), tokenId);
    });
    const progress = { ...result.progress, care };

    return {
      mode: 'real',
      tokenId,
      action,
      care,
      progress,
      gained: { bond: result.bondGained, bonusBond: 0, seeds: result.seedsBanked, xp: result.xpAwarded },
      seedsBanked: result.seedsBanked,
      badgeUnlocked: result.badgeUnlocked,
      levelUp: false,
      seedError: null,
      chain: null,
    };
  }

  // ----- Weekly Battle Royal -----
  let royalRun = null;

  function ensureRoyal() {
    store.state.royal ||= {};
    store.state.royal.weeks ||= {};
  }

  async function royalWeekSnapshot(weekKey) {
    return store.withLock(async () => {
      ensureRoyal();
      const week = store.state.royal.weeks[weekKey];
      if (!week || week.result) return null;
      const entries = Object.values(week.entries || {}).map((entry) => ({ ...entry }));
      const levels = {};
      for (const entry of entries) {
        const xp = whole(store.state.progress?.[String(entry.tokenId)]?.xp);
        levels[entry.address] = levelForXp(xp).level;
      }
      return {
        week: { weekKey, startAt: whole(week.startAt), lockAt: whole(week.lockAt) },
        entries,
        levels,
      };
    });
  }

  /** Drop entries whose wallet no longer holds its chosen card on chain. */
  async function filterRoyalEntries(entries) {
    const eligible = [];
    const assets = store.state.assets || {};
    for (let i = 0; i < entries.length; i += 8) {
      const chunk = entries.slice(i, i + 8);
      const checked = await Promise.all(
        chunk.map(async (entry) => {
          const tokenId = Number(entry.tokenId);
          const token = Number.isInteger(tokenId) ? collection.getToken(tokenId) : null;
          const asset = assets[String(entry.tokenId)];
          if (!token || !asset?.assetId) return null;
          const held = await getAccountAssetBalance(algod, entry.address, asset.assetId);
          return held.optedIn && held.amount >= 1n ? entry : null;
        })
      );
      for (const entry of checked) if (entry) eligible.push(entry);
    }
    return eligible;
  }

  async function finalizeOneRoyalWeek(weekKey) {
    const snapshot = await royalWeekSnapshot(weekKey);
    if (!snapshot) return false;
    const eligible = await filterRoyalEntries(snapshot.entries);
    let result;
    if (eligible.length < ROYAL_MIN_ENTRIES) {
      result = {
        weekKey,
        resolvedAt: new Date(now()).toISOString(),
        entryCount: eligible.length,
        void: true,
        reason: eligible.length === 0 ? 'NO_ENTRIES' : 'NOT_ENOUGH_ENTRIES',
        roundsPlayed: 0,
        standings: [],
        payouts: [],
      };
    } else {
      const fighters = eligible
        .map((entry) => {
          const token = collection.getToken(Number(entry.tokenId));
          return {
            ...buildBattleFighter(token, snapshot.levels[entry.address] || 1),
            address: entry.address,
          };
        })
        .sort((a, b) => a.tokenId - b.tokenId || String(a.address).localeCompare(String(b.address)));
      const rng = typeof royalRng === 'function' ? royalRng(weekKey) : royalRngFor(weekKey);
      const { standings, roundsPlayed } = simulateRoyal(fighters, rng);
      const payouts = [];
      const topStandings = standings.slice(0, 10).map((row) => {
        const prize = row.place <= ROYAL_PRIZES.length ? ROYAL_PRIZES[row.place - 1] : 0;
        if (prize > 0) {
          payouts.push({
            place: row.place,
            address: row.address,
            amount: prize,
            prizeId: `${weekKey}:${row.place}:${row.address}`,
            paid: false,
            paidAt: null,
            error: null,
          });
        }
        return {
          place: row.place,
          address: row.address,
          tokenId: row.tokenId,
          pal: row.pal,
          name: row.name,
          level: row.level,
          prize,
          hpLeftPct: row.hpLeftPct,
          damageDealt: row.damageDealt,
          roundsSurvived: row.roundsSurvived,
        };
      });
      result = {
        weekKey,
        resolvedAt: new Date(now()).toISOString(),
        entryCount: eligible.length,
        void: false,
        reason: null,
        roundsPlayed,
        standings: topStandings,
        payouts,
      };
    }

    await store.withLock(async () => {
      ensureRoyal();
      const week = store.state.royal.weeks[weekKey];
      if (!week || week.result) return;
      week.result = result;
      week.entries = {};
      week.resolvedAt = result.resolvedAt;
      week.startAt = snapshot.week.startAt;
      week.lockAt = snapshot.week.lockAt;
      const resolvedKeys = Object.keys(store.state.royal.weeks)
        .filter((key) => store.state.royal.weeks[key]?.result)
        .sort();
      while (resolvedKeys.length > 52) delete store.state.royal.weeks[resolvedKeys.shift()];
      if (notifier && !result.void) notifier.royalWinner(store.state, { weekKey, result });
      await store.save();
    });
    if (notifier) notifier.flush();
    return true;
  }

  /** Pay any unpaid Royal prizes. Each prize id pays only once. */
  async function settleRoyalPayouts() {
    const pending = await store.withLock(() => {
      ensureRoyal();
      const list = [];
      for (const [weekKey, week] of Object.entries(store.state.royal.weeks)) {
        const payouts = Array.isArray(week?.result?.payouts) ? week.result.payouts : [];
        payouts.forEach((payout, index) => {
          if (!payout.paid) {
            list.push({
              weekKey,
              index,
              address: payout.address,
              amount: payout.amount,
              prizeId: payout.prizeId,
            });
          }
        });
      }
      return list;
    });
    if (!pending.length) return;
    if (!seeds) {
      await store.withLock(async () => {
        ensureRoyal();
        for (const item of pending) {
          const payout = store.state.royal.weeks?.[item.weekKey]?.result?.payouts?.[item.index];
          if (payout && !payout.paid) payout.error = 'Seed payouts are not set up.';
        }
        await store.save();
      }).catch(() => {});
      return;
    }
    for (const item of pending) {
      try {
        await seeds.awardPrize(item.address, item.amount, item.prizeId);
        await store.withLock(async () => {
          const payout = store.state.royal?.weeks?.[item.weekKey]?.result?.payouts?.[item.index];
          if (payout && !payout.paid) {
            payout.paid = true;
            payout.paidAt = new Date(now()).toISOString();
            payout.error = null;
            await store.save();
          }
        });
      } catch (err) {
        await store.withLock(async () => {
          ensureRoyal();
          const payout = store.state.royal.weeks?.[item.weekKey]?.result?.payouts?.[item.index];
          if (payout && !payout.paid) {
            payout.error = err instanceof AppError ? err.message : 'Prize payment is waiting to retry.';
            await store.save();
          }
        }).catch(() => {});
      }
    }
  }

  /** Finish every locked week and retry any unpaid prizes. Safe to call often. */
  async function finalizeRoyal() {
    if (royalRun) return royalRun;
    const run = async () => {
      const at = now();
      let due = [];
      await store.withLock(() => {
        ensureRoyal();
        due = Object.entries(store.state.royal.weeks)
          .filter(
            ([, week]) =>
              week &&
              !week.result &&
              week.entries &&
              Object.keys(week.entries).length > 0 &&
              whole(week.lockAt) > 0 &&
              whole(week.lockAt) <= at
          )
          .map(([weekKey]) => weekKey)
          .sort();
        return undefined;
      });
      for (const weekKey of due) {
        try {
          await finalizeOneRoyalWeek(weekKey);
        } catch (err) {
          if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
            console.warn('[royal] week', weekKey, 'finalize failed:', err?.message || err);
          }
        }
      }
      await settleRoyalPayouts();
    };
    royalRun = run().finally(() => {
      royalRun = null;
    });
    return royalRun;
  }

  function publicRoyalHistory() {
    return Object.values(store.state.royal?.weeks || {})
      .filter((week) => week?.result)
      .sort((a, b) => whole(b.startAt) - whole(a.startAt))
      .slice(0, 8)
      .map((week) => ({
        weekKey: week.weekKey || '',
        startAt: new Date(whole(week.startAt)).toISOString(),
        lockAt: new Date(whole(week.lockAt)).toISOString(),
        resolvedAt: week.result.resolvedAt || null,
        entryCount: whole(week.result.entryCount),
        void: Boolean(week.result.void),
        reason: week.result.reason || null,
        roundsPlayed: whole(week.result.roundsPlayed),
        standings: (week.result.standings || []).map((row) => ({
          place: whole(row.place),
          address: row.address,
          tokenId: whole(row.tokenId),
          pal: row.pal,
          name: row.name,
          level: whole(row.level, 1),
          prize: whole(row.prize),
          hpLeftPct: whole(row.hpLeftPct),
          damageDealt: whole(row.damageDealt),
          roundsSurvived: whole(row.roundsSurvived),
        })),
        payouts: (week.result.payouts || []).map((payout) => ({
          place: whole(payout.place),
          address: payout.address,
          amount: whole(payout.amount),
          paid: Boolean(payout.paid),
          paidAt: payout.paidAt || null,
        })),
      }));
  }

  function royalLockedError() {
    return new AppError(
      409,
      "This week's Royal is locked. Entries open again on Tuesday at 22:20 UTC.",
      'ROYAL_LOCKED'
    );
  }

  /**
   * Build the free 0 ALGO message a wallet signs to enter the Royal or switch
   * its card. The signature proves the caller owns the wallet address.
   */
  async function prepareRoyalEntry({ address: rawAddress, tokenId: rawTokenId }) {
    const owner = String(rawAddress || '').trim();
    if (!isValidAddress(owner)) {
      throw new AppError(400, 'Connect a valid Algorand wallet to enter the Royal.', 'BAD_ADDRESS');
    }
    const tokenId = parseTokenId(rawTokenId);
    if (!collection.getToken(tokenId)) {
      throw new AppError(400, 'That Toke Pal card does not exist.', 'BAD_TOKEN');
    }
    const info = royalWeekInfo(now());
    if (!info.open) throw royalLockedError();
    const issuedAt = now();
    // Wallets such as Pera only show a live transaction. Use the node's
    // current round and genesis hash, not fixed rounds that are already past.
    let params;
    try {
      params = await algod.getTransactionParams().do();
    } catch (err) {
      throw new AppError(
        502,
        `Could not prepare the Royal entry on the Algorand node: ${friendlyNodeError(err)}`,
        'NODE_UNAVAILABLE'
      );
    }
    const txn = algosdk.makePaymentTxnWithSuggestedParamsFromObject({
      sender: owner,
      receiver: owner,
      amount: 0,
      note: new TextEncoder().encode(royalAuthNote({ weekKey: info.key, tokenId, issuedAt })),
      suggestedParams: { ...params, fee: 1000n, flatFee: true },
    });
    return {
      action: 'royal-entry',
      weekKey: info.key,
      tokenId,
      txnId: txn.txID(),
      txns: [Buffer.from(algosdk.encodeUnsignedTransaction(txn)).toString('base64')],
      signerIndexes: [0],
      network: network?.key || 'testnet',
      expiresAt: issuedAt + ROYAL_AUTH_TTL_MS,
    };
  }

  /** Check the wallet signature and that it signs this week's card entry. */
  function verifyRoyalEntryAuth({ address, tokenId, signedTxn, weekKey, at }) {
    if (typeof signedTxn !== 'string' || !signedTxn) {
      throw new AppError(400, 'Approve the Royal entry in your wallet first.', 'MISSING_SIGNED_TXN');
    }
    let decoded;
    try {
      decoded = algosdk.decodeSignedTransaction(
        new Uint8Array(Buffer.from(signedTxn, 'base64'))
      );
    } catch {
      throw new AppError(400, 'The wallet returned an unreadable transaction.', 'BAD_SIGNED_TXN');
    }
    const txn = decoded?.txn;
    if (!txn) {
      throw new AppError(400, 'The wallet returned an unreadable transaction.', 'BAD_SIGNED_TXN');
    }
    // verifySignedTxn checks the sender, the Ed25519 signature and rekeying.
    verifySignedTxn(signedTxn, { txnId: txn.txID(), address });
    const payment = txn.payment;
    if (
      txn.type !== 'pay' ||
      !payment ||
      payment.receiver.toString() !== address ||
      BigInt(payment.amount ?? 0) !== 0n ||
      txn.closeRemainderTo ||
      txn.rekeyTo ||
      whole(txn.fee) > 2000
    ) {
      throw new AppError(
        400,
        'The wallet signed a different Royal request. Approve the Royal entry again.',
        'ROYAL_AUTH_MISMATCH'
      );
    }
    const parsed = parseRoyalAuthNote(txn.note);
    if (!parsed || parsed.weekKey !== weekKey || parsed.tokenId !== tokenId) {
      throw new AppError(
        400,
        'The wallet signed a different Royal request. Approve the Royal entry again.',
        'ROYAL_AUTH_MISMATCH'
      );
    }
    if (parsed.issuedAt - at > 60_000 || at - parsed.issuedAt > ROYAL_AUTH_TTL_MS) {
      throw new AppError(
        400,
        'The Royal signature expired. Approve the entry again in your wallet.',
        'ROYAL_AUTH_EXPIRED'
      );
    }
  }

  async function royalState({ address = null } = {}) {
    await finalizeRoyal();
    const nowMs = now();
    const info = royalWeekInfo(nowMs);
    const viewer = String(address || '').trim();
    const data = await store.withLock(async () => {
      ensureRoyal();
      const week = store.state.royal.weeks[info.key];
      const entries = [];
      for (const entry of Object.values(week?.entries || {})) {
        const tokenId = Number(entry.tokenId);
        const token = Number.isInteger(tokenId) ? collection.getToken(tokenId) : null;
        if (!token) continue;
        const level = levelForXp(whole(store.state.progress?.[String(tokenId)]?.xp)).level;
        entries.push({
          address: entry.address,
          tokenId,
          pal: token.pal,
          name: token.name,
          holo: Boolean(token.holo),
          level,
          enteredAt: entry.enteredAt || null,
          updatedAt: entry.updatedAt || null,
        });
      }
      entries.sort(
        (a, b) =>
          String(a.enteredAt || '').localeCompare(String(b.enteredAt || '')) ||
          String(a.address || '').localeCompare(String(b.address || ''))
      );
      return {
        weekKey: info.key,
        startAt: new Date(info.startAt).toISOString(),
        lockAt: new Date(info.lockAt).toISOString(),
        open: info.open,
        prizes: [...ROYAL_PRIZES],
        minEntries: ROYAL_MIN_ENTRIES,
        entryCount: entries.length,
        entries,
        history: publicRoyalHistory(),
      };
    });
    const myEntry = viewer ? data.entries.find((entry) => entry.address === viewer) || null : null;
    return { ...data, myEntry };
  }

  async function enterRoyal({ address, tokenId: rawTokenId, signedTxn }) {
    const tokenId = parseTokenId(rawTokenId);
    const owner = String(address || '').trim();
    if (!isValidAddress(owner)) {
      throw new AppError(400, 'Connect a valid Algorand wallet to enter the Royal.', 'BAD_ADDRESS');
    }
    const info = royalWeekInfo(now());
    if (!info.open) throw royalLockedError();
    // A valid wallet signature for this week and card is required before the
    // ownership check, so another wallet cannot enter or change with this one.
    verifyRoyalEntryAuth({
      address: owner,
      tokenId,
      signedTxn,
      weekKey: info.key,
      at: now(),
    });
    await validateOwnership(tokenId, owner);
    await store.withLock(async () => {
      ensureRoyal();
      const at = now();
      const current = royalWeekInfo(at);
      const iso = new Date(at).toISOString();
      const week = store.state.royal.weeks[current.key] || {
        weekKey: current.key,
        startAt: current.startAt,
        lockAt: current.lockAt,
        createdAt: iso,
        entries: {},
      };
      if (!week.entries || typeof week.entries !== 'object') week.entries = {};
      if (week.result) throw royalLockedError();
      const existing = week.entries[owner];
      week.entries[owner] = {
        address: owner,
        tokenId,
        enteredAt: existing?.enteredAt || iso,
        updatedAt: iso,
      };
      store.state.royal.weeks[current.key] = week;
      await store.save();
    });
    return royalState({ address: owner });
  }

  return {
    progressFor,
    cardStatus,
    walletCards,
    addXp,
    care,
    podCare,
    startBattle,
    actBattle,
    actDiscordBattle,
    canActInDiscord,
    fight,
    weeklyState,
    dailyState,
    saveRun,
    reportRunLost,
    retryChain,
    leaderboard,
    holderForToken,
    royalState,
    prepareRoyalEntry,
    enterRoyal,
    finalizeRoyal,
  };
}
