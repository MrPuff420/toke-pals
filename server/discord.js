/**
 * Discord webhook posts for game news: a just adopted pal, price steps, care
 * and pod milestones, the weekly Royal winner, a Monday leaderboard and a
 * daily sale recap. Posts never contain wallet addresses or secrets.
 *
 * The notifier is safe to call when no webhook is set: it does nothing.
 * Each post has a key saved in the ledger, so one event posts only once.
 */

const WEBHOOK_PATTERN =
  /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/api(?:\/v\d+)?\/webhooks\/\d+\/[\w-]+$/;
const DEFAULT_BASE_URL = 'https://toke-pals.onrender.com';
const POSTED_MAX = 500;
const SEND_TIMEOUT_MS = 8000;
export const DISCORD_SCHEDULE_MS = 5 * 60 * 1000;
const RECAP_UTC_HOURS = 6;
const WEEKLY_UTC_DAY = 1; // Monday
const WEEKLY_UTC_HOUR = 12;
const PLAY_PATH = '/play';

const COLORS = Object.freeze({
  adopted: 0x8b5cf6,
  price: 0xf59e0b,
  bond: 0x22c55e,
  royal: 0xeab308,
  weekly: 0x14b8a6,
  pod: 0xec4899,
  recap: 0x3b82f6,
});

