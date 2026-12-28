import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import express from 'express';
import {
  accountFromMnemonic,
  createAlgod,
  createIndexer,
  getAccountAssets,
  getAccountHoldings,
  getAccountSummary,
  getAssetInfo,
  isValidAddress,
  friendlyNodeError,
} from './algorand.js';
import { Collection, TOTAL_SUPPLY } from './collection.js';
import { MASTERY_MAX } from '../shared/mastery.js';
import { loadConfig, ROOT } from './config.js';
import { AppError, errorPayload } from './errors.js';
import { createMinter } from './mint.js';
import { createBattleManager, BATTLE_WIN_SEEDS, BATTLE_WIN_SEEDS_BY_LEVEL } from './battles.js';
import { createSeedKeeper } from './seeds.js';
import { createStore, createUpstashRemote } from './store.js';
import { createDiscordNotifier, runDiscordSchedule, DISCORD_SCHEDULE_MS } from './discord.js';
import { createDiscordCommands, cleanBotToken, describeBotToken } from './discordCommands.js';
import { prepareDiscordLink, confirmDiscordLink } from './discordLink.js';

// A buyer pays the price, locks 0.1 ALGO as the NFT min balance, and pays
// 0.002 ALGO in network fees for the payment and the opt-in.
const BUYER_OPT_IN_LOCK_MICRO = 100000;
const BUYER_FEES_MICRO = 2000;

/** Accept only a bare http(s) origin, for example https://nugz.example.com. */
function normalizeOrigin(value) {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const parsed = new URL(value.trim());
    if (!['http:', 'https:'].includes(parsed.protocol)) return null;
    if (parsed.username || parsed.password) return null;
    if (parsed.pathname !== '/' && parsed.pathname !== '') return null;
    if (parsed.search || parsed.hash) return null;
    return parsed.origin;
  } catch {
    return null;
  }
}

/** True when a node URL hosts the Tatum gateway. */
function isTatumUrl(value) {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === 'tatum.io' || host.endsWith('.tatum.io');
  } catch {
    return false;
  }
}

/** Safe node status for the config endpoint: provider names and key flags, never keys. */
function nodeStatus(config) {
  const primaryTatum = isTatumUrl(config.network.algodServer);
  const keyedTatum = (config.network.algodKeyedFallbacks || []).some((item) => isTatumUrl(item.server));
  return {
    provider: primaryTatum ? 'Tatum' : config.network.customNode ? 'Custom' : 'Public Nodely',
    keyed: Boolean(config.network.algodApiKey || config.network.algodToken),
    fallback: keyedTatum ? 'Tatum' : null,
    fallbackKeyed: keyedTatum,
  };
}

function originFromReferer(value) {
  if (!value) return null;
  try {
    return normalizeOrigin(new URL(String(value)).origin);
  } catch {
    return null;
  }
}

/**
 * Public origin for NFT links. Priority:
 *   1. PUBLIC_BASE_URL (operator-controlled)
 *   2. origin sent by the browser (handles reverse proxies and previews)
 *   3. browser Origin / Referer headers
 *   4. request host headers
 */
function requestBaseUrl(req, config, suppliedBase) {
  if (config.publicBaseUrl) return config.publicBaseUrl;
  const supplied = normalizeOrigin(suppliedBase);
  if (supplied) return supplied;
  const fromOrigin = normalizeOrigin(req.headers.origin);
  if (fromOrigin) return fromOrigin;
  const fromReferer = originFromReferer(req.headers.referer);
  if (fromReferer) return fromReferer;

  const first = (value) => String(value || '').split(',')[0].trim();
  const proto = first(req.headers['x-forwarded-proto']) || req.protocol || 'https';
  const host = first(req.headers['x-forwarded-host']) || req.get('host');
  if (!host) throw new AppError(500, 'Cannot determine the public URL of this app.', 'NO_HOST');
  const base = `${proto}://${host}`.replace(/\/+$/, '');
  const normalized = normalizeOrigin(base);
  if (!normalized) throw new AppError(500, 'Cannot determine the public URL of this app.', 'NO_HOST');
  return normalized;
}

