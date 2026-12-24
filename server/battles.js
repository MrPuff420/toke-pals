import algosdk from 'algosdk';
import crypto from 'node:crypto';
import { AppError } from './errors.js';
import {
  buildArc69UpdateTxn,
  friendlyNodeError,
  getAccountAssetBalance,
  isValidAddress,
  submitGroupAndConfirm,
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

export { BATTLE_WIN_SEEDS, BATTLE_WIN_SEEDS_BY_LEVEL, battleWinSeedsForLevel };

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

/** Strain bonuses for AI battles. */
const STRAIN_BATTLE = {
  'Green Kush': { hp: 1.18, defense: 1.08 },
  'Purple Haze': { speed: 1.15, hp: 0.95 },
  'Golden Diesel': { attack: 1.15 },
  'Blue Dream': { defense: 1.15 },
  'Pink Runtz': { crit: 1.25 },
  'White Widow': { hp: 1.1, defense: 1.1 },
  'Red Dragon': { attack: 1.22, hp: 0.92, speed: 1.05 },
};

/** Signature move effects for AI battles, keyed by pal slug. */
const MOVE_BATTLE = {
  budling: { hp: 1.12, label: '+12% HP' },
  'doobie-dog': { speed: 1.18, label: '+18% speed' },
  'bong-buddy': { pierce: 0.25, label: 'ignores 25% defense' },
  'gummy-bear': { defense: 1.15, label: '+15% defense' },
  'pizza-pal': { attack: 1.15, label: '+15% attack' },
  shroomie: { heal: 0.12, label: 'heals 12% HP each round' },
  'blunt-buddy': { defense: 1.18, label: '+18% defense' },
  'munchies-mug': { attack: 1.18, label: '+18% attack' },
  'puff-cloud': { hp: 1.18, label: '+18% HP' },
  'lil-lighter': { speed: 1.2, crit: 0.08, label: '+20% speed and crit' },
};

/** Turn a card's fixed traits and level into AI battle stats. */
export function buildBattleFighter(token, rawLevel) {
  const level = Math.max(1, Math.min(MASTERY_MAX, Math.floor(Number(rawLevel) || 1)));
  const levelBonus = 1 + 0.06 * (level - 1);
  const stats = token.stats || {};
  const chill = Number(stats.chill) || 5;
  const munchies = Number(stats.munchies) || 5;
  const giggles = Number(stats.giggles) || 5;
  const zoomies = Number(stats.zoomies) || 5;
  const strain = STRAIN_BATTLE[token.strain] || {};
  const move = MOVE_BATTLE[token.palSlug] || {};
  const maxHp = Math.max(
    1,
    Math.round((42 + chill * 8) * levelBonus * (strain.hp || 1) * (move.hp || 1))
  );
  const attack = Math.max(
    1,
    Math.round((4 + munchies * 1.5) * levelBonus * (strain.attack || 1) * (move.attack || 1))
  );
  const defense = Math.max(
    1,
    Math.round((2 + chill * 0.55) * levelBonus * (strain.defense || 1) * (move.defense || 1))
  );
  const speed = Math.max(
    1,
    Math.round((5 + zoomies * 2) * levelBonus * (strain.speed || 1) * (move.speed || 1))
  );
  const crit = Math.min(
    0.5,
    (0.04 + giggles * 0.011 + (move.crit || 0)) * (strain.crit || 1)
  );
  return {
    tokenId: token.id,
    name: token.name,
    pal: token.pal,
    strain: token.strain,
    hangout: token.hangout,
    level,
    move: token.move,
    effect: move.label || null,
    maxHp,
    attack,
    defense,
    speed,
    crit,
    critPct: Math.round(crit * 100),
    pierce: move.pierce || 0,
    heal: move.heal || 0,
  };
}

function publicFighter(fighter) {
  return {
    tokenId: fighter.tokenId,
    name: fighter.name,
    pal: fighter.pal,
    strain: fighter.strain,
    hangout: fighter.hangout,
    level: fighter.level,
    move: fighter.move,
    effect: fighter.effect,
    maxHp: fighter.maxHp,
    attack: fighter.attack,
    defense: fighter.defense,
    speed: fighter.speed,
    critPct: fighter.critPct,
  };
}

/** Server-side turn simulation. Both sides act once per round; speed acts first. */
export function simulateBattle(player, enemy, rng = () => 0.5) {
  const p = { ...player, hp: player.maxHp };
  const e = { ...enemy, hp: enemy.maxHp };
  const log = [];
  const order = p.speed === e.speed
    ? (rng() < 0.5 ? [p, e] : [e, p])
    : (p.speed > e.speed ? [p, e] : [e, p]);

  const add = (round, actor, text) => {
    log.push({
      round,
      side: actor === p ? 'player' : actor === e ? 'enemy' : 'system',
      text,
      playerHp: p.hp,
      enemyHp: e.hp,
    });
  };

  for (let round = 1; round <= 30 && p.hp > 0 && e.hp > 0; round += 1) {
    for (const attacker of order) {
      const defender = attacker === p ? e : p;
      if (attacker.hp <= 0 || defender.hp <= 0) continue;
      const roll = 0.86 + rng() * 0.28;
      const crit = rng() < attacker.crit;
      const armor = defender.defense * (1 - (attacker.pierce || 0));
      const damage = Math.max(
        1,
        Math.round((attacker.attack * roll - armor * 0.45) * (crit ? 1.5 : 1))
      );
      defender.hp = Math.max(0, defender.hp - damage);
      add(round, attacker, `${attacker.pal} hits ${defender.pal} for ${damage}${crit ? ' (critical!)' : ''}.`);
      if (defender.hp <= 0) {
        add(round, attacker, `${defender.pal} is down!`);
        break;
      }
    }
    for (const healer of [p, e]) {
      if (healer.hp > 0 && healer.hp < healer.maxHp && healer.heal > 0) {
        const healed = Math.min(
          healer.maxHp - healer.hp,
          Math.max(1, Math.round(healer.maxHp * healer.heal))
        );
        healer.hp += healed;
        add(round, healer, `${healer.pal} heals ${healed} HP.`);
      }
    }
  }

  let won = e.hp <= 0 && p.hp > 0;
  if (p.hp > 0 && e.hp > 0) {
    won = p.hp / p.maxHp > e.hp / e.maxHp;
    log.push({
      round: 30,
      side: 'system',
      text: won ? 'Time! Your pal has more HP left.' : 'Time! The AI pal has more HP left.',
      playerHp: p.hp,
      enemyHp: e.hp,
    });
  } else if (p.hp <= 0 && e.hp <= 0) {
    won = false;
  }
  return { won, log, playerHp: p.hp, enemyHp: e.hp };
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
  now = () => Date.now(),
  rng = () => crypto.randomInt(0, 1_000_000) / 1_000_000,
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
        progress[tokenId] = publicProgress(tokenId, raw, at, includeRun);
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

  async function fight({ address, tokenId: rawTokenId, baseUrl }) {
    const tokenId = parseTokenId(rawTokenId);
    await validateOwnership(tokenId, address);
    const playerToken = collection.getToken(tokenId);

    const result = await store.withLock(async () => {
      ensureProgress();
      const key = keyFor(tokenId);
      const at = now();
      const entry = rawEntry(key);
      throwIfResting(
        entry,
        'battleCooldownUntil',
        at,
        'BATTLE_COOLDOWN',
        (rest) => `This card rests for ${rest} before its next battle.`,
        tokenId
      );
      const before = publicProgress(tokenId, entry, at);
      const playerFighter = buildBattleFighter(playerToken, before.level);

      // Pick a different token and a level close to the player's card.
      let enemyIndex = Math.floor(rng() * (collection.total - 1));
      if (enemyIndex >= tokenId - 1) enemyIndex += 1;
      const enemyToken = collection.getToken(enemyIndex + 1);
      const levelOffset = Math.floor(rng() * 3) - 1;
      const enemyLevel = Math.max(1, Math.min(MASTERY_MAX, before.level + levelOffset));
      const enemyFighter = buildBattleFighter(enemyToken, enemyLevel);

      const simulation = simulateBattle(playerFighter, enemyFighter, rng);

      entry.wins = whole(entry.wins) + (simulation.won ? 1 : 0);
      entry.losses = whole(entry.losses) + (simulation.won ? 0 : 1);
      entry.streak = simulation.won ? whole(entry.streak) + 1 : 0;
      entry.bestStreak = Math.max(whole(entry.bestStreak), entry.streak, before.bestStreak);
      entry.battleCooldownUntil = at + holoCooldownMs(BATTLE_COOLDOWN_MS, playerToken.holo);
      entry.updatedAt = new Date(at).toISOString();
      entry.chain = {
        status: 'pending',
        txId: null,
        confirmedRound: null,
        error: null,
        at: new Date(at).toISOString(),
      };
      store.state.progress[key] = entry;
      await store.save();
      const after = publicProgress(tokenId, entry, at);
      return {
        battleId: crypto.randomUUID(),
        mode: 'real',
        won: simulation.won,
        enemyLevel,
        player: publicFighter(playerFighter),
        enemy: publicFighter(enemyFighter),
        finalHp: { player: simulation.playerHp, enemy: simulation.enemyHp },
        log: simulation.log,
        progress: after,
        chain: { status: 'pending', txId: null, confirmedRound: null, error: null },
      };
    });

    let seedReward = { amount: 0, balance: null, error: null };
    if (result.won) {
      try {
        if (!seeds) throw new Error('Seed rewards are not set up.');
        const winSeeds = battleWinSeedsForLevel(result.player.level);
        const profile = await seeds.awardSeeds(address, winSeeds);
        seedReward = { amount: winSeeds, balance: profile.seeds, error: null };
      } catch (err) {
        seedReward = {
          amount: 0,
          balance: null,
          error: err instanceof AppError ? err.message : friendlyNodeError(err),
        };
      }
    }
    const chain = await syncChain(tokenId, baseUrl);
    const progress = await entryFor(tokenId);
    return { ...result, seedReward, progress, chain };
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

  return { progressFor, addXp, fight, saveRun, reportRunLost, retryChain, leaderboard, holderForToken };
}
