/**
 * Shared card mastery rules. The browser and the server both read this table,
 * so the level shown on a card always matches the level written to its NFT.
 */
export const MASTERY_MAX = 20;
// XP needed for level 1..20. Levels 1-5 keep the old pace. Higher levels
// need 25% more (Lv 6-10), 50% more (Lv 11-15) and 75% more (Lv 16-20) XP
// per level.
export const MASTERY_XP = [
  0, 120, 300, 600, 1000,
  1625, 2375, 3250, 4250, 5375,
  6875, 8525, 10325, 12275, 14375,
  17000, 19800, 22775, 25925, 29250,
];
export const MASTERY_BONUS = 0.05; // +5% Sticker Flick score per level above 1
export const LEVELS_PER_COOLDOWN = 12; // levels a card can gain before it rests
export const COOLDOWN_HOURS = 12;
export const LEVEL_COOLDOWN_MS = COOLDOWN_HOURS * 60 * 60 * 1000;
export const STICKER_FLING_LIVES = 3; // lives in each Sticker Fling run
export const BATTLE_COOLDOWN_MINUTES = 60; // minutes between fights for one card
export const BATTLE_COOLDOWN_MS = BATTLE_COOLDOWN_MINUTES * 60 * 1000;
export const BATTLE_WIN_SEEDS = 10; // HSED for an AI battle win at level 1
// Win reward for levels 1..20. The reward grows faster at higher levels:
// +3 per level in Lv 2-5, +5 in Lv 6-10, +8 in Lv 11-15, +12 in Lv 16-20.
export const BATTLE_WIN_SEEDS_BY_LEVEL = Object.freeze([
  10, 13, 16, 19, 22, 27, 32, 37, 42, 47,
  55, 63, 71, 79, 87, 99, 111, 123, 135, 147,
]);
export const HOLO_COOLDOWN_FACTOR = 0.5; // hologram cards rest half as long

export function holoCooldownMs(baseMs, holo) {
  return holo ? Math.round(baseMs * HOLO_COOLDOWN_FACTOR) : baseMs;
}
export const MASTERY_TITLES = [
  'New Pal', 'Buddy', 'Bestie', 'Legend', 'Icon',
  'Rising Star', 'Charm', 'Ace', 'Dynamo', 'Superstar',
  'Champion', 'Hero', 'Master', 'Grandmaster', 'Mythic',
  'Titan', 'Cosmic', 'Supreme', 'Legendary', 'Ultimate',
];

export function restLabel(ms) {
  const totalMinutes = Math.max(1, Math.ceil(ms / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

export function bonusPctForLevel(level) {
  return Math.round(Math.max(0, (Number(level) || 1) - 1) * MASTERY_BONUS * 100);
}

/** HSED for one AI battle win at a card level (1..20). */
export function battleWinSeedsForLevel(rawLevel) {
  const level = Math.max(1, Math.min(MASTERY_MAX, Math.floor(Number(rawLevel) || 1)));
  return BATTLE_WIN_SEEDS_BY_LEVEL[level - 1];
}

export function levelForXp(rawXp) {
  const xp = Math.max(0, Math.floor(Number(rawXp) || 0));
  let level = 1;
  for (let i = 1; i < MASTERY_XP.length; i += 1) {
    if (xp >= MASTERY_XP[i]) level = i + 1;
  }
  const maxed = level >= MASTERY_MAX;
  const floor = MASTERY_XP[level - 1];
  const next = maxed ? null : MASTERY_XP[level];
  const into = xp - floor;
  const need = next === null ? 0 : next - floor;
  return {
    xp,
    level,
    title: MASTERY_TITLES[level - 1] || 'New Pal',
    maxed,
    into,
    need,
    pct: maxed ? 100 : Math.round((into / need) * 100),
    mult: 1 + (level - 1) * MASTERY_BONUS,
  };
}

/** XP for clearing one stage: a base sum, stars, and seeds (up to 8). */
export function xpForStage(stars, seeds) {
  return 20 + stars * 10 + Math.min(Math.max(0, seeds || 0), 8) * 4;
}