export function createApp({
  config,
  collection,
  minter,
  algod,
  seeds,
  battles,
  store,
  discordCommands = null,
}) {
  const app = express();
  // Remember the public origin that the browser reports when PUBLIC_BASE_URL
  // is not set. The reverse proxy may rewrite Host to an internal address.
  let learnedBaseUrl = null;
  const distDir = path.join(config.root || ROOT, 'dist');
  app.disable('x-powered-by');
  app.set('trust proxy', true);
  app.use(
    express.json({
      limit: '256kb',
      verify: (req, res, buf) => {
        req.rawBody = buf;
      },
    })
  );

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
    next();
  });

  // ----- public API -----
  app.get('/api/config', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!config.publicBaseUrl) {
      const hinted = normalizeOrigin(String(req.query.base || ''));
      if (hinted) learnedBaseUrl = hinted;
    }
    // Read the latest online ledger so newly minted pals show up at once.
    const sale = store ? await store.withLock(() => minter.saleInfo()) : minter.saleInfo();
    res.json({
      network: {
        key: config.network.key,
        label: config.network.label,
        chainId: config.network.chainId,
        explorerBase: config.network.explorerBase,
        faucetUrl: config.network.faucetUrl,
        node: nodeStatus(config),
      },
      total: collection.total,
      mintCostMicroAlgos: String(sale.priceMicroAlgos),
      requiredSpendableMicroAlgos: String(
        sale.priceMicroAlgos + BUYER_OPT_IN_LOCK_MICRO + BUYER_FEES_MICRO
      ),
      sale,
      seeds: {
        assetId: String(config.seedAssetId),
        threshold: config.seedClaimThreshold,
      },
      battle: {
        winSeeds: BATTLE_WIN_SEEDS,
        winSeedsByLevel: BATTLE_WIN_SEEDS_BY_LEVEL,
        maxLevel: MASTERY_MAX,
      },
      publicBaseUrl: config.publicBaseUrl || null,
      metadataBase: config.publicBaseUrl || learnedBaseUrl || null,
      assetUrlMaxBytes: 96,
      collection: {
        name: collection.data.name,
        unitName: collection.data.unitName,
        total: collection.total,
        width: collection.data.width,
        height: collection.data.height,
      },
    });
  });

  app.get('/api/collection', (req, res) => {
    res.set('Cache-Control', 'public, max-age=300');
    res.json({
      ...collection.summary(),
      tokens: collection.publicTokens(),
    });
  });

  app.get('/api/state', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await minter.getState());
  });

  app.post('/api/mint/prepare', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    if (!config.publicBaseUrl) learnedBaseUrl = baseUrl;
    res.json(await minter.prepare({ address: body.address, baseUrl }));
  });

  app.post('/api/mint/submit', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await minter.submit({ attemptId: body.attemptId, signedTxns: body.signedTxns, signedTxn: body.signedTxn }));
  });

  app.post('/api/mint/cancel', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await minter.cancel({ attemptId: body.attemptId }));
  });

  app.get('/api/account/:address', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const address = String(req.params.address || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    try {
      res.json(await getAccountSummary(algod, address));
    } catch (err) {
      throw new AppError(
        502,
        `Could not read the wallet balance from the Algorand node: ${friendlyNodeError(err)}`,
        'NODE_UNAVAILABLE'
      );
    }
  });

  // Cards the wallet really holds on chain, so game perks follow the NFT
  // after a transfer. Only minted Toke Pal asset ids count.
  app.get('/api/holdings/:address', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const address = String(req.params.address || '').trim();
    if (!isValidAddress(address)) {
      throw new AppError(400, 'That is not a valid Algorand address.', 'BAD_ADDRESS');
    }
    let assetIds;
    try {
      assetIds = await getAccountAssets(algod, address);
    } catch (err) {
      throw new AppError(
        502,
        `Could not read the wallet assets from the Algorand node: ${friendlyNodeError(err)}`,
        'NODE_UNAVAILABLE'
      );
    }
    res.json(await minter.holdingsFor(address, assetIds));
  });

  // ----- card progress and AI battles -----
  app.get('/api/leaderboard', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.leaderboard());
  });

  app.get('/api/holder/:tokenId', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.holderForToken(req.params.tokenId));
  });

  app.get('/api/progress', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.progressFor(req.query.address));
  });

  app.post('/api/progress/xp', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.addXp({
        address: body.address,
        tokenId: body.tokenId,
        amount: body.amount,
        baseUrl,
      })
    );
  });

  app.post('/api/progress/run', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(
      await battles.saveRun({
        address: body.address,
        tokenId: body.tokenId,
        run: body.run,
      })
    );
  });

  app.post('/api/progress/run-lost', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(
      await battles.reportRunLost({
        address: body.address,
        tokenId: body.tokenId,
      })
    );
  });

  app.post('/api/battle/fight', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.fight({
        address: body.address,
        tokenId: body.tokenId,
        baseUrl,
      })
    );
  });

  // Interactive battle: start a fight, then send one action per round.
  app.post('/api/battle/start', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.startBattle({
        address: body.address,
        tokenId: body.tokenId,
        tokenIds: body.tokenIds,
        mode: body.mode,
        arena: body.arena,
        baseUrl,
      })
    );
  });

  app.post('/api/battle/act', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.actBattle({
        address: body.address,
        battleId: body.battleId,
        action: body.action,
        baseUrl,
      })
    );
  });

  // This week's rival and today's puzzle tables.
  app.get('/api/battle/weekly', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.weeklyState({ address: req.query.address }));
  });

  app.get('/api/battle/daily', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.dailyState({ address: req.query.address }));
  });

  // Care for an owned card: Poke, Treat or Pet.
  app.post('/api/care', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.care({
        address: body.address,
        tokenId: body.tokenId,
        action: body.action,
        baseUrl,
      })
    );
  });

  // Care for a card still in the box in the home-screen pal pod. No wallet needed.
  app.post('/api/care/pod', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(
      await battles.podCare({
        tokenId: body.tokenId,
        action: body.action,
        visitor: body.visitor,
      })
    );
  });

  app.post('/api/progress/chain', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    const baseUrl = requestBaseUrl(req, config, body.baseUrl);
    res.json(
      await battles.retryChain({
        address: body.address,
        tokenId: body.tokenId,
        baseUrl,
      })
    );
  });

  // ----- weekly Battle Royal -----
  app.get('/api/royal', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await battles.royalState({ address: req.query.address }));
  });

  app.post('/api/royal/prepare', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await battles.prepareRoyalEntry({ address: body.address, tokenId: body.tokenId }));
  });

  app.post('/api/royal/enter', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(
      await battles.enterRoyal({
        address: body.address,
        tokenId: body.tokenId,
        signedTxn: body.signedTxn,
      })
    );
  });

  // ----- wallet seed profile and seed token withdrawals -----
  app.get('/api/profile/:address', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json(await seeds.profileFor(req.params.address));
  });

  app.post('/api/profile/:address/seeds', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await seeds.addSeeds(req.params.address, body.amount));
  });

  app.post('/api/seeds/claim/prepare', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await seeds.prepareClaim({ address: body.address }));
  });

  app.post('/api/seeds/claim/submit', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await seeds.submitClaim({ claimId: body.claimId, signedTxns: body.signedTxns }));
  });

  app.post('/api/seeds/claim/cancel', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await seeds.cancelClaim({ claimId: body.claimId }));
  });

  // ----- NFT media and ARC-3 metadata (the URLs stored in each ASA) -----
  app.get('/a/:file', (req, res) => {
    const match = /^(\d{1,3})\.png$/.exec(String(req.params.file));
    const id = match ? Number(match[1]) : 0;
    if (!id || id > collection.total || !collection.getToken(id)) {
      throw new AppError(404, 'Piece not found.', 'NOT_FOUND');
    }
    const file = path.join(collection.artDir, `${id}.png`);
    if (!fs.existsSync(file)) {
      throw new AppError(404, 'Art file not found. Run: npm run generate', 'ART_MISSING');
    }
    // Versioned URLs (?v=<art hash>) can stay cached for a year. The bare URL
    // used in ARC-3 metadata revalidates, so rebuilt card art is never stuck.
    res.set(
      'Cache-Control',
      req.query.v ? 'public, max-age=31536000, immutable' : 'public, max-age=300'
    );
    res.set('Access-Control-Allow-Origin', '*');
    res.type('png').sendFile(file);
  });

  app.get('/m/:file', (req, res) => {
    const match = /^(\d{1,3})\.json$/.exec(String(req.params.file));
    const id = match ? Number(match[1]) : 0;
    const token = id ? collection.getToken(id) : null;
    if (!token) throw new AppError(404, 'Metadata not found.', 'NOT_FOUND');
    // A minted (or pending) token always serves the same origin that was
    // committed in its ASA metadata hash. Other tokens use the public origin.
    const baseUrl =
      minter.metadataBaseForToken(id) ||
      config.publicBaseUrl ||
      learnedBaseUrl ||
      requestBaseUrl(req, config);
    const metadata = collection.buildMetadata(id, baseUrl);
    const body = Buffer.from(JSON.stringify(metadata), 'utf8');
    res.set('Cache-Control', 'public, max-age=300');
    res.set('Access-Control-Allow-Origin', '*');
    res.type('application/json; charset=utf-8');
    res.send(body);
  });

  // ----- admin overview: collection, games and treasury holdings (read only) -----
  app.get('/api/admin/overview', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const snapshot = await store.withLock(() => {
      const sale = minter.saleInfo();
      const mints = [...(store.state.mints?.real || [])];
      const ownerSet = new Set();
      for (const record of mints) {
        const owner = String(record?.owner || '').trim();
        if (owner) ownerSet.add(owner);
      }
      const latestSaleRecord = mints.reduce(
        (latest, record) =>
          !latest || String(record?.mintedAt || '') > String(latest?.mintedAt || '') ? record : latest,
        null
      );

      let rankedCards = 0;
      let totalXp = 0;
      let totalWins = 0;
      let totalLosses = 0;
      for (const [key, raw] of Object.entries(store.state.progress || {})) {
        if (key.startsWith('demo:')) continue;
        const tokenId = Number(key);
        if (!Number.isInteger(tokenId) || tokenId < 1 || tokenId > collection.total) continue;
        const xp = Math.max(0, Math.floor(Number(raw?.xp) || 0));
        const wins = Math.max(0, Math.floor(Number(raw?.wins) || 0));
        const losses = Math.max(0, Math.floor(Number(raw?.losses) || 0));
        if (xp > 0 || wins > 0) rankedCards += 1;
        totalXp += xp;
        totalWins += wins;
        totalLosses += losses;
      }

      let caredCards = 0;
      let podCaredCards = 0;
      let careBadges = 0;
      let podBadges = 0;
      for (const raw of Object.values(store.state.care || {})) {
        if (!raw || typeof raw !== 'object') continue;
        const care = raw;
        if (
          Math.max(0, Number(care.bond) || 0) > 0 ||
          Math.max(0, Number(care.daySeeds) || 0) > 0 ||
          Object.values(care.dayActions || {}).some(Boolean)
        ) {
          caredCards += 1;
        }
        const pod = care.pod || {};
        if (
          Math.max(0, Number(pod.bond) || 0) > 0 ||
          Math.max(0, Number(pod.xp) || 0) > 0 ||
          Math.max(0, Number(pod.seeds) || 0) > 0 ||
          Object.keys(pod.supported || {}).length > 0
        ) {
          podCaredCards += 1;
        }
        if (care.badges?.care) careBadges += 1;
        if (care.badges?.pod) podBadges += 1;
      }

      let seedWallets = 0;
      let seedTotal = 0;
      for (const profile of Object.values(store.state.profiles || {})) {
        const seeds = Math.max(0, Math.floor(Number(profile?.seeds) || 0));
        if (seeds > 0) seedWallets += 1;
        seedTotal += seeds;
      }
      let paidSeeds = 0;
      let awardCount = 0;
      for (const award of Object.values(store.state.seedAwards || {})) {
        const amount = Math.max(0, Math.floor(Number(award?.amount) || 0));
        if (amount > 0) awardCount += 1;
        paidSeeds += amount;
      }

      const palByAsset = new Map();
      for (const [id, asset] of Object.entries(store.state.assets || {})) {
        if (!asset?.assetId) continue;
        const tokenId = Number(id);
        const token = collection.getToken(tokenId);
        palByAsset.set(String(asset.assetId), {
          tokenId,
          name: token?.name || '',
          pal: token?.pal || '',
        });
      }

      return {
        sale,
        collection: {
          total: collection.total,
          sold: sale.sold,
          remaining: Math.max(0, collection.total - sale.sold),
          soldOut: sale.sold >= collection.total,
          inProgress: Object.keys(store.state.attempts || {}).length > 0,
          priceMicroAlgos: String(sale.priceMicroAlgos),
          nextPriceMicroAlgos:
            sale.nextPriceMicroAlgos === null || sale.nextPriceMicroAlgos === undefined
              ? null
              : String(sale.nextPriceMicroAlgos),
          basePriceMicroAlgos: String(sale.basePriceMicroAlgos),
          stepPriceMicroAlgos: String(sale.stepPriceMicroAlgos),
          groupSize: sale.groupSize,
          mintedCount: sale.mintedCount,
          treasuryAddress: sale.treasuryAddress,
          holders: ownerSet.size,
          latestSale: latestSaleRecord
            ? {
                token: latestSaleRecord.token,
                priceMicroAlgos: String(latestSaleRecord.priceMicroAlgos ?? 0),
                owner: latestSaleRecord.owner || null,
                mintedAt: latestSaleRecord.mintedAt || null,
              }
            : null,
        },
        games: {
          rankedCards,
          totalXp,
          totalWins,
          totalLosses,
          caredCards,
          podCaredCards,
          careBadges,
          podBadges,
          seedWallets,
          seedTotal,
          paidSeeds,
          awardCount,
        },
        palByAsset,
      };
    });

    let royal = null;
    try {
      const stateRoyal = await battles.royalState();
      royal = {
        weekKey: stateRoyal.weekKey,
        open: stateRoyal.open,
        entryCount: stateRoyal.entryCount,
        lockAt: stateRoyal.lockAt,
        minEntries: stateRoyal.minEntries,
        prizes: stateRoyal.prizes,
        history: (stateRoyal.history || []).slice(0, 5),
      };
    } catch {
      royal = null;
    }

    const treasuryAddress = snapshot.collection.treasuryAddress;
    let holdings = null;
    let holdingsError = null;
    if (treasuryAddress) {
      try {
        holdings = await getAccountHoldings(algod, treasuryAddress);
      } catch (err) {
        holdingsError = friendlyNodeError(err);
      }
    }
    const seedAssetId = String(config.seedAssetId);
    let seedDecimals = 0;
    try {
      const seedInfo = await getAssetInfo(algod, seedAssetId);
      if (seedInfo?.exists) seedDecimals = Math.max(0, Number(seedInfo.decimals) || 0);
    } catch {
      seedDecimals = 0;
    }
    const assets = holdings
      ? holdings.assets.map((asset) => {
          if (asset.assetId === seedAssetId) {
            return { ...asset, label: 'HSED seed token' };
          }
          const pal = snapshot.palByAsset.get(asset.assetId);
          if (pal) return { ...asset, label: `Toke Pal #${String(pal.tokenId).padStart(3, '0')} · ${pal.name}` };
          return { ...asset, label: 'Other asset' };
        })
      : [];
    const seedHolding = assets.find((asset) => asset.assetId === seedAssetId) || null;
    const palNftsHeld = assets.filter((asset) => snapshot.palByAsset.has(asset.assetId)).length;

    const { palByAsset: _palByAsset, ...publicSnapshot } = snapshot;
    res.json({
      updatedAt: new Date().toISOString(),
      network: config.network.label,
      ...publicSnapshot,
      games: { ...publicSnapshot.games, royal },
      treasury: {
        address: treasuryAddress,
        funded: Boolean(holdings?.funded),
        balanceMicroAlgos: holdings?.balanceMicroAlgos ?? null,
        minBalanceMicroAlgos: holdings?.minBalanceMicroAlgos ?? null,
        spendableMicroAlgos: holdings?.spendableMicroAlgos ?? null,
        seedAssetId,
        seedDecimals,
        seedOptedIn: Boolean(seedHolding),
        seedBalance: seedHolding?.amount ?? '0',
        palNftsHeld,
        assets,
        error: holdingsError,
      },
    });
  });

  // ----- Discord wallet link: code from /link, signed once by the wallet -----
  app.post('/api/discord/link/prepare', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(await prepareDiscordLink({ store, algod, code: body.code, address: body.address }));
  });

  app.post('/api/discord/link/confirm', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    const body = req.body || {};
    res.json(
      await confirmDiscordLink({
        store,
        attemptId: body.attemptId,
        address: body.address,
        signedTxn: body.signedTxn,
      })
    );
  });

  // ----- Discord /battle slash command and buttons -----
  app.post('/api/discord/interactions', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!discordCommands || !discordCommands.enabled) {
      return res.status(503).json({
        error: { code: 'DISCORD_OFF', message: 'Discord commands are not set up.' },
      });
    }
    const result = await discordCommands.handleInteraction({
      signature: req.get('X-Signature-Ed25519') || '',
      timestamp: req.get('X-Signature-Timestamp') || '',
      rawBody: req.rawBody || Buffer.alloc(0),
    });
    res.status(result.status).json(result.body);
    // Discord gets the quick answer first; the battle result is sent after.
    if (result.done) result.done.catch(() => {});
  });

  // ----- 404 for unknown API routes -----
  app.use('/api', (req, res) => {
    res.status(404).json({ error: { code: 'NOT_FOUND', message: 'API route not found.' } });
  });

  // ----- built frontend -----
  if (fs.existsSync(distDir)) {
    app.use(express.static(distDir, { index: false, maxAge: '1h' }));
  }

  app.use((req, res, next) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    const indexPath = path.join(distDir, 'index.html');
    if (!fs.existsSync(indexPath)) {
      return res
        .status(503)
        .type('text/plain')
        .send('The frontend is not built yet. Run "npm run build" first.');
    }
    res.set('Cache-Control', 'no-cache');
    res.sendFile(indexPath);
  });

  // ----- errors -----
  app.use((err, req, res, next) => {
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.parse.failed' || err?.type === 'entity.too.large') {
      return res.status(400).json({ error: { code: 'BAD_JSON', message: 'The request body is not valid JSON.' } });
    }
    const { status, body } = errorPayload(err);
    if (status >= 500 && process.env.SUPPRESS_ERROR_LOGS !== '1') {
      console.error('[error]', req.method, req.originalUrl, err);
    }
    res.status(status).json(body);
  });

  return app;
}

