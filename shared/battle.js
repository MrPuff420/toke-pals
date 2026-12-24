/**
 * AI Battle rules shared by the server and the browser.
 *
 * Every card turns its four traits and its level into five battle stats. In a
 * fight the player picks Attack, Guard or the pal's Signature Move each round.
 * The server resolves each round, so the browser cannot fake a win.
 */
import { MASTERY_MAX } from './mastery.js';

/** The six hangout arenas a player can pick before a fight. */
export const BATTLE_ARENAS = Object.freeze([
  'Couch Fort',
  'Star Van',
  'Secret Garden',
  'Arcade Alley',
  'Beach Bonfire',
  'Cloud Nine',
]);

/** Each hangout beats the next one in the ring and is weak to the one before. */
export const HANGOUT_BEATS = Object.freeze({
  'Couch Fort': 'Star Van',
  'Star Van': 'Secret Garden',
  'Secret Garden': 'Arcade Alley',
  'Arcade Alley': 'Beach Bonfire',
  'Beach Bonfire': 'Cloud Nine',
  'Cloud Nine': 'Couch Fort',
});

/** Home hangout bonus to HP, attack, defense and speed. */
export const HOME_BONUS = 0.08;
/** Bonus or penalty from the hangout ring. */
export const CYCLE_BONUS = 0.1;
/** Guard halves the next hit for one turn. */
export const GUARD_FACTOR = 0.5;
/** Rounds before a fight is called on time. */
export const MAX_BATTLE_ROUNDS = 30;

export const BATTLE_MODES = Object.freeze([
  { key: 'normal', label: 'Fight', hint: 'One fight against a random rival near your level.' },
  { key: 'gauntlet', label: 'Gauntlet', hint: '3 rivals in a row. HP carries over and rewards grow.' },
  { key: 'squad', label: 'Squad', hint: 'Pick 3 cards and fight as a team in order.' },
  { key: 'weekly', label: 'Weekly rival', hint: 'One strong rival for everyone this week.' },
  { key: 'daily', label: 'Daily puzzle', hint: 'The same 3 rivals and rolls for all players today.' },
  { key: 'practice', label: 'Practice', hint: 'No rest and no reward. Test your stats.' },
]);
export const BATTLE_MODE_KEYS = Object.freeze(BATTLE_MODES.map((mode) => mode.key));

export const GAUNTLET_STAGES = 3;
export const GAUNTLET_REWARD_MULT = Object.freeze([1, 1.5, 2]);
export const SQUAD_SIZE = 3;
export const WEEKLY_RIVAL_LEVEL = 10;
export const DAILY_PUZZLE_STAGES = 3;
export const DAILY_PUZZLE_LEVEL = 5;
export const DAILY_PUZZLE_SEEDS = 10;

/** Mastery XP for one AI battle win. */
export const BATTLE_WIN_XP = 10;
/** Extra win XP per earned care badge. */
export const BADGE_XP_BONUS = 0.1;
export const BADGE_XP_MAX = 2;

/** What each trait feeds in a fight. */
export const STAT_INFO = Object.freeze({
  chill: { label: 'Chill', role: 'Tank', feeds: 'HP and defense' },
  munchies: { label: 'Munchies', role: 'Striker', feeds: 'attack' },
  zoomies: { label: 'Zoomies', role: 'Speedster', feeds: 'speed' },
  giggles: { label: 'Giggles', role: 'Trickster', feeds: 'critical hit chance' },
});

/** Strain stat bonuses for AI battles. */
export const STRAIN_BATTLE = Object.freeze({
  'Green Kush': { hp: 1.18, defense: 1.08 },
  'Purple Haze': { speed: 1.15, hp: 0.95 },
  'Golden Diesel': { attack: 1.15 },
  'Blue Dream': { defense: 1.15 },
  'Pink Runtz': { crit: 1.25 },
  'White Widow': { hp: 1.1, defense: 1.1 },
  'Red Dragon': { attack: 1.22, hp: 0.92, speed: 1.05 },
});

/** One small status effect per strain. */
export const STRAIN_EFFECT = Object.freeze({
  'Green Kush': { key: 'regen', text: 'Heals 3% HP each round' },
  'Purple Haze': { key: 'dodge', text: '12% chance to dodge a hit' },
  'Golden Diesel': { key: 'firstHit', text: 'First hit each fight deals +50%' },
  'Blue Dream': { key: 'shield', text: 'Starts with a shield worth 12% HP' },
  'Pink Runtz': { key: 'critPlus', text: '+6% crit chance and crits deal 1.75x' },
  'White Widow': { key: 'sturdy', text: 'First hit taken each fight is halved' },
  'Red Dragon': { key: 'burn', text: 'Hits burn the rival: 3% HP for 2 rounds' },
});

