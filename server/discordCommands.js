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

const DISCORD_API = 'https://discord.com/api/v10';
const DEFAULT_BASE_URL = 'https://toke-pals.onrender.com';
const PLAY_PATH = '/play';
const WEBHOOK_TIMEOUT_MS = 8000;
const BUTTON_PREFIX = 'tp:b';
const ACTION_CODES = Object.freeze({ a: 'attack', g: 'guard', m: 'move' });
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const HEX64 = /^[0-9a-f]{64}$/i;
const HEX128 = /^[0-9a-f]{128}$/i;
const SNOWFLAKE = /^\d{17,20}$/;
const TOKEN_JUNK = /[^A-Za-z0-9._+/-]/g;
const AUTH_MARK = 'bot-auth-2';

/** Short safe fingerprint of the token, to compare values across resets. */
export function tokenFingerprint(value) {
  const text = String(value || '');
  if (!text) return 'none';
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 8);
}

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

/** Slash command definition, registered with the Discord API on startup. */
export const BATTLE_COMMAND = Object.freeze({
  name: 'battle',
  description: 'Battle your Toke Pal NFT. Wins add XP and show on the website leaderboard.',
  options: [
    {
      type: 4, // INTEGER
      name: 'card',
      description: 'Your Toke Pal number (1 to 420).',
      required: true,
      min_value: 1,
      max_value: 420,
    },
    {
      type: 3, // STRING
      name: 'wallet',
      description: 'The Algorand wallet that holds this card.',
      required: true,
    },
  ],
});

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
  return text || DEFAULT_BASE_URL;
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
  description.push(`Arena: ${view?.arena || 'unknown'} · Round ${Math.max(1, Number(view?.round) || 1)}`);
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

function errorPayload(message) {
  return {
    allowed_mentions: { parse: [] },
    embeds: [
      {
        title: 'Battle stopped',
        description: String(message || 'Something went wrong. Please try again.').slice(0, 500),
        color: 0xef4444,
        footer: { text: 'Toke Pals' },
      },
    ],
    components: [],
  };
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
  publicBaseUrl = '',
  fetchImpl = fetch,
  log = console,
  now = () => Date.now(),
} = {}) {
  const key = String(publicKey || '').trim();
  const appId = String(applicationId || '').trim();
  const token = cleanBotToken(botToken);
  const guild = SNOWFLAKE.test(String(guildId || '').trim()) ? String(guildId).trim() : '';
  const enabled = HEX64.test(key);
  const canRegister = enabled && SNOWFLAKE.test(appId) && Boolean(token);

  function base() {
    return baseUrlOf(publicBaseUrl);
  }

  /** Safe check of the bot token itself. Never logs the token. */
  async function probeToken() {
    try {
      const response = await request(`${DISCORD_API}/users/@me`, {
        method: 'GET',
        headers: { Authorization: `Bot ${token}` },
      });
      if (response?.ok) {
        let body = null;
        try {
          body = await response.json();
        } catch {
          body = null;
        }
        const botId = String(body?.id || '');
        if (SNOWFLAKE.test(botId) && botId !== appId) {
          return `token is for app ${botId}, not ${appId}`;
        }
        return 'token is valid';
      }
      return `token rejected by Discord (${response?.status})`;
    } catch {
      return 'token check failed';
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

  /** Register the /battle slash command. Needs the bot token. */
  async function registerCommands() {
    if (!canRegister) return false;
    const url = `${DISCORD_API}/applications/${appId}${guild ? `/guilds/${guild}` : ''}/commands`;
    try {
      const response = await request(url, {
        method: 'PUT',
        headers: {
          // Discord bot auth uses the "Bot " scheme, not "Bearer".
          Authorization: `Bot ${token}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify([BATTLE_COMMAND]),
      });
      if (!response?.ok) {
        if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
          let reason = '';
          try {
            const body = await response.json();
            const bits = [body?.message, body?.code ? `code ${body.code}` : '', body?.errors ? JSON.stringify(body.errors) : ''];
            reason = bits.filter(Boolean).join(' | ').slice(0, 300);
          } catch {
            reason = '';
          }
          let hint = '';
          if (response?.status === 401 || response?.status === 403) {
            const issue = describeBotToken({ token, applicationId: appId, publicKey: key });
            const probe = await probeToken();
            hint =
              issue === 'ok'
                ? ` | DISCORD_BOT_TOKEN ${issue} (fp ${tokenFingerprint(token)}, ${probe}), but Discord refused the command.`
                : ` | DISCORD_BOT_TOKEN ${issue}.`;
          }
          log.warn?.(
            `[discord] /battle registration failed with status ${response?.status}${reason ? `: ${reason}` : ''}${hint} [${AUTH_MARK}]`
          );
        }
        return false;
      }
      if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
        log.log?.(`[discord] /battle command registered (fp ${tokenFingerprint(token)}) [${AUTH_MARK}]`);
      }
      return true;
    } catch (err) {
      if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
        log.warn?.(
          '[discord] /battle registration failed:',
          err?.name === 'AbortError' ? 'timeout' : 'network error'
        );
      }
      return false;
    }
  }

  function handleCommand(interaction) {
    const name = String(interaction?.data?.name || '');
    if (name !== 'battle') {
      return {
        status: 200,
        body: ephemeral('Use /battle to fight with your Toke Pal.'),
        done: null,
      };
    }
    const options = {};
    for (const option of interaction?.data?.options || []) {
      if (option && option.name) options[option.name] = option.value;
    }
    const userId = String(interaction?.member?.user?.id || interaction?.user?.id || '').trim();
    // Defer first: Discord needs an answer within 3 seconds, and the
    // ownership check or seed reward can take longer.
    const done = (async () => {
      let payload;
      try {
        if (!battles) throw new Error('Battle service is not ready.');
        if (!userId) {
          throw new AppError(400, 'Use /battle in a Discord server or DM with a user account.', 'BAD_DISCORD_USER');
        }
        const card = Number(options.card);
        const wallet = String(options.wallet || '').trim();
        if (!wallet) {
          throw new AppError(400, 'Add the Algorand wallet that holds the card.', 'BAD_ADDRESS');
        }
        const view = await battles.startBattle({
          address: wallet,
          tokenId: card,
          mode: 'normal',
          baseUrl: base(),
          discordUserId: userId,
        });
        payload = buildBattleMessage(view, { baseUrl: base(), now });
      } catch (err) {
        payload = errorPayload(errorMessage(err));
      }
      await updateOriginal(interaction, payload);
    })();
    return { status: 200, body: { type: 5 }, done };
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
  function handleInteraction({ signature = '', timestamp = '', rawBody = Buffer.alloc(0) } = {}) {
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
    return {
      status: 200,
      body: ephemeral('This Discord request is not supported.'),
      done: null,
    };
  }

  return {
    enabled,
    canRegister,
    handleInteraction,
    registerCommands,
  };
}
