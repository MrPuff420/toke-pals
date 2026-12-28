/**
 * Discord slash command battles.
 *
 * Discord sends signed HTTP interactions to /api/discord/interactions.
 * /battle starts a normal fight with one card, then the message shows three
 * buttons: Attack, Guard and Signature Move. Each click plays one round on the
 * server. Wins use the same ledger records as website battles, so cards and
 * wallets show up on the website leaderboard.
 *
 * Messages never include wallet addresses, node URLs, HTTP codes or secrets.
 */
import crypto from 'node:crypto';
import { AppError } from './errors.js';
import { careRestLabel } from '../shared/care.js';
import { createLinkCode, linkedWallet } from './discordLink.js';

const DISCORD_API = 'https://discord.com/api/v10';
// Discord links must open the game, not the GitHub Pages art host that
// PUBLIC_BASE_URL points at.
const GAME_BASE_URL = 'https://toke-pals.onrender.com';
const PLAY_PATH = '/play';
const WEBHOOK_TIMEOUT_MS = 8000;
const BUTTON_PREFIX = 'tp:b';
const ACTION_CODES = Object.freeze({ a: 'attack', g: 'guard', m: 'move' });
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HEX64 = /^[0-9a-f]{64}$/i;
const HEX128 = /^[0-9a-f]{128}$/i;
const SNOWFLAKE = /^\d{17,20}$/;
const TOKEN_JUNK = /[^A-Za-z0-9._+/-]/g;
const MODE_LABELS = Object.freeze({
  normal: 'Fight',
  gauntlet: 'Gauntlet',
  daily: 'Daily puzzle',
  weekly: 'Weekly rival',
  squad: 'Squad',
  practice: 'Practice',
});

/**
 * Clean a pasted Discord bot token for mobile copies: drop a "Bot " prefix
 * and any spaces, line breaks, quotes or stray characters.
 */
export function cleanBotToken(value) {
  const text = String(value || '')
    .trim()
    .replace(/^bot\s+/i, '')
    .replace(/\s+/g, '')
    .replace(TOKEN_JUNK, '');
  return text;
}

/**
 * Describe the bot token shape for the logs without showing the token.
 * Discord bot tokens have three dot parts, and the first part is the
 * application ID in base64.
 */
export function describeBotToken({ token = '', applicationId = '', publicKey = '' } = {}) {
  const value = String(token || '');
  const appId = String(applicationId || '').trim();
  const key = String(publicKey || '').trim();
  if (!value) return 'is missing';
  if (appId && value === appId) return 'is the application ID, not a bot token';
  if (key && value === key) return 'is the public key, not a bot token';
  const parts = value.split('.');
  if (parts.length !== 3) {
    return `does not look like a bot token (${value.length} characters, ${parts.length} dot parts, expected 3)`;
  }
  const firstId = Buffer.from(parts[0], 'base64url').toString('utf8');
  if (!SNOWFLAKE.test(firstId)) {
    return `does not look like a bot token (${value.length} characters)`;
  }
  if (SNOWFLAKE.test(appId) && firstId !== appId) {
    return `belongs to Discord app ${firstId}, but DISCORD_APPLICATION_ID is ${appId}`;
  }
  if (value.length < 55) return `looks cut off (${value.length} characters)`;
  return 'ok';
}

const WALLET_OPTION = Object.freeze({
  type: 3, // STRING
  name: 'wallet',
  description: 'The Algorand wallet that holds your Toke Pal. Skip it after /link.',
  required: false,
});
// Card is a text option with autocomplete: Discord asks this server for the
// cards the wallet holds while the player types, and the player can still
// type a card number if the list is slow.
// Discord rejects a command when a required option comes after an optional
// one. So both options are optional in the definition, wallet stays first for
// the card list, and the server asks for the card itself when it is missing.
const CARD_OPTION = Object.freeze({
  type: 3, // STRING
  name: 'card',
  description: 'Pick a card this wallet holds, or type its number (1 to 420).',
  required: false,
  autocomplete: true,
});
// Wallet comes first so the card list can use it while the player types.
const CARD_AND_WALLET = Object.freeze([WALLET_OPTION, CARD_OPTION]);

/** Slash command definitions, registered with the Discord API on startup. */
export const BATTLE_COMMAND = Object.freeze({
  name: 'battle',
  description: 'Battle your Toke Pal NFT. Wins add XP and show on the website leaderboard.',
  options: CARD_AND_WALLET,
});
const GAUNTLET_COMMAND = Object.freeze({
  name: 'gauntlet',
  description: 'Fight 3 rivals in a row with your Toke Pal. Wins add XP and seeds.',
  options: CARD_AND_WALLET,
});
const DAILY_COMMAND = Object.freeze({
  name: 'daily',
  description: "Fight today's puzzle with your Toke Pal. Same rivals and rolls for all players.",
  options: CARD_AND_WALLET,
});
const PAL_COMMAND = Object.freeze({
  name: 'pal',
  description: 'Show one of your Toke Pals: level, XP, care bond, wins and move.',
  options: CARD_AND_WALLET,
});
const CARE_COMMAND = Object.freeze({
  name: 'care',
  description: 'Show care status for one Toke Pal and the time until the next care.',
  options: CARD_AND_WALLET,
});
const SEEDS_COMMAND = Object.freeze({
  name: 'seeds',
  description: 'Show your HSED seed balance and claim status.',
  options: [WALLET_OPTION],
});
const LEADERBOARD_COMMAND = Object.freeze({
  name: 'leaderboard',
  description: 'Show the top Toke Pal cards and top wallets by XP and wins.',
});
const PRICE_COMMAND = Object.freeze({
  name: 'price',
  description: 'Show the current Toke Pal price and how many are left.',
});
const LINK_COMMAND = Object.freeze({
  name: 'link',
  description: 'Get a short code to link your wallet in the game. Then commands skip the wallet option.',
});
const HELP_COMMAND = Object.freeze({
  name: 'help',
  description: 'Show the Toke Pals commands, the game link and the care rules.',
});
export const DISCORD_COMMANDS = Object.freeze([
  BATTLE_COMMAND,
  GAUNTLET_COMMAND,
  DAILY_COMMAND,
  PAL_COMMAND,
  CARE_COMMAND,
  SEEDS_COMMAND,
  LEADERBOARD_COMMAND,
  PRICE_COMMAND,
  LINK_COMMAND,
  HELP_COMMAND,
]);
const COMMAND_NAMES = new Set(DISCORD_COMMANDS.map((command) => command.name));
const BATTLE_COMMANDS = new Set(['battle', 'gauntlet', 'daily']);

