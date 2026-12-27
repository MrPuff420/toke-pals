import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const NETWORKS = {
  testnet: {
    key: 'testnet',
    label: 'TestNet',
    chainId: 416002,
    algodServer: 'https://testnet-api.4160.nodely.dev',
    // Public backup nodes, tried in order when the main node is down or out
    // of free quota. The Render free plan shares its outbound IP with other
    // apps, so the free Nodely quota can run out. dRPC's TestNet host is
    // backed by the same Nodely quota, so the AlgoNode legacy hosts come first.
    algodFallbacks: [
      'https://testnet-api.algonode.cloud',
      'https://testnet-api.algonode.xyz',
      'https://testnet-api.algonode.network',
      'https://algorand-testnet.drpc.org',
      'https://algorand-testnet-algod.gateway.tatum.io',
    ],
    tatumServer: 'https://algorand-testnet-algod.gateway.tatum.io',
    algodPort: 443,
    indexerServer: 'https://testnet-idx.4160.nodely.dev',
    indexerFallbacks: [
      'https://testnet-idx.algonode.cloud',
      'https://testnet-idx.algonode.xyz',
      'https://testnet-idx.algonode.network',
    ],
    explorerBase: 'https://testnet.explorer.perawallet.app',
    faucetUrl: 'https://bank.testnet.algorand.network/',
    seedAssetId: 781911512,
  },
  mainnet: {
    key: 'mainnet',
    label: 'MainNet',
    chainId: 416001,
    algodServer: 'https://mainnet-api.4160.nodely.dev',
    algodFallbacks: [
      'https://mainnet-api.algonode.cloud',
      'https://mainnet-api.algonode.xyz',
      'https://mainnet-api.algonode.network',
      'https://algorand-mainnet-algod.gateway.tatum.io',
    ],
    tatumServer: 'https://algorand-mainnet-algod.gateway.tatum.io',
    algodPort: 443,
    indexerServer: 'https://mainnet-idx.4160.nodely.dev',
    indexerFallbacks: [
      'https://mainnet-idx.algonode.cloud',
      'https://mainnet-idx.algonode.xyz',
      'https://mainnet-idx.algonode.network',
    ],
    explorerBase: 'https://explorer.perawallet.app',
    faucetUrl: null,
    seedAssetId: 1262355871,
  },
};

/**
 * Trim an env value and tolerate a pasted `KEY="value"` line: drop a leading
 * key name and matching outer quotes. Real values are left unchanged.
 */
function cleanEnvValue(value) {
  if (value === undefined || value === null) return '';
  let text = String(value).trim();
  const prefixed = /^[A-Z][A-Z0-9_]*\s*=\s*([\s\S]*)$/.exec(text);
  if (prefixed) text = prefixed[1].trim();
  if (
    text.length >= 2 &&
    ((text.startsWith('"') && text.endsWith('"')) || (text.startsWith("'") && text.endsWith("'")))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text;
}

function cleanUrl(value) {
  if (!value) return '';
  return cleanEnvValue(value).replace(/\/+$/, '');
}

/** Base price for the first price group in microAlgos. Default is 5 ALGO. */
function parsePrice(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 5_000_000;
  const price = Number(value);
  if (!Number.isInteger(price) || price <= 0) {
    throw new Error(`SALE_PRICE_MICRO_ALGOS must be a positive whole number of microAlgos (got "${value}").`);
  }
  return price;
}

/** Positive whole number from env, with a default. */
function parsePositiveInt(value, fallback, name) {
  if (value === undefined || value === null || String(value).trim() === '') return fallback;
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`${name} must be a positive whole number (got "${value}").`);
  }
  return parsed;
}

