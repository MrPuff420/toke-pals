/**
 * Card mastery: every owned card earns XP when you clear stages with it.
 * Higher levels add a score bonus in Sticker Flick. Progress is kept in
 * localStorage on this device, keyed by token id.
 */
export const MASTERY_KEY = 'toke-card-mastery';
export const MASTERY_MAX = 5;
export const MASTERY_XP = [0, 120, 300, 600, 1000]; // XP needed for level 1..5
export const MASTERY_BONUS = 0.05; // +5% score per level above 1
const MASTERY_TITLES = ['New Pal', 'Buddy', 'Bestie', 'Legend', 'Icon'];

export function bonusPctForLevel(level) {
  return Math.round(Math.max(0, (Number(level) || 1) - 1) * MASTERY_BONUS * 100);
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
    title: MASTERY_TITLES[level - 1],
    maxed,
    into,
    need,
    pct: maxed ? 100 : Math.round((into / need) * 100),
    mult: 1 + (level - 1) * MASTERY_BONUS,
  };
}

/** XP for clearing one stage: a base sum, stars, and cookies (up to 8). */
export function xpForStage(stars, cookies) {
  return 20 + stars * 10 + Math.min(Math.max(0, cookies || 0), 8) * 4;
}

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