export async function buildRuntime({ env = process.env, stateFile, config: presetConfig } = {}) {
  const config = presetConfig || loadConfig(env);
  if (stateFile) config.dataFile = stateFile;
  const collection = new Collection();
  const algod = createAlgod(config.network);
  const { url, token, key } = config.upstash;
  if (Boolean(url) !== Boolean(token)) {
    throw new Error('Set both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN, or neither.');
  }
  const remote = url && token ? createUpstashRemote({ url, token, key }) : null;
  const store = await createStore(config.dataFile, { remote });
  const treasury = accountFromMnemonic(config.treasuryMnemonic);
  const notifier = createDiscordNotifier({
    webhookUrl: config.discordWebhookUrl,
    explorerBase: config.network.explorerBase,
  });
  const minter = createMinter({
    store,
    collection,
    network: config.network,
    algod,
    treasury,
    salePriceMicroAlgos: config.salePriceMicroAlgos,
    notifier,
  });
  const seeds = createSeedKeeper({
    store,
    algod,
    network: config.network,
    treasury,
    assetId: config.seedAssetId,
    threshold: config.seedClaimThreshold,
    rateBurst: config.seedRateBurst,
    ratePerMinute: config.seedRatePerMinute,
  });
  const indexer = createIndexer(config.network);
  const battles = createBattleManager({
    store,
    collection,
    algod,
    treasury,
    config,
    network: config.network,
    seeds,
    indexer,
    notifier,
  });
  const discordCommands = createDiscordCommands({
    publicKey: config.discordPublicKey,
    applicationId: config.discordApplicationId,
    botToken: config.discordBotToken,
    guildId: config.discordGuildId,
    battles,
    seeds,
    minter,
    store,
  });
  const app = createApp({ config, collection, minter, algod, seeds, battles, store, discordCommands });
  return {
    config,
    collection,
    algod,
    store,
    minter,
    seeds,
    battles,
    app,
    treasury,
    notifier,
    discordCommands,
  };
}