function whole(value, fallback = 0) {
  const number = Math.floor(Number(value));
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function cleanWebhook(value) {
  const text = String(value || '').trim();
  return WEBHOOK_PATTERN.test(text) ? text : '';
}

/** ALGO amount from microAlgos, without trailing zeros. */
function algoText(microAlgos) {
  const value = whole(microAlgos) / 1_000_000;
  return Number.isInteger(value) ? String(value) : value.toFixed(2).replace(/\.?0+$/, '');
}

/** Whole number with thousands commas. */
function countText(value) {
  return whole(value).toLocaleString('en-US');
}

function tokenTitle(token, tokenId) {
  return token?.name || `Toke Pal #${String(tokenId).padStart(3, '0')}`;
}

export function createDiscordNotifier({
  webhookUrl = '',
  baseUrl = '',
  explorerBase = '',
  fetchImpl = fetch,
  now = () => Date.now(),
  log = console,
} = {}) {
  const webhook = cleanWebhook(webhookUrl);
  const enabled = Boolean(webhook);
  const queue = [];

  function base() {
    const raw = typeof baseUrl === 'function' ? baseUrl() : baseUrl;
    return String(raw || DEFAULT_BASE_URL).trim().replace(/\/+$/, '');
  }

  function playLink() {
    return `${base()}${PLAY_PATH}`;
  }

  function imageLink(tokenId) {
    return `${base()}/a/${Number(tokenId)}.png`;
  }

  /** Pera Explorer page for one ASA. */
  function assetLink(assetId) {
    const id = String(assetId || '').trim();
    const root = String(explorerBase || '').trim().replace(/\/+$/, '');
    if (!root || !/^\d+$/.test(id)) return null;
    return `${root}/asset/${id}/`;
  }

  function postedMap(state) {
    if (!state.discord || typeof state.discord !== 'object') state.discord = {};
    if (!state.discord.posted || typeof state.discord.posted !== 'object') state.discord.posted = {};
    return state.discord.posted;
  }

  /** Save a post key in the ledger and hold the post until flush(). */
  function queuePost(state, key, payload) {
    if (!enabled) return false;
    const map = postedMap(state);
    if (map[key]) return false;
    map[key] = new Date(now()).toISOString();
    const keys = Object.keys(map);
    if (keys.length > POSTED_MAX) {
      keys.sort((a, b) => String(map[a]).localeCompare(String(map[b])));
      while (keys.length > POSTED_MAX) delete map[keys.shift()];
    }
    queue.push(payload);
    return true;
  }

  /** Send one webhook post. Never throws and never logs the webhook URL. */
  async function send(payload) {
    if (!enabled) return false;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), SEND_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      const response = await fetchImpl(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      if (!response.ok) {
        if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
          log.warn('[discord] post failed with status', response.status);
        }
        return false;
      }
      return true;
    } catch (err) {
      if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
        const reason = err?.name === 'AbortError' ? 'timeout' : err?.message || 'network error';
        log.warn('[discord] post failed:', reason);
      }
      return false;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Send every post queued since the last flush. */
  function flush() {
    while (queue.length) {
      const payload = queue.shift();
      void send(payload);
    }
  }

  function embed({ title, description, url, color, fields = [], image = null }) {
    const item = {
      title,
      description,
      color,
      fields: fields.map((field) => ({
        name: String(field.name),
        value: String(field.value),
        inline: field.inline !== false,
      })),
      footer: { text: 'Toke Pals' },
      timestamp: new Date(now()).toISOString(),
    };
    if (url) item.url = url;
    if (image) item.image = { url: image };
    return item;
  }

  function payload(embedItem) {
    return { allowed_mentions: { parse: [] }, embeds: [embedItem] };
  }

  /** A pal just found a home in the shop. */
  function adopted(state, { token, record, sold, total }) {
    const tokenId = Number(record?.token ?? token?.id);
    if (!enabled || !token || !tokenId) return false;
    const left = Math.max(0, Number(total) - Number(sold));
    const assetPage = assetLink(record?.assetId);
    return queuePost(
      state,
      `adopt:${tokenId}`,
      payload(
        embed({
          title: `Just adopted: ${tokenTitle(token, tokenId)}`,
          description: `${token.pal} · ${token.strain} · ${token.finish} finish`,
          url: assetPage || playLink(),
          color: COLORS.adopted,
          fields: [
            { name: 'Price', value: `${algoText(record?.priceMicroAlgos)} ALGO` },
            { name: 'Adopted', value: `${sold} of ${total}` },
            { name: left > 0 ? 'Left' : 'Status', value: left > 0 ? String(left) : 'Sold out' },
          ],
          image: imageLink(tokenId),
        })
      )
    );
  }

  /** The sale just finished a price group. */
  function priceStep(state, { sold, total, leftAtPrice, priceAlgo }) {
    if (!enabled || !priceAlgo) return false;
    return queuePost(
      state,
      `price:${sold}`,
      payload(
        embed({
          title: `Price step: next pals cost ${priceAlgo} ALGO`,
          description: `The first ${sold} pals are gone. The next ${leftAtPrice} pals cost ${priceAlgo} ALGO.`,
          url: playLink(),
          color: COLORS.price,
          fields: [
            { name: 'Adopted', value: `${sold} of ${total}` },
            { name: 'Next price', value: `${priceAlgo} ALGO` },
          ],
        })
      )
    );
  }

  /** A card first reached the daily bond cap on one UTC day. */
  function bondCap(state, { token, tokenId, bond, dayCap, day }) {
    if (!enabled || !token) return false;
    return queuePost(
      state,
      `bond:${tokenId}:${day}`,
      payload(
        embed({
          title: `${tokenTitle(token, tokenId)} hit the daily bond cap`,
          description: `${token.pal} reached ${dayCap} bond today. The daily bar is full until midnight UTC.`,
          url: playLink(),
          color: COLORS.bond,
          fields: [
            { name: 'Today', value: `${dayCap}/${dayCap}` },
            { name: 'Total bond', value: String(whole(bond)) },
          ],
          image: imageLink(tokenId),
        })
      )
    );
  }

  /** A Royal week ended with a winner. */
  function royalWinner(state, { weekKey, result }) {
    if (!enabled || !result || result.void) return false;
    const standings = Array.isArray(result.standings) ? result.standings : [];
    const winner = standings[0];
    if (!winner || !winner.tokenId) return false;
    const labels = ['1st', '2nd', '3rd'];
    const fields = standings.slice(0, 3).map((row, index) => ({
      name: labels[index] || `${row.place}th`,
      value: `${tokenTitle(row, row.tokenId)}${row.prize ? ` · ${countText(row.prize)} seeds` : ''}`,
      inline: false,
    }));
    return queuePost(
      state,
      `royal:${weekKey}`,
      payload(
        embed({
          title: `Battle Royal winner: ${tokenTitle(winner, winner.tokenId)}`,
          description: `${winner.pal || 'The winner'} won the week of ${weekKey} with ${whole(result.entryCount)} cards in the fight.`,
          url: playLink(),
          color: COLORS.royal,
          fields,
          image: imageLink(winner.tokenId),
        })
      )
    );
  }

  /** Monday top cards on the leaderboard. */
  function weeklyLeaderboard(state, { weekKey, cards }) {
    if (!enabled) return false;
    const rows = (Array.isArray(cards) ? cards : [])
      .filter((card) => card && whole(card.xp) > 0)
      .slice(0, 3);
    if (!rows.length) return false;
    const fields = rows.map((row, index) => ({
      name: `#${index + 1} ${tokenTitle(row, row.tokenId)}`,
      value: `Level ${whole(row.level, 1)} · ${whole(row.wins)} wins · ${countText(row.xp)} XP`,
      inline: false,
    }));
    return queuePost(
      state,
      `leaderboard:${weekKey}`,
      payload(
        embed({
          title: 'Weekly leaderboard: top pals',
          description: 'Top 3 cards by Mastery XP. Open the link to play.',
          url: playLink(),
          color: COLORS.weekly,
          fields,
        })
      )
    );
  }

  /** Pod treat seeds on an unadopted card reached the cap. */
  function podSeeds(state, { token, tokenId, seeds }) {
    if (!enabled || !token) return false;
    return queuePost(
      state,
      `podseeds:${tokenId}`,
      payload(
        embed({
          title: `Pod news: ${tokenTitle(token, tokenId)} has ${whole(seeds)} seeds waiting`,
          description: `${token.pal} is still in the pod on the home screen. Its treat seeds wait for its first owner.`,
          url: playLink(),
          color: COLORS.pod,
          fields: [{ name: 'Seeds waiting', value: countText(seeds) }],
          image: imageLink(tokenId),
        })
      )
    );
  }

  /** One sale day recap with the 45/35/20 split. */
  function saleRecap(state, { day, count, totalMicro, soldAfter, total }) {
    if (!enabled || !whole(count)) return false;
    const micro = whole(totalMicro);
    const hsedMicro = Math.floor((micro * 45) / 100);
    const prizesMicro = Math.floor((micro * 35) / 100);
    const devMicro = micro - hsedMicro - prizesMicro;
    return queuePost(
      state,
      `recap:${day}`,
      payload(
        embed({
          title: `Daily recap: ${day}`,
          description: whole(count) === 1 ? '1 pal found a home today.' : `${whole(count)} pals found a home today.`,
          url: playLink(),
          color: COLORS.recap,
          fields: [
            { name: 'Adopted', value: countText(count) },
            { name: 'ALGO raised', value: `${algoText(micro)} ALGO` },
            { name: 'Collection', value: `${whole(soldAfter)} of ${total}` },
            { name: '45% HSED buys', value: `${algoText(hsedMicro)} ALGO` },
            { name: '35% prizes and giveaways', value: `${algoText(prizesMicro)} ALGO` },
            { name: '20% development', value: `${algoText(devMicro)} ALGO` },
          ],
        })
      )
    );
  }

  return {
    enabled,
    flush,
    send,
    adopted,
    priceStep,
    bondCap,
    royalWinner,
    weeklyLeaderboard,
    podSeeds,
    saleRecap,
  };
}

