/**
 * Weekly Battle Royal rules, shared by the server and the browser.
 *
 * A week starts on Monday at 00:00 UTC and locks on the next Monday at
 * 00:00 UTC. Every wallet may enter one card for free. The top 5 places
 * win seed prizes, and at least 2 entries are needed to run the week.
 */
export const ROYAL_PRIZES = Object.freeze([10000, 5000, 2500, 1000, 500]);
export const ROYAL_MAX_PRIZE = ROYAL_PRIZES[0];
export const ROYAL_MIN_ENTRIES = 2;
export const ROYAL_MAX_ROUNDS = 30;
export const ROYAL_WEEK_MS = 7 * 24 * 60 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

/** UTC week (Monday start) and lock time for a timestamp in milliseconds. */
export function royalWeekInfo(rawNow = Date.now()) {
  const number = Number(rawNow);
  const now = Number.isFinite(number) ? number : Date.now();
  const dayStart = Math.floor(now / DAY_MS) * DAY_MS;
  const day = new Date(dayStart).getUTCDay();
  const daysSinceMonday = (day + 6) % 7;
  const startAt = dayStart - daysSinceMonday * DAY_MS;
  const lockAt = startAt + ROYAL_WEEK_MS;
  return {
    key: new Date(startAt).toISOString().slice(0, 10),
    startAt,
    lockAt,
    open: now < lockAt,
    now,
  };
}