/** True when a Discord interaction signature matches the app public key. */
export function verifyDiscordRequest({ publicKey, signature, timestamp, rawBody } = {}) {
  const key = String(publicKey || '').trim();
  const sig = String(signature || '').trim();
  const ts = String(timestamp || '').trim();
  if (!HEX64.test(key) || !HEX128.test(sig) || !ts) return false;
  const body = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '');
  try {
    const keyObject = crypto.createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(key, 'hex')]),
      format: 'der',
      type: 'spki',
    });
    return crypto.verify(
      null,
      Buffer.concat([Buffer.from(ts), body]),
      keyObject,
      Buffer.from(sig, 'hex')
    );
  } catch {
    return false;
  }
}

function baseUrlOf(value) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  return text || GAME_BASE_URL;
}

function hpText(fighter) {
  const hp = Math.max(0, Math.floor(Number(fighter?.hp) || 0));
  const maxHp = Math.max(1, Math.floor(Number(fighter?.maxHp) || 1));
  return `HP ${hp}/${maxHp}${fighter?.homeBonus ? ' · Home +8%' : ''}`;
}

/** Build the public battle message: embed plus battle buttons while active. */
export function buildBattleMessage(
  view,
  { baseUrl = '', seedReward = null, totalXp = 0, lines = [], now = Date.now } = {}
) {
  const base = baseUrlOf(baseUrl);
  const playLink = `${base}${PLAY_PATH}`;
  const player = view?.players?.[view.playerIndex ?? 0] || view?.players?.[0] || null;
  const enemy = view?.enemies?.[view.enemyIndex ?? 0] || view?.enemies?.[0] || null;
  const done = Boolean(view?.done);
  const won = Boolean(view?.won);

  const description = [];
  const modeLabel = MODE_LABELS[view?.mode] || MODE_LABELS.normal;
  description.push(
    `${modeLabel} · Arena: ${view?.arena || 'unknown'} · Round ${Math.max(1, Number(view?.round) || 1)}`
  );
  const home = [];
  if (player?.homeBonus) home.push(`your ${player.pal}`);
  if (enemy?.homeBonus) home.push(`rival ${enemy.pal}`);
  description.push(home.length ? `Home arena +8%: ${home.join(', ')}.` : 'No home bonus this fight.');
  if (done) {
    description.push(`${won ? 'You win!' : 'You lose.'}${view?.reason ? ` ${view.reason}` : ''}`);
  } else if (view?.turnNote) {
    description.push(view.turnNote);
  }

  const fields = [];
  if (player) {
    fields.push({
      name: `Your ${player.pal} · Lv ${player.level}`,
      value: hpText(player),
      inline: true,
    });
  }
  if (enemy) {
    fields.push({
      name: `Rival ${enemy.pal} · Lv ${enemy.level}`,
      value: hpText(enemy),
      inline: true,
    });
  }
  if (!done && player?.moveText) {
    fields.push({
      name: 'Signature Move',
      value: `${player.move || 'Move'} — ${player.moveText} (once per fight)`,
      inline: false,
    });
  }
  if (Array.isArray(lines) && lines.length) {
    fields.push({
      name: 'Last round',
      value: lines
        .slice(-5)
        .map((line) => String(line?.text || '').trim())
        .filter(Boolean)
        .join('\n')
        .slice(0, 1024),
      inline: false,
    });
  }
  if (done) {
    const rewardBits = [Number(totalXp) > 0 ? `+${Math.floor(Number(totalXp))} XP` : 'No XP this fight'];
    if (seedReward) {
      const amount = Math.floor(Number(seedReward.amount) || 0);
      if (amount > 0) rewardBits.push(`+${amount} HSED seeds`);
      else if (seedReward.error) rewardBits.push('Seed reward could not be paid yet');
      else rewardBits.push('No HSED seeds this fight');
    }
    fields.push({ name: 'Rewards', value: rewardBits.join(' · '), inline: false });
    fields.push({
      name: 'Leaderboard',
      value: `[Open the game and leaderboard](${playLink})`,
      inline: false,
    });
  }

  const embed = {
    title: done
      ? won
        ? `Victory for ${player?.pal || 'your pal'}!`
        : `${player?.pal || 'Your pal'} lost the fight`
      : `${player?.pal || 'Your pal'} vs ${enemy?.pal || 'rival'}`,
    url: playLink,
    description: description.join('\n').slice(0, 4096),
    color: done ? (won ? 0x22c55e : 0xef4444) : 0x8b5cf6,
    fields,
    footer: { text: 'Toke Pals' },
    timestamp: new Date(now()).toISOString(),
  };
  if (player?.tokenId) embed.thumbnail = { url: `${base}/a/${player.tokenId}.png` };

  let components = [];
  if (!done && view?.battleId) {
    components = [
      {
        type: 1,
        components: [
          {
            type: 2,
            style: 1,
            label: 'Attack',
            custom_id: `${BUTTON_PREFIX}:a:${view.battleId}`,
          },
          {
            type: 2,
            style: 2,
            label: 'Guard',
            custom_id: `${BUTTON_PREFIX}:g:${view.battleId}`,
          },
          {
            type: 2,
            style: 3,
            label: 'Signature Move',
            custom_id: `${BUTTON_PREFIX}:m:${view.battleId}`,
            disabled: Boolean(player?.moveUsed || !player?.moveKey),
          },
        ],
      },
    ];
  }

  return { allowed_mentions: { parse: [] }, embeds: [embed], components };
}

