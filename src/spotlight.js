/**
 * Daily Spotlight: one card each day (UTC) gets the crown and a 2x score rule.
 * Stepping by 137 (coprime with 420) walks through all 420 cards before any
 * card comes back around.
 */
export const SPOTLIGHT_STEP = 137;

export function dayNumberFor(date = new Date()) {
  const ms = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
  return Math.floor(ms / 86400000);
}

export function spotlightIdForDay(day, total = 420) {
  if (!total) return 1;
  return (((day * SPOTLIGHT_STEP) % total) + total) % total + 1;
}

export function spotlightIdForDate(date = new Date(), total = 420) {
  return spotlightIdForDay(dayNumberFor(date), total);
}
