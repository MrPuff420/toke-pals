/**
 * Weekly Battle Royal rules, shared by the server and the browser.
 *
 * The Royal opens on Tuesday at 16:20 CST (22:20 UTC) and locks on the next
 * Tuesday at 16:20 CST (22:20 UTC). The site shows every time in UTC. Every
 * wallet may enter one card for free, and only the wallet owner can enter or
 * change a card with a wallet signature. The top 5 places win seed prizes,
 * and at least 2 entries are needed to run the week.
 */
export const ROYAL_PRIZES = Object.freeze([25000, 12500, 6250, 2500, 1250]);
export const ROYAL_MAX_PRIZE = ROYAL_PRIZES[0];
export const ROYAL_MIN_ENTRIES = 2;
export const ROYAL_MAX_ROUNDS = 30;
export const ROYAL_WEEK_MS = 7 * 24 * 60 * 60 * 1000;
/** Tuesday 2 January 2024, 22:20 UTC (16:20 CST). One week starts here. */
export const ROYAL_ANCHOR_MS = Date.UTC(2024, 0, 2, 22, 20, 0);
/** Site label for the Royal clock. The site always shows UTC. */
export const ROYAL_SCHEDULE_LABEL = 'Tuesday 22:20 UTC';
export const ROYAL_AUTH_PREFIX = 'toke-pals:royal:entry:v1';
export const ROYAL_AUTH_TTL_MS = 5 * 60 * 1000;

/** UTC week (Tuesday 22:20 start) and lock time for a timestamp in milliseconds. */
export function royalWeekInfo(rawNow = Date.now()) {
  const number = Number(rawNow);
  const now = Number.isFinite(number) ? number : Date.now();
  const weeksSince = Math.floor((now - ROYAL_ANCHOR_MS) / ROYAL_WEEK_MS);
  const startAt = ROYAL_ANCHOR_MS + weeksSince * ROYAL_WEEK_MS;
  const lockAt = startAt + ROYAL_WEEK_MS;
  return {
    key: new Date(startAt).toISOString().slice(0, 10),
    startAt,
    lockAt,
    open: now < lockAt,
    now,
  };
}

/** Note that a wallet signs to enter the Royal or change its Royal card. */
export function royalAuthNote({ weekKey, tokenId, issuedAt }) {
  return `${ROYAL_AUTH_PREFIX}:${weekKey}:${tokenId}:${issuedAt}`;
}

/** Read a Royal entry note. Returns null when the note is not a Royal entry. */
export function parseRoyalAuthNote(rawNote) {
  const text =
    typeof rawNote === 'string' ? rawNote : new TextDecoder().decode(rawNote || new Uint8Array());
  const match = /^toke-pals:royal:entry:v1:(\d{4}-\d{2}-\d{2}):(\d{1,3}):(\d{1,16})$/.exec(text);
  if (!match) return null;
  return {
    weekKey: match[1],
    tokenId: Number(match[2]),
    issuedAt: Number(match[3]),
  };
}