function errorMessage(err) {
  if (err instanceof AppError && err.message) return err.message;
  return 'Something went wrong. Please try again.';
}

function errorPayload(message, title = 'Battle stopped') {
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title,
        description: String(message || 'Something went wrong. Please try again.').slice(0, 500),
        color: 0xef4444,
        footer: { text: 'Toke Pals' },
      },
    ],
    components: [],
  };
}

function infoPayload(embed) {
  return {
    allowed_mentions: { parse: [] },
    embeds: [{ color: 0x8b5cf6, footer: { text: 'Toke Pals' }, ...embed }],
    components: [],
  };
}

function playLinkOf(baseUrl) {
  return `${baseUrlOf(baseUrl)}${PLAY_PATH}`;
}

/** Resolve the card option: a picked number, typed text or "#6". */
function cardNumber(raw) {
  const text = String(raw ?? '')
    .trim()
    .replace(/^#/, '');
  const id = Number(text);
  if (!Number.isInteger(id) || id < 1 || id > 420) {
    throw new AppError(400, 'Pick a card from the list or type its number (1 to 420).', 'BAD_TOKEN');
  }
  return id;
}

/** Answer with a fallback when a slow lookup must not hold the reply. */
function withWait(promise, ms, fallback) {
  let timer;
  const wait = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
    if (typeof timer.unref === 'function') timer.unref();
  });
  const work = Promise.resolve(promise).catch(() => fallback);
  return Promise.race([work, wait]).finally(() => clearTimeout(timer));
}

/** Help text with all commands, the game link and the care rules. */
export function buildHelpMessage({ baseUrl = '' } = {}) {
  const link = playLinkOf(baseUrl);
  return infoPayload({
    title: 'Toke Pals commands',
    url: link,
    description: [
      `[Open the game](${link})`,
      '',
      '**Wallet link**',
      '`/link` — Get a short code. Enter it in the game and sign once. Then commands use the linked wallet.',
      '',
      '**Battles** (wallet is optional after /link)',
      '`/battle wallet:<addr> card:<n>` — One fight. Start typing in card to pick from the wallet.',
      '`/gauntlet wallet:<addr> card:<n>` — Three rivals in a row. HP carries over.',
      '`/daily wallet:<addr> card:<n>` — Today\'s puzzle. Same rivals and rolls for all.',
      '',
      '**Your pals** (wallet is optional after /link)',
      '`/pal wallet:<addr> card:<n>` — Level, XP, wins, care bond and signature move.',
      '`/care wallet:<addr> card:<n>` — Care status and the time until the next care.',
      '`/seeds wallet:<addr>` — HSED seed balance and claim status.',
      '',
      '**Game info**',
      '`/leaderboard` — Top cards and top wallets by XP and wins.',
      '`/price` — Current pal price and how many are left.',
      '',
      '**Care rules**',
      'Poke gives XP. Treat gives HSED seeds. Pet gives bonus bond. Care never changes battle power. One reward per action each day.',
      '',
      'Replies never show your wallet address. Run /link once, then pick cards from the list without typing your wallet.',
    ].join('\n').slice(0, 4000),
  });
}

/** Private /link reply: a short code, the game link and the steps. */
export function buildLinkMessage({ code, expiresAt, baseUrl = '', now = () => Date.now() } = {}) {
  const base = baseUrlOf(baseUrl);
  const link = `${base}${PLAY_PATH}?link=${encodeURIComponent(code || '')}`;
  const minutes = Math.max(1, Math.ceil((Number(expiresAt) - now()) / 60000));
  return infoPayload({
    title: 'Link your wallet to Discord',
    url: link,
    description: [
      `Your code: **${code}**`,
      `It works for ${minutes} minute${minutes === 1 ? '' : 's'}.`,
      '',
      `[Open the game](${link}) and connect your Algorand wallet.`,
      'Enter the code and sign the request in your wallet.',
      '',
      'Then /battle, /gauntlet, /daily, /pal, /care and /seeds use this wallet. You can skip the wallet option.',
    ].join('\n').slice(0, 2000),
  });
}

