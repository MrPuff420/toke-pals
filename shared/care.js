/**
 * Care rules for Poke, Treat and Pet, shared by the server and the browser.
 *
 * Every card you own has its own bond meter. Each action does one distinct
 * thing, with one small reward per action per UTC day:
 *   - Poke: Mastery XP
 *   - Treat: seeds
 *   - Pet: extra bond
 * All presses add bond toward a daily cap, and a short cooldown sits between
 * presses on the same card. Using all three actions on a card once unlocks
 * its Care Pal badge. Care never changes battle power.
 */
export const CARE_ACTIONS = Object.freeze(['poke', 'treat', 'pet']);
/** Cooldown between two care presses on the same card. */
export const CARE_COOLDOWN_MS = 3 * 60 * 1000;
/** Bond points from one care press. */
export const CARE_BOND = Object.freeze({ poke: 1, treat: 2, pet: 2 });
/** Extra bond for the first use of each action on one card each UTC day. */
export const CARE_BOND_BONUS = Object.freeze({ poke: 0, treat: 0, pet: 3 });
/** Bond points one card can earn per UTC day. */
export const CARE_DAILY_BOND_CAP = 30;
/** Seeds for the first use of each action on one card each UTC day. */
export const CARE_DAILY_SEEDS = Object.freeze({ poke: 0, treat: 3, pet: 0 });
/** Mastery XP for the first use of each action on one card each UTC day. */
export const CARE_DAILY_XP = Object.freeze({ poke: 3, treat: 0, pet: 0 });
export const CARE_BADGES = Object.freeze([
  { key: 'care', label: 'Care Pal', hint: 'Poke, treat and pet this card once.' },
]);

/** UTC day key for a timestamp in milliseconds. */
export function careDayKey(rawMs = Date.now()) {
  const number = Number(rawMs);
  const ms = Number.isFinite(number) ? number : Date.now();
  return new Date(ms).toISOString().slice(0, 10);
}

/** Short wait label such as "2m 30s" or "45s". */
export function careRestLabel(rawMs) {
  const totalSeconds = Math.max(1, Math.ceil((Number(rawMs) || 0) / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return minutes > 0 ? `${minutes}m ${seconds}s` : `${seconds}s`;
}

function whole(value) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number > 0 ? number : 0;
}

/** Public care state for one card, with the current UTC day applied. */
export function careSummary(raw, at = Date.now(), tokenId = null) {
  const record = raw && typeof raw === 'object' ? raw : {};
  const day = careDayKey(at);
  const sameDay = record.day === day;
  const used = {};
  const dayActions = {};
  const rewards = {};
  for (const action of CARE_ACTIONS) {
    used[action] = Boolean(record.used && record.used[action]);
    dayActions[action] = sameDay && Boolean(record.dayActions && record.dayActions[action]);
    rewards[action] = {
      bond: CARE_BOND[action],
      bonusBond: CARE_BOND_BONUS[action],
      seeds: CARE_DAILY_SEEDS[action],
      xp: CARE_DAILY_XP[action],
    };
  }
  const dayPoints = sameDay ? whole(record.dayPoints) : 0;
  const badges = CARE_BADGES.map((badge) => {
    const earned = record.badges && typeof record.badges[badge.key] === 'object'
      ? record.badges[badge.key]
      : record.badges && record.badges[badge.key]
        ? {}
        : null;
    return {
      key: badge.key,
      label: badge.label,
      hint: badge.hint,
      earned: Boolean(earned),
      earnedAt: earned?.at || null,
    };
  });
  return {
    tokenId: tokenId === null || tokenId === undefined ? null : Number(tokenId),
    bond: whole(record.bond),
    dailyCap: CARE_DAILY_BOND_CAP,
    cooldownMs: CARE_COOLDOWN_MS,
    cooldownUntil: whole(record.cooldownUntil),
    day,
    dayPoints,
    pointsLeft: Math.max(0, CARE_DAILY_BOND_CAP - dayPoints),
    used,
    dayActions,
    rewards,
    daySeeds: sameDay ? whole(record.daySeeds) : 0,
    dayXp: sameDay ? whole(record.dayXp) : 0,
    maxDailySeeds: CARE_ACTIONS.reduce((sum, action) => sum + CARE_DAILY_SEEDS[action], 0),
    maxDailyXp: CARE_ACTIONS.reduce((sum, action) => sum + CARE_DAILY_XP[action], 0),
    badges,
    badgeEarned: badges.some((badge) => badge.key === 'care' && badge.earned),
    updatedAt: record.updatedAt || null,
  };
}
