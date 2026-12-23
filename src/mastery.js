/**
 * Card mastery: every owned card earns XP when you clear stages with it and
 * when it wins or loses AI battles. Higher levels add a score bonus in Sticker
 * Flick and raise battle power. Progress is kept in localStorage on this
 * device, keyed by token id, and synced with the server for cards you own.
 */
import {
  BATTLE_COOLDOWN_MINUTES,
  BATTLE_COOLDOWN_MS,
  BATTLE_WIN_SEEDS,
  BATTLE_WIN_SEEDS_PER_LEVEL,
  COOLDOWN_HOURS,
  HOLO_COOLDOWN_FACTOR,
  LEVELS_PER_COOLDOWN,
  LEVEL_COOLDOWN_MS,
  MASTERY_BONUS,
  MASTERY_MAX,
  MASTERY_TITLES,
  MASTERY_XP,
  STICKER_FLING_LIVES,
  battleWinSeedsForLevel,
  bonusPctForLevel,
  holoCooldownMs,
  levelForXp,
  restLabel,
  xpForStage,
} from '../shared/mastery.js';

export {
  BATTLE_COOLDOWN_MINUTES,
  BATTLE_COOLDOWN_MS,
  BATTLE_WIN_SEEDS,
  BATTLE_WIN_SEEDS_PER_LEVEL,
  COOLDOWN_HOURS,
  HOLO_COOLDOWN_FACTOR,
  LEVELS_PER_COOLDOWN,
  LEVEL_COOLDOWN_MS,
  MASTERY_BONUS,
  MASTERY_MAX,
  MASTERY_TITLES,
  MASTERY_XP,
  STICKER_FLING_LIVES,
  battleWinSeedsForLevel,
  bonusPctForLevel,
  holoCooldownMs,
  levelForXp,
  restLabel,
  xpForStage,
};

export const MASTERY_KEY = 'toke-card-mastery';

export function readMastery() {
  try {
    const raw = JSON.parse(localStorage.getItem(MASTERY_KEY) || '{}');
    const out = {};
    if (raw && typeof raw === 'object') {
      for (const [id, xp] of Object.entries(raw)) {
        const key = Number(id);
        const value = Math.floor(Number(xp) || 0);
        if (Number.isInteger(key) && key > 0 && value > 0) out[key] = value;
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function writeMastery(map) {
  try {
    localStorage.setItem(MASTERY_KEY, JSON.stringify(map || {}));
  } catch {
    /* storage may be unavailable */
  }
}