/** One owned pal: level, XP, record, care bond and signature move. */
export function buildPalMessage(status, { baseUrl = '' } = {}) {
  const base = baseUrlOf(baseUrl);
  const link = `${base}${PLAY_PATH}`;
  const p = status.progress || {};
  const care = status.care || {};
  const move = status.move ? `Move: ${status.move}` : 'Move: unknown';
  return infoPayload({
    title: `${status.pal || 'Pal'} · #${status.tokenId}`,
    url: link,
    description: `${status.name || status.pal || 'Toke Pal'}${status.holo ? ' · Holo' : ''}\n${move}`,
    thumbnail: status.tokenId ? { url: `${base}/a/${status.tokenId}.png` } : undefined,
    fields: [
      { name: 'Level', value: `Lv ${p.level || 1} · ${p.title || 'New Pal'}`, inline: true },
      { name: 'XP', value: `${Math.floor(Number(p.xp) || 0)} XP`, inline: true },
      {
        name: 'Record',
        value: `${Math.floor(Number(p.wins) || 0)} wins · ${Math.floor(Number(p.losses) || 0)} losses · best streak ${Math.floor(Number(p.bestStreak) || 0)}`,
        inline: false,
      },
      { name: 'Home arena', value: status.hangout || 'Unknown', inline: true },
      { name: 'Care bond', value: `${Math.floor(Number(care.bond) || 0)}`, inline: true },
      {
        name: 'Rest',
        value:
          p.battleCooldownRemainingMs > 0
            ? `Battle rest ${restText(p.battleCooldownRemainingMs)}`
            : 'Ready to battle',
        inline: false,
      },
      { name: 'Leaderboard', value: `[Open the game and leaderboard](${link})`, inline: false },
    ],
  });
}

function restText(ms) {
  const totalMinutes = Math.max(1, Math.ceil((Number(ms) || 0) / 60000));
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return hours > 0 ? `${hours}h ${minutes}m` : `${minutes}m`;
}

/** Care status for one pal: cooldown, bond and today's actions. */
export function buildCareMessage(status, { baseUrl = '', now = () => Date.now() } = {}) {
  const link = playLinkOf(baseUrl);
  const care = status.care || {};
  const wait = Math.max(0, (Number(care.cooldownUntil) || 0) - now());
  const actions = care.dayActions || {};
  const mark = (action) => (actions[action] ? 'done today' : 'open today');
  const rows = [
    `Poke — ${mark('poke')} (first poke today: +3 XP)`,
    `Treat — ${mark('treat')} (first treat today: +3 HSED seeds)`,
    `Pet — ${mark('pet')} (first pet today: +3 bonus bond)`,
  ];
  return infoPayload({
    title: `Care for ${status.pal || 'Pal'} · #${status.tokenId}`,
    url: link,
    description:
      `Next care: ${wait > 0 ? `wait ${careRestLabel(wait)}` : 'ready now'}\n` +
      `Bond: ${Math.floor(Number(care.bond) || 0)} total · ${Math.floor(Number(care.pointsLeft) || 0)} of ${Math.floor(Number(care.dailyCap) || 30)} bond left today.`,
    fields: [
      { name: "Today's care", value: rows.join('\n'), inline: false },
      { name: 'Rule', value: 'Care never changes battle power. One reward per action each day.', inline: false },
      { name: 'Open the game', value: `[Care for your pals](${link})`, inline: false },
    ],
  });
}

/** HSED seed balance and claim status. Never shows the wallet address. */
export function buildSeedsMessage(profile, { baseUrl = '' } = {}) {
  const link = playLinkOf(baseUrl);
  const seeds = Math.floor(Number(profile?.seeds) || 0);
  const claimable = Math.floor(Number(profile?.claimable) || 0);
  const threshold = Math.floor(Number(profile?.threshold) || 0);
  const canClaim = Boolean(profile?.canClaim);
  let claim = `Ready to claim: ${claimable} of ${threshold} seeds needed.`;
  if (profile?.claimInProgress) claim = 'A seed claim is in progress.';
  else if (canClaim) claim = `Ready to claim: ${claimable} seeds. Claim them in the game.`;
  return infoPayload({
    title: 'HSED seeds',
    url: link,
    description: `Seed balance: ${seeds}`,
    fields: [
      { name: 'Claim', value: claim, inline: false },
      { name: 'Open the game', value: `[Claim seeds and play](${link})`, inline: false },
    ],
  });
}

/** Top 5 cards and top 5 wallets. Wallet rows show no address. */
export function buildLeaderboardMessage(board, { baseUrl = '' } = {}) {
  const link = playLinkOf(baseUrl);
  const cards = (Array.isArray(board?.cards) ? board.cards : []).slice(0, 5);
  const wallets = (Array.isArray(board?.wallets) ? board.wallets : []).slice(0, 5);
  const cardText = cards.length
    ? cards
        .map(
          (card) =>
            `#${card.rank || '?'} ${card.pal || 'Pal'} (card ${card.tokenId}) · Lv ${card.level || 1} · ${Math.floor(Number(card.xp) || 0)} XP · ${Math.floor(Number(card.wins) || 0)} wins`
        )
        .join('\n')
    : 'No battles yet.';
  const walletText = wallets.length
    ? wallets
        .map(
          (wallet) =>
            `#${wallet.rank || '?'} · ${Math.floor(Number(wallet.cards) || 0)} pals · ${Math.floor(Number(wallet.xp) || 0)} XP · ${Math.floor(Number(wallet.wins) || 0)} wins`
        )
        .join('\n')
    : 'No battles yet.';
  return infoPayload({
    title: 'Toke Pals leaderboard',
    url: link,
    description: `[Open the game and leaderboard](${link})`,
    fields: [
      { name: 'Top cards', value: cardText.slice(0, 1024), inline: false },
      { name: 'Top wallets', value: walletText.slice(0, 1024), inline: false },
    ],
  });
}

