import algosdk from 'algosdk';
import crypto from 'node:crypto';
import { AppError } from './errors.js';
import {
  buildArc69UpdateTxn,
  friendlyNodeError,
  getAccountAssetBalance,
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
  notifier = null,
  now = () => Date.now(),
  rng = () => crypto.randomInt(0, 1_000_000) / 1_000_000,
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
    addXp,
    care,
    podCare,
    fight,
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