/**
 * Post the time-based news: a daily sale recap shortly after midnight UTC and
 * a Monday leaderboard from 12:00 UTC. Safe to call often: each post has one
 * ledger key, so it goes out at most once.
 */
export async function runDiscordSchedule({ store, battles, notifier, total = 420, now = () => Date.now() } = {}) {
  if (!notifier?.enabled || !store || !battles) return;
  const at = new Date(Number(now()) || Date.now());
  const warn = (err) => {
    if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
      console.warn('[discord] schedule failed:', err?.message || err);
    }
  };

  // 1. Daily recap for the UTC day that just ended, during the first 6 UTC hours.
  if (at.getUTCHours() < RECAP_UTC_HOURS) {
    const dayDate = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate() - 1));
    const day = dayDate.toISOString().slice(0, 10);
    let queued = false;
    try {
      queued = await store.withLock(async () => {
        if (store.state.discord?.posted?.[`recap:${day}`]) return false;
        const sales = (store.state.mints?.real || []).filter(
          (record) => String(record?.mintedAt || '').slice(0, 10) === day
        );
        if (!sales.length) return false;
        const totalMicro = sales.reduce(
          (sum, record) => sum + Math.max(0, Number(record?.priceMicroAlgos) || 0),
          0
        );
        const added = notifier.saleRecap(store.state, {
          day,
          count: sales.length,
          totalMicro,
          soldAfter: store.state.mints.real.length,
          total,
        });
        if (!added) return false;
        await store.save();
        return true;
      });
    } catch (err) {
      warn(err);
    }
    if (queued) notifier.flush();
  }

  // 2. Weekly leaderboard on Monday from 12:00 UTC.
  if (at.getUTCDay() === WEEKLY_UTC_DAY && at.getUTCHours() >= WEEKLY_UTC_HOUR) {
    const weekKey = at.toISOString().slice(0, 10);
    let needed = false;
    try {
      needed = await store.withLock(() => !store.state.discord?.posted?.[`leaderboard:${weekKey}`]);
    } catch (err) {
      warn(err);
    }
    if (needed) {
      let board = null;
      try {
        board = await battles.leaderboard();
      } catch (err) {
        warn(err);
      }
      const cards = (board?.cards || []).filter((card) => whole(card?.xp) > 0).slice(0, 3);
      if (cards.length) {
        let queued = false;
        try {
          queued = await store.withLock(async () => {
            if (!notifier.weeklyLeaderboard(store.state, { weekKey, cards })) return false;
            await store.save();
            return true;
          });
        } catch (err) {
          warn(err);
        }
        if (queued) notifier.flush();
      }
    }
  }
}