function loadDotEnvIfPresent() {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(envFile);
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  loadDotEnvIfPresent();
  // Open the port before anything that waits on the network. Render fails a
  // deploy with "Port scan timeout" when no port opens in its scan window,
  // and the online ledger load can take a few seconds. Early requests wait
  // here until the app is ready, then they go to the app.
  const bootConfig = loadConfig();
  let app = null;
  let bootError = null;
  const early = [];
  const server = http.createServer((req, res) => {
    if (app) {
      app(req, res);
      return;
    }
    if (bootError) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('The server could not start. Check the server logs.');
      return;
    }
    early.push([req, res]);
  });
  server.listen(bootConfig.port, '0.0.0.0');
  let config, store, minter, treasury, collection, battles, notifier, discordCommands;
  try {
    const runtime = await buildRuntime({ config: bootConfig });
    ({ config, store, minter, treasury, collection, battles, notifier, discordCommands } = runtime);
    app = runtime.app;
    for (const [req, res] of early.splice(0)) app(req, res);
  } catch (err) {
    bootError = err;
    console.error('[startup] failed:', err?.message || err);
    for (const [, res] of early.splice(0)) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('The server could not start. Check the server logs.');
    }
    process.exit(1);
  }
  console.log(`Toke Pals minter running at http://localhost:${config.port}`);
  console.log(`Network: ${config.network.label} (${config.network.algodServer})`);
  const sale = minter.saleInfo();
  console.log(
    `Treasury: ${treasury ? treasury.address : 'not set'} | Price: ${sale.priceMicroAlgos / 1e6} ALGO | Minted: ${sale.mintedCount}/${collection.total}`
  );
  console.log(
    `Seeds: 1 seed = 1 token | Min withdrawal: ${config.seedClaimThreshold} seeds | Rate: ${config.seedRatePerMinute}/min (burst ${config.seedRateBurst}) | ASA #${config.seedAssetId}`
  );
  console.log(`Ledger: ${store.remote ? 'online (Upstash)' : config.dataFile}`);
  // Finish any Royal week that locked while the server was asleep.
  battles.finalizeRoyal().catch((err) => {
    if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
      console.warn('[royal] startup finalize failed:', err?.message || err);
    }
  });
  // Say which Discord bot settings are present. Names only, never values.
  const botTokenHint = describeBotToken({
    token: cleanBotToken(config.discordBotToken),
    applicationId: config.discordApplicationId,
    publicKey: config.discordPublicKey,
  });
  if (discordCommands.enabled) {
    console.log(
      `Discord /battle: on | slash command: ${
        discordCommands.canRegister
          ? `ready (${discordCommands.commandScope} scope)`
          : `off (DISCORD_APPLICATION_ID ${
              /^\d{17,20}$/.test(config.discordApplicationId || '') ? 'ok' : 'missing or bad'
            }, DISCORD_BOT_TOKEN ${botTokenHint})`
      }`
    );
  } else {
    console.log(
      `Discord /battle: off (DISCORD_PUBLIC_KEY ${
        config.discordPublicKey ? 'is not a 64-character hex key' : 'is missing'
      })`
    );
  }
  // Register the slash commands when Discord bot settings are set.
  if (discordCommands.canRegister) {
    if (discordCommands.commandScope === 'global') {
      console.log(
        '[discord] DISCORD_GUILD_ID is not set: commands are global and can take up to one hour to show. Set DISCORD_GUILD_ID to the server ID for instant commands.'
      );
    }
    discordCommands.registerCommands().catch(() => {});
  }
  // Discord news posts that depend on the clock: daily sale recap and the
  // Monday leaderboard. Skipped when DISCORD_WEBHOOK_URL is not set.
  if (notifier.enabled) {
    const runSchedule = () =>
      runDiscordSchedule({
        store,
        battles,
        notifier,
        total: collection.total,
      }).catch((err) => {
        if (process.env.SUPPRESS_ERROR_LOGS !== '1') {
          console.warn('[discord] schedule failed:', err?.message || err);
        }
      });
    runSchedule();
    setInterval(runSchedule, DISCORD_SCHEDULE_MS);
  }
}