/** Current price, sold count and pals left at this price. */
export function buildPriceMessage(sale, { baseUrl = '' } = {}) {
  const link = playLinkOf(baseUrl);
  const sold = Math.floor(Number(sale?.sold) || 0);
  const total = Math.floor(Number(sale?.total) || 420);
  const price = Number(sale?.priceAlgo) || 0;
  const next = sale?.nextPriceAlgo === null || sale?.nextPriceAlgo === undefined ? null : Number(sale.nextPriceAlgo);
  const fields = [
    { name: 'Price', value: `${price} ALGO`, inline: true },
    { name: 'Sold', value: `${sold} of ${total}`, inline: true },
    { name: 'Left at this price', value: `${Math.floor(Number(sale?.leftAtPrice) || 0)}`, inline: true },
  ];
  if (next !== null) fields.push({ name: 'Next price', value: `${next} ALGO`, inline: false });
  fields.push({ name: 'Open the game', value: `[Adopt a Toke Pal](${link})`, inline: false });
  return infoPayload({
    title: 'Toke Pal price',
    url: link,
    description: sold >= total ? 'All 420 pals are adopted.' : 'Price goes up as pals are adopted.',
    fields,
  });
}

function ephemeral(content) {
  return {
    type: 4, // CHANNEL_MESSAGE_WITH_SOURCE
    data: { content, flags: 64, allowed_mentions: { parse: [] } },
  };
}