/** Active Signature Move effects, once per fight, keyed by pal slug. */
export const MOVE_BATTLE = Object.freeze({
  budling: { key: 'heal15', text: 'Heal 15% HP' },
  'doobie-dog': { key: 'double', text: 'Hit twice' },
  'bong-buddy': { key: 'pierceHit', text: 'Ignore 50% defense and guard' },
  'gummy-bear': { key: 'guardHeal', text: 'Guard and heal 8% HP' },
  'pizza-pal': { key: 'heavyHit', text: 'Hit for 30% more damage' },
  shroomie: { key: 'heal20', text: 'Heal 20% HP' },
  'blunt-buddy': { key: 'shield', text: 'Gain a shield worth 15% HP' },
  'munchies-mug': { key: 'attackUp', text: '+30% attack for this fight' },
  'puff-cloud': { key: 'regen', text: 'Heal 8% HP each round for 3 rounds' },
  'lil-lighter': { key: 'flame', text: 'Strike first for 40% more damage' },
});

/** The trait with the highest score sets the battle role. */
export function battleRoleFor(stats) {
  const raw = stats || {};
  let topKey = 'chill';
  let topValue = -1;
  for (const key of ['chill', 'munchies', 'zoomies', 'giggles']) {
    const value = Number(raw[key]) || 0;
    if (value > topValue) {
      topValue = value;
      topKey = key;
    }
  }
  const info = STAT_INFO[topKey];
  return { key: topKey, label: info.role, stat: info.label, feeds: info.feeds };
}

/** Battle rest factor from care bond. Small perk: 10% or 20% shorter rest. */
export function bondRestFactor(rawBond) {
  const bond = Math.max(0, Math.floor(Number(rawBond) || 0));
  if (bond >= 200) return 0.8;
  if (bond >= 50) return 0.9;
  return 1;
}

/** Mastery XP for a battle win, with a small bonus per earned care badge. */
export function battleWinXpForBadges(rawCount) {
  const count = Math.max(0, Math.min(BADGE_XP_MAX, Math.floor(Number(rawCount) || 0)));
  return Math.round(BATTLE_WIN_XP * (1 + count * BADGE_XP_BONUS));
}

/** Damage multiplier from the hangout ring for one attacker and defender. */
export function hangoutEdge(attackerHangout, defenderHangout) {
  if (!attackerHangout || !defenderHangout || attackerHangout === defenderHangout) return 1;
  if (HANGOUT_BEATS[attackerHangout] === defenderHangout) return 1 + CYCLE_BONUS;
  if (HANGOUT_BEATS[defenderHangout] === attackerHangout) return 1 - CYCLE_BONUS;
  return 1;
}

/** Turn a card's fixed traits and level into AI battle stats. */
export function buildBattleFighter(token, rawLevel, opts = {}) {
  const level = Math.max(1, Math.min(MASTERY_MAX, Math.floor(Number(rawLevel) || 1)));
  const levelBonus = 1 + 0.06 * (level - 1);
  const stats = token.stats || {};
  const chill = Number(stats.chill) || 5;
  const munchies = Number(stats.munchies) || 5;
  const giggles = Number(stats.giggles) || 5;
  const zoomies = Number(stats.zoomies) || 5;
  const strain = STRAIN_BATTLE[token.strain] || {};
  const homeBonus = Boolean(opts.arena && opts.arena === token.hangout);
  const home = homeBonus ? 1 + HOME_BONUS : 1;
  const maxHp = Math.max(
    1,
    Math.round((42 + chill * 8) * levelBonus * (strain.hp || 1) * home)
  );
  const attack = Math.max(
    1,
    Math.round((4 + munchies * 1.5) * levelBonus * (strain.attack || 1) * home)
  );
  const defense = Math.max(
    1,
    Math.round((2 + chill * 0.55) * levelBonus * (strain.defense || 1) * home)
  );
  const speed = Math.max(
    1,
    Math.round((5 + zoomies * 2) * levelBonus * (strain.speed || 1) * home)
  );
  const strainEffect = STRAIN_EFFECT[token.strain] || { key: null, text: '' };
  let crit = (0.04 + giggles * 0.011) * (strain.crit || 1);
  let critMult = 1.5;
  if (strainEffect.key === 'critPlus') {
    crit += 0.06;
    critMult = 1.75;
  }
  crit = Math.min(0.6, crit);
  const move = MOVE_BATTLE[token.palSlug] || null;
  const role = battleRoleFor(stats);
  return {
    tokenId: token.id,
    name: token.name,
    pal: token.pal,
    palSlug: token.palSlug,
    strain: token.strain,
    hangout: token.hangout,
    level,
    move: token.move,
    moveKey: move?.key || null,
    moveText: move?.text || '',
    effect: move?.text || null,
    role: role.label,
    roleKey: role.key,
    roleFeeds: role.feeds,
    arena: opts.arena || null,
    homeBonus,
    strainKey: strainEffect.key,
    strainText: strainEffect.text,
    maxHp,
    attack,
    defense,
    speed,
    crit,
    critPct: Math.round(crit * 100),
    critMult,
  };
}