export function loadConfig(env = process.env) {
  const networkKey = String(env.ALGORAND_NETWORK || 'testnet').trim().toLowerCase();
  const base = NETWORKS[networkKey];
  if (!base) {
    throw new Error(`ALGORAND_NETWORK must be "testnet" or "mainnet" (got "${networkKey}")`);
  }

  const tatumKey = cleanEnvValue(env.TATUM_API_KEY);
  const explicitServer = cleanUrl(env.ALGOD_SERVER);
  const customServer = explicitServer;
  const algodServer = customServer || base.algodServer;
  const usesTatum = Boolean(base.tatumServer) && algodServer === base.tatumServer;
  const rawApiKey = cleanEnvValue(env.ALGOD_API_KEY) || (usesTatum ? tatumKey : '');
  const rawApiKeyHeader = cleanEnvValue(env.ALGOD_API_KEY_HEADER);
  const algodApiKeyHeader = /^[A-Za-z0-9-]+$/.test(rawApiKeyHeader) ? rawApiKeyHeader : 'x-api-key';
  const primaryHasCredentials = Boolean(env.ALGOD_TOKEN || rawApiKey);
  const publicFallbacks = Array.isArray(base.algodFallbacks) ? base.algodFallbacks : [];
  const keyedTatumFallback = Boolean(
    tatumKey && base.tatumServer && !usesTatum && !primaryHasCredentials
  );
  let defaultPort = base.algodPort;
  try {
    const parsed = new URL(algodServer);
    if (customServer) {
      defaultPort = parsed.port ? Number(parsed.port) : parsed.protocol === 'http:' ? 80 : 443;
    }
  } catch {
    throw new Error(`ALGOD_SERVER is not a valid URL: ${algodServer}`);
  }

  const port = Number(env.PORT || 3000);
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PORT must be a valid port number (got "${env.PORT}")`);
  }

  const dataFile = env.DATA_FILE
    ? path.resolve(env.DATA_FILE)
    : path.join(ROOT, 'data', 'mints.json');

  return {
    root: ROOT,
    port,
    network: {
      ...base,
      algodServer,
      // Free public nodes come first. A Tatum key is a keyed backup: the key
      // goes only to Tatum, never to the free hosts, and free hosts are tried
      // again automatically when their cooldown ends. Explicit primary
      // credentials stay isolated on that primary node.
      algodFallbacks: (primaryHasCredentials
        ? []
        : publicFallbacks.filter(
            (url) => url !== algodServer && !(keyedTatumFallback && url === base.tatumServer)
          )),
      algodKeyedFallbacks: (keyedTatumFallback
        ? [{ server: base.tatumServer, apiKey: tatumKey, header: 'x-api-key' }]
        : []),
      algodPort: env.ALGOD_PORT ? Number(env.ALGOD_PORT) : defaultPort,
      algodToken: env.ALGOD_TOKEN || '',
      algodApiKey: rawApiKey,
      algodApiKeyHeader,
      customNode: Boolean(customServer),
      indexerServer: cleanUrl(env.INDEXER_SERVER) || base.indexerServer,
      indexerFallbacks: cleanUrl(env.INDEXER_SERVER) ? [] : base.indexerFallbacks,
    },
    publicBaseUrl: cleanUrl(env.PUBLIC_BASE_URL),
    // Discord webhook for game news posts. Empty or invalid means no posts.
    discordWebhookUrl: cleanEnvValue(env.DISCORD_WEBHOOK_URL),
    // Discord bot for the /battle slash command. The public key verifies
    // incoming interactions. The app id and bot token register the command.
    discordPublicKey: cleanEnvValue(env.DISCORD_PUBLIC_KEY),
    discordApplicationId: cleanEnvValue(env.DISCORD_APPLICATION_ID),
    discordBotToken: cleanEnvValue(env.DISCORD_BOT_TOKEN),
    discordGuildId: cleanEnvValue(env.DISCORD_GUILD_ID),
    treasuryMnemonic: String(env.TREASURY_MNEMONIC || '').trim(),
    salePriceMicroAlgos: parsePrice(env.SALE_PRICE_MICRO_ALGOS),
    // Seed token: 1 game seed = 1 seed token. A withdrawal needs at least
    // seedClaimThreshold unclaimed seeds. Default asset per network:
    // TestNet 781911512, MainNet 1262355871.
    seedAssetId: parsePositiveInt(env.SEED_ASSET_ID, base.seedAssetId, 'SEED_ASSET_ID'),
    seedClaimThreshold: parsePositiveInt(env.SEED_CLAIM_THRESHOLD, 1000, 'SEED_CLAIM_THRESHOLD'),
    // Seed reports per wallet: a burst, then a steady refill per minute.
    seedRateBurst: parsePositiveInt(env.SEED_RATE_BURST, 10, 'SEED_RATE_BURST'),
    seedRatePerMinute: parsePositiveInt(env.SEED_RATE_PER_MINUTE, 15, 'SEED_RATE_PER_MINUTE'),
    upstash: {
      url: cleanUrl(env.UPSTASH_REDIS_REST_URL),
      token: cleanEnvValue(env.UPSTASH_REDIS_REST_TOKEN),
      key: String(env.LEDGER_KEY || 'toke-pals:ledger').trim() || 'toke-pals:ledger',
    },
    dataFile,
  };
}