export function createDiscordCommands({
  publicKey = '',
  applicationId = '',
  botToken = '',
  guildId = '',
  battles = null,
  seeds = null,
  minter = null,
  store = null,
  gameBaseUrl = '',
  fetchImpl = fetch,
  log = console,
  now = () => Date.now(),
  setTimer = setTimeout,
} = {}) {
  const key = String(publicKey || '').trim();
  const appId = String(applicationId || '').trim();
  const token = cleanBotToken(botToken);
  const guild = SNOWFLAKE.test(String(guildId || '').trim()) ? String(guildId).trim() : '';
  const enabled = HEX64.test(key);
  const canRegister = enabled && SNOWFLAKE.test(appId) && Boolean(token);
  // Card lists per wallet are cached for a minute so autocomplete stays fast
  // and does not call the chain on every key press.
  const walletCardsCache = new Map();
  const WALLET_CARDS_TTL_MS = 60_000;
  const AUTOCOMPLETE_WAIT_MS = 2200;

  function base() {
    return baseUrlOf(gameBaseUrl);
  }

  /** True when Discord accepts the bot token on GET /users/@me. */
  async function tokenAccepted() {
    try {
      const response = await request(`${DISCORD_API}/users/@me`, {
        method: 'GET',
        headers: { Authorization: `Bot ${token}` },
      });
      return Boolean(response?.ok);
    } catch {
      return false;
    }
  }

  async function request(url, options) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    try {
      return await fetchImpl(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  /** Edit the deferred interaction reply. Never logs the interaction token. */
  async function updateOriginal(interaction, payload) {
    const id = String(interaction?.application_id || appId || '');
    const interactionToken = String(interaction?.token || '');
    if (!id || !interactionToken) return false;
    try {
      const response = await request(
        `${DISCORD_API}/webhooks/${id}/${interactionToken}/messages/@original`,
        {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        }
      );
      if (!response?.ok) {
        if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
          log.warn?.('[discord] reply failed with status', response?.status);
        }
        return false;
      }
      return true;
    } catch (err) {
      if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
        log.warn?.(
          '[discord] reply failed:',
          err?.name === 'AbortError' ? 'timeout' : 'network error'
        );
      }
      return false;
    }
  }

  // The server sends the whole list only when it changed. After a successful
  // check or write it saves a signature of the list in the ledger. A later
  // start with the same list sends nothing to Discord at all. Render's free
  // plan wakes often, and a command call on every wake is what burned the
  // small Discord command-route limit.
  // When Discord does need the list, one bulk overwrite (PUT) sends it in a
  // single request. Commands that already exist with the same name keep their
  // id and do not count as new creates toward the daily limit (200 per day).
  // A 429 only waits in this process, for at most one hour. No saved wait
  // crosses a restart, so an old value cannot block a deploy.
  const TRUSTED_WAIT_MS = 60 * 60 * 1000;
  let retryTimer = null;
  let retryAt = 0;

  /** Read a response body as JSON when it is JSON, or short text. */
  async function readBody(response) {
    try {
      const text = await response.text();
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        return { message: text.slice(0, 200) };
      }
    } catch {
      return null;
    }
  }

  /**
   * Wait time Discord asked for: the raw value, its unit and safe milliseconds.
   * Discord documents retry_after in seconds, but some 429 replies send
   * milliseconds in the body, in the headers, or in both (for example 52973
   * for 53 seconds or 61461 for 61 seconds). A whole number of 1000 or more,
   * or any value above one hour, is read as milliseconds. When the reply has
   * more than one value, the shortest wait wins so one odd value cannot stall
   * the start.
   */
  function retryWait(response, body) {
    const headerNumber = (name) => {
      const raw = response?.headers?.get?.(name);
      if (raw === undefined || raw === null || raw === '') return 0;
      const num = Number(raw);
      return Number.isFinite(num) && num > 0 ? num : 0;
    };
    const readSeconds = (value) => {
      if (!Number.isFinite(value) || value <= 0) return null;
      const millis = value > 3600 || (value >= 1000 && Number.isInteger(value));
      return {
        raw: millis ? Math.round(value) : value,
        unit: millis ? 'ms' : 's',
        seconds: millis ? value / 1000 : value,
      };
    };
    const values = [
      readSeconds(Number(body?.retry_after)),
      readSeconds(headerNumber('retry-after')),
      readSeconds(headerNumber('x-ratelimit-reset-after')),
    ].filter(Boolean);
    if (!values.length) {
      return { raw: null, unit: 's', ms: 60_000 };
    }
    const pick = values.reduce((best, item) => (item.seconds < best.seconds ? item : best));
    return {
      raw: pick.raw,
      unit: pick.unit,
      ms: Math.min(Math.max(Math.round(pick.seconds * 1000), 1000), TRUSTED_WAIT_MS),
    };
  }

  /** Keep only the fields we send, so a stored command can be compared. */
  function commandShape(command) {
    return {
      name: String(command?.name || ''),
      description: String(command?.description || ''),
      options: (Array.isArray(command?.options) ? command.options : []).map((option) => ({
        type: option?.type,
        name: option?.name,
        description: option?.description,
        required: Boolean(option?.required),
        autocomplete: Boolean(option?.autocomplete),
      })),
    };
  }

  function sameCommandSent(a, b) {
    return JSON.stringify(commandShape(a)) === JSON.stringify(commandShape(b));
  }

  /** Say why Discord refused a command write. Never shows the token. */
  async function logFailure(status, body) {
    if (process.env.SUPPRESS_ERROR_LOGS === '1') return;
    const bits = [
      body?.message,
      body?.code ? `code ${body.code}` : '',
      body?.errors ? JSON.stringify(body.errors) : '',
    ];
    const reason = bits.filter(Boolean).join(' | ').slice(0, 300);
    let hint = '';
    if (status === 401 || status === 403) {
      const issue = describeBotToken({ token, applicationId: appId, publicKey: key });
      if (issue !== 'ok') {
        hint = ` | DISCORD_BOT_TOKEN ${issue}.`;
      } else if (await tokenAccepted()) {
        hint = ' | Discord accepts the bot token, but refused this command. Check DISCORD_APPLICATION_ID.';
      } else {
        hint = ' | Discord does not accept the bot token. Reset it on the Bot page and save the full new value in Render.';
      }
    }
    if (Number(body?.code) === 30034) {
      hint =
        ' | Daily command create limit (200) is reached. New commands must wait until it resets (midnight UTC).';
    }
    log.warn?.(
      `[discord] command registration failed with status ${status}${reason ? `: ${reason}` : ''}${hint}`
    );
  }

  /** Fixed signature of the command list, to skip Discord when it is unchanged. */
  function commandSignature() {
    return crypto
      .createHash('sha256')
      .update(JSON.stringify(DISCORD_COMMANDS.map(commandShape)))
      .digest('hex');
  }

  function commandScope() {
    return `${appId}:${guild ? `guild:${guild}` : 'global'}`;
  }

  /** Save which command list was last confirmed on Discord. */
  async function saveSynced(signature, scope) {
    if (!store || typeof store.withLock !== 'function') return;
    try {
      await store.withLock(async () => {
        if (!store.state.discord || typeof store.state.discord !== 'object') {
          store.state.discord = { posted: {} };
        }
        store.state.discord.commands = { signature, scope };
        delete store.state.discord.registerRetryAt;
        await store.save();
      });
    } catch {
      /* the next start checks Discord again */
    }
  }

  async function readSynced() {
    if (!store || typeof store.withLock !== 'function') return null;
    try {
      return await store.withLock(() => {
        const saved = store.state?.discord?.commands;
        if (!saved || typeof saved !== 'object') return null;
        return { signature: String(saved.signature || ''), scope: String(saved.scope || '') };
      });
    } catch {
      return null;
    }
  }

  function scheduleRetry(waitMs) {
    if (typeof setTimer !== 'function') return;
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = setTimer(() => {
      retryTimer = null;
      registerCommands().catch(() => {});
    }, waitMs);
    if (typeof retryTimer?.unref === 'function') retryTimer.unref();
  }

  /** Log the wait and try again in this process when it ends. */
  function holdOff(call, response, body) {
    const wait = retryWait(response, body);
    if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
      log.warn?.(
        `[discord] rate limited on ${call}: retry_after ${
          wait.raw === null ? 'not given' : `${wait.raw}${wait.unit}`
        }. Trying again in ${Math.ceil(wait.ms / 1000)} seconds.`
      );
    }
    retryAt = now() + wait.ms;
    scheduleRetry(wait.ms);
    return false;
  }

  /** Create or edit one command once. A 429 is handled by holdOff. */
  async function writeCommand(url, call, method, body) {
    try {
      const response = await request(url, {
        method,
        headers: {
          // Discord bot auth uses the "Bot " scheme, not "Bearer".
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
      if (response?.ok) return { ok: true };
      const payload = await readBody(response);
      if (response?.status === 429) {
        return { ok: false, rateLimited: true, call, response, body: payload };
      }
      await logFailure(response?.status, payload);
      return { ok: false };
    } catch (err) {
      if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
        log.warn?.(
          '[discord] command registration failed:',
          err?.name === 'AbortError' ? 'timeout' : 'network error'
        );
      }
      return { ok: false };
    }
  }

  /** Add missing slash commands and edit changed ones. Needs the bot token. */
  async function registerCommands() {
    if (!canRegister) return false;
    const url = `${DISCORD_API}/applications/${appId}${guild ? `/guilds/${guild}` : ''}/commands`;
    const quiet = process.env.SUPPRESS_ERROR_LOGS === '1';
    const signature = commandSignature();
    const scope = commandScope();
    const synced = await readSynced();
    if (synced && synced.signature === signature && synced.scope === scope) {
      if (!quiet) log.log?.('[discord] commands are already up to date');
      return true;
    }
    const waitLeft = retryAt - now();
    if (waitLeft > 0) {
      if (!quiet) {
        log.warn?.(
          `[discord] command registration is rate limited. Trying again in ${Math.ceil(waitLeft / 1000)} seconds.`
        );
      }
      scheduleRetry(waitLeft);
      return false;
    }
    let existing;
    try {
      const response = await request(url, {
        method: 'GET',
        headers: { Authorization: `Bot ${token}` },
      });
      if (!response?.ok) {
        const body = await readBody(response);
        if (response?.status === 429) return holdOff('GET commands', response, body);
        await logFailure(response?.status, body);
        return false;
      }
      existing = await response.json();
    } catch (err) {
      if (!quiet) {
        log.warn?.(
          '[discord] command registration failed:',
          err?.name === 'AbortError' ? 'timeout' : 'network error'
        );
      }
      return false;
    }
    const known = new Map(
      (Array.isArray(existing) ? existing : []).map((command) => [String(command?.name || ''), command])
    );
    const changed = DISCORD_COMMANDS.filter((command) => {
      const found = known.get(command.name);
      return !found || !sameCommandSent(found, command);
    });
    if (!changed.length) {
      await saveSynced(signature, scope);
      retryAt = 0;
      if (!quiet) log.log?.('[discord] commands are already up to date');
      return true;
    }
    // One PUT sends the full list in one request. Existing commands keep
    // their id and are only edited in place by Discord.
    const result = await writeCommand(url, 'PUT commands', 'PUT', DISCORD_COMMANDS);
    if (result.rateLimited) return holdOff(result.call, result.response, result.body);
    if (!result.ok) return false;
    await saveSynced(signature, scope);
    retryAt = 0;
    if (!quiet) log.log?.('[discord] commands registered');
    return true;
  }

  function requireWallet(options, userId) {
    const wallet = String(options?.wallet || '').trim();
    if (wallet) return wallet;
    const linked = linkedWallet(store, userId);
    if (linked) return linked;
    throw new AppError(
      400,
      'Add the wallet that holds the card, or run /link to link your wallet once.',
      'BAD_ADDRESS'
    );
  }

  async function cardsInWallet(wallet) {
    const hit = walletCardsCache.get(wallet);
    if (hit && hit.expires > now()) return hit.cards;
    if (!battles || typeof battles.walletCards !== 'function') return [];
    const result = await battles.walletCards({ address: wallet });
    const cards = Array.isArray(result?.cards) ? result.cards : Array.isArray(result) ? result : [];
    walletCardsCache.set(wallet, { cards, expires: now() + WALLET_CARDS_TTL_MS });
    if (walletCardsCache.size > 200) {
      const oldest = walletCardsCache.keys().next().value;
      if (oldest !== undefined) walletCardsCache.delete(oldest);
    }
    return cards;
  }

  /** Autocomplete for the card option: list cards the wallet holds on chain. */
  async function handleAutocomplete(interaction) {
    const options = Array.isArray(interaction?.data?.options) ? interaction.data.options : [];
    const focused = options.find((item) => item?.focused);
    if (!focused || focused.name !== 'card') {
      return { status: 200, body: { type: 8, data: { choices: [] } }, done: null };
    }
    const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
    const typedWallet = String(options.find((item) => item?.name === 'wallet')?.value ?? '').trim();
    const wallet = typedWallet || linkedWallet(store, userId);
    const typed = String(focused.value ?? '')
      .trim()
      .toLowerCase()
      .replace(/^#/, '');
    let choices = [];
    if (wallet) {
      const cards = await withWait(cardsInWallet(wallet), AUTOCOMPLETE_WAIT_MS, []);
      choices = (Array.isArray(cards) ? cards : [])
        .filter((card) => {
          if (!typed) return true;
          const id = String(card.tokenId);
          const label = `${card.name || ''} ${card.pal || ''}`.toLowerCase();
          return id.startsWith(typed) || label.includes(typed);
        })
        .slice(0, 25)
        .map((card) => ({
          name: `#${card.tokenId} ${card.pal || card.name || 'Toke Pal'} · Lv ${Math.max(1, Math.floor(Number(card.level) || 1))}`.slice(0, 100),
          value: String(card.tokenId),
        }));
    }
    return { status: 200, body: { type: 8, data: { choices } }, done: null };
  }

  async function runCommand(name, options, userId) {
    if (name === 'link') {
      if (!userId) {
        throw new AppError(400, 'Use /link in a Discord server or DM with a user account.', 'BAD_DISCORD_USER');
      }
      const { code, expiresAt } = await createLinkCode({ store, discordUserId: userId, now });
      return buildLinkMessage({ code, expiresAt, baseUrl: base(), now });
    }
    if (BATTLE_COMMANDS.has(name)) {
      if (!battles) throw new Error('Battle service is not ready.');
      if (!userId) {
        throw new AppError(400, `Use /${name} in a Discord server or DM with a user account.`, 'BAD_DISCORD_USER');
      }
      const wallet = requireWallet(options, userId);
      const view = await battles.startBattle({
        address: wallet,
        tokenId: cardNumber(options.card),
        mode: name === 'battle' ? 'normal' : name,
        baseUrl: base(),
        discordUserId: userId,
      });
      return buildBattleMessage(view, { baseUrl: base(), now });
    }
    if (name === 'pal' || name === 'care') {
      if (!battles || typeof battles.cardStatus !== 'function') {
        throw new Error('Pal service is not ready.');
      }
      const status = await battles.cardStatus({
        address: requireWallet(options, userId),
        tokenId: cardNumber(options.card),
      });
      return name === 'pal'
        ? buildPalMessage(status, { baseUrl: base() })
        : buildCareMessage(status, { baseUrl: base(), now });
    }
    if (name === 'seeds') {
      if (!seeds || typeof seeds.profileFor !== 'function') throw new Error('Seed service is not ready.');
      const profile = await seeds.profileFor(requireWallet(options, userId));
      return buildSeedsMessage(profile, { baseUrl: base() });
    }
    if (name === 'leaderboard') {
      if (!battles) throw new Error('Leaderboard is not ready.');
      return buildLeaderboardMessage(await battles.leaderboard(), { baseUrl: base() });
    }
    if (name === 'price') {
      if (!minter || typeof minter.saleInfo !== 'function') throw new Error('Sale is not ready.');
      return buildPriceMessage(minter.saleInfo(), { baseUrl: base() });
    }
    return buildHelpMessage({ baseUrl: base() });
  }

  function handleCommand(interaction) {
    const name = String(interaction?.data?.name || '').trim().toLowerCase();
    if (!COMMAND_NAMES.has(name)) {
      return {
        status: 200,
        body: ephemeral('Use /help to see the Toke Pals commands.'),
        done: null,
      };
    }
    const options = {};
    for (const option of interaction?.data?.options || []) {
      if (option && option.name) options[option.name] = option.value;
    }
    const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
    // Defer first: Discord needs an answer within 3 seconds, and the
    // ownership check or chain lookup can take longer. /link answers in private.
    const deferred = name === 'link' ? { type: 5, data: { flags: 64 } } : { type: 5 };
    const done = (async () => {
      let payload;
      try {
        payload = await runCommand(name, options, userId);
      } catch (err) {
        payload = errorPayload(
          errorMessage(err),
          BATTLE_COMMANDS.has(name) ? 'Battle stopped' : 'Toke Pals'
        );
      }
      await updateOriginal(interaction, payload);
    })();
    return { status: 200, body: deferred, done };
  }

  function handleComponent(interaction) {
    const customId = String(interaction?.data?.custom_id || '');
    const [prefix, kind, code, battleId] = customId.split(':');
    const action = ACTION_CODES[code];
    const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
    if (`${prefix}:${kind}` !== BUTTON_PREFIX || !action || !battleId) {
      return {
        status: 200,
        body: ephemeral('This button is not valid. Use /battle to start a new fight.'),
        done: null,
      };
    }
    // Refuse other users and finished battles before editing the shared message.
    if (
      !battles ||
      !userId ||
      typeof battles.canActInDiscord !== 'function' ||
      !battles.canActInDiscord({ battleId, discordUserId: userId })
    ) {
      return {
        status: 200,
        body: ephemeral('This battle is not yours or it has ended. Use /battle to start a new fight.'),
        done: null,
      };
    }
    const done = (async () => {
      let payload;
      try {
        const view = await battles.actDiscordBattle({
          battleId,
          action,
          discordUserId: userId,
          baseUrl: base(),
        });
        payload = buildBattleMessage(view, {
          baseUrl: base(),
          seedReward: view.seedReward || null,
          totalXp: Number(view.totalXp) || 0,
          lines: Array.isArray(view.lines) ? view.lines : [],
          now,
        });
      } catch (err) {
        payload = errorPayload(errorMessage(err));
      }
      await updateOriginal(interaction, payload);
    })();
    return { status: 200, body: { type: 6 }, done };
  }

  /**
   * Check the signature and route one Discord interaction. Returns the JSON
   * answer for Discord at once; longer work runs in `done`.
   */
  async function handleInteraction({ signature = '', timestamp = '', rawBody = Buffer.alloc(0) } = {}) {
    if (!enabled) {
      return { status: 503, body: { error: 'Discord commands are not set up.' }, done: null };
    }
    if (!verifyDiscordRequest({ publicKey: key, signature, timestamp, rawBody })) {
      return { status: 401, body: { error: 'invalid request signature' }, done: null };
    }
    const bodyBuffer = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody || '');
    let interaction;
    try {
      interaction = JSON.parse(bodyBuffer.toString('utf8'));
    } catch {
      return { status: 400, body: { error: 'bad request' }, done: null };
    }
    if (!interaction || typeof interaction !== 'object') {
      return { status: 400, body: { error: 'bad request' }, done: null };
    }
    const type = Number(interaction.type);
    if (type === 1) return { status: 200, body: { type: 1 }, done: null };
    if (type === 2) return handleCommand(interaction);
    if (type === 3) return handleComponent(interaction);
    if (type === 4) return handleAutocomplete(interaction);
    return {
      status: 200,
      body: ephemeral('This Discord request is not supported.'),
      done: null,
    };
  }

  return {
    enabled,
    canRegister,
    commandScope: guild ? 'guild' : 'global',
    handleInteraction,
    registerCommands,
  };
}
