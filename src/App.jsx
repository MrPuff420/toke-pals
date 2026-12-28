import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PeraWalletConnect } from '@perawallet/connect';
import algosdk from 'algosdk';
import StickerFlick from './StickerFlick.jsx';
import Battle from './Battle.jsx';
import Royal from './Royal.jsx';
import StickerBook from './StickerBook.jsx';
import Leaderboard from './Leaderboard.jsx';
import CarePanel from './Care.jsx';
import AdminPanel from './Admin.jsx';
import FooterLegal from './Legal.jsx';
import { careRestLabel } from '../shared/care.js';
import { HOLES, signatureMoveFor, twistForStrain } from './flickPhysics.js';
import { bonusPctForLevel, levelForXp, readMastery, writeMastery } from './mastery.js';
import { spotlightIdForDate } from './spotlight.js';
import { buildPeraSignRequest } from './peraSign.js';
import {
  SALE_BASE_PRICE_MICRO_ALGOS,
  SALE_STEP_PRICE_MICRO_ALGOS,
  salePriceInfo,
} from '../shared/pricing.js';
import './styles.css';

const PAGE_SIZE = 24;
const TOP_TABS = [
  { key: 'adopt', label: 'Adopt', hint: 'Get a pal · play the pod' },
  { key: 'play', label: 'Play', hint: 'Sticker Flick · AI Battle · Royal' },
  { key: 'leaders', label: 'Leaders', hint: 'Top cards · wallet holders' },
  { key: 'collect', label: 'Collect', hint: 'Sticker Book · Pal-dex' },
  { key: 'info', label: 'Info', hint: 'Facts · Rules · Chain · Perks' },
];
const SUB_TABS = {
  play: [
    { key: 'select', label: 'Games' },
    { key: 'game', label: 'Sticker Flick' },
    { key: 'battle', label: 'Battle' },
    { key: 'royal', label: 'Royal' },
  ],
  collect: [
    { key: 'book', label: 'Book' },
    { key: 'paldex', label: 'Pal-dex' },
  ],
  info: [
    { key: 'facts', label: 'Facts' },
    { key: 'how', label: 'Rules' },
    { key: 'chain', label: 'Blockchain' },
    { key: 'powers', label: 'Perks' },
  ],
};
const ADMIN_TAB = { key: 'admin', label: 'Admin', hint: 'Collection · games · treasury' };
const GAME_SHARE_URL = 'https://toke-pals.onrender.com/play';
const TOP_KEYS = [...TOP_TABS.map((item) => item.key), ADMIN_TAB.key];
const DEFAULT_SUB = { play: 'select', collect: 'book', info: 'facts' };
const HASH_ROUTES = {
  adopt: { tab: 'adopt', sub: null },
  mint: { tab: 'adopt', sub: null },
  play: { tab: 'play', sub: null },
  select: { tab: 'play', sub: 'select' },
  collect: { tab: 'collect', sub: null },
  info: { tab: 'info', sub: null },
  game: { tab: 'play', sub: 'game' },
  battle: { tab: 'play', sub: 'battle' },
  royal: { tab: 'play', sub: 'royal' },
  book: { tab: 'collect', sub: 'book' },
  paldex: { tab: 'collect', sub: 'paldex' },
  facts: { tab: 'info', sub: 'facts' },
  how: { tab: 'info', sub: 'how' },
  chain: { tab: 'info', sub: 'chain' },
  powers: { tab: 'info', sub: 'powers' },
  leaders: { tab: 'leaders', sub: null },
  admin: { tab: 'admin', sub: null },
};

function routeFromHash() {
  try {
    const key = window.location.hash.replace(/^#/, '');
    if (HASH_ROUTES[key]) return HASH_ROUTES[key];
    // Clean share links such as /play open the matching tab when no hash is set.
    if (!key) {
      const pathKey = window.location.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
      if (HASH_ROUTES[pathKey]) return HASH_ROUTES[pathKey];
    }
    return { tab: 'adopt', sub: null };
  } catch {
    return { tab: 'adopt', sub: null };
  }
}

function initialSubTabs() {
  const route = routeFromHash();
  return { ...DEFAULT_SUB, ...(route.sub ? { [route.tab]: route.sub } : {}) };
}

const pad = (n) => String(n).padStart(3, '0');

function shortAddress(address, head = 5, tail = 4) {
  if (!address) return '';
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

function formatAlgo(micro) {
  if (micro === null || micro === undefined) return '—';
  const value = Number(micro) / 1_000_000;
  return value.toLocaleString('en-US', { maximumFractionDigits: 4 });
}

/** Current price and ladder position, using the same helper as the server. */
function saleInfoForConfig(config) {
  const sale = config?.sale || {};
  const base = Number(sale.basePriceMicroAlgos);
  const step = Number(sale.stepPriceMicroAlgos);
  return salePriceInfo(
    sale.sold ?? 0,
    sale.total ?? config?.total ?? 420,
    Number.isFinite(base) ? base : SALE_BASE_PRICE_MICRO_ALGOS,
    Number.isFinite(step) ? step : SALE_STEP_PRICE_MICRO_ALGOS
  );
}

function formatDate(iso) {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    });
  } catch {
    return '';
  }
}

const SEED_TOTALS_KEY = 'toke-seed-totals';

/** Lifetime seed counts on this device, keyed by wallet address. */
function readSeedTotals() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEED_TOTALS_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeSeedTotals(map) {
  try {
    localStorage.setItem(SEED_TOTALS_KEY, JSON.stringify(map || {}));
  } catch {
    /* storage may be unavailable */
  }
}

const SEED_PENDING_KEY = 'toke-seed-pending';

/** Seeds earned on this device that the server has not accepted yet. */
function readSeedPending() {
  try {
    const raw = JSON.parse(localStorage.getItem(SEED_PENDING_KEY) || '{}');
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeSeedPending(map) {
  try {
    localStorage.setItem(SEED_PENDING_KEY, JSON.stringify(map || {}));
  } catch {
    /* storage may be unavailable */
  }
}

/** Recompute the seed profile numbers after a local seed count change (1 seed = 1 token). */
function applySeedTotal(data, seeds) {
  const threshold = Math.max(1, Number(data.threshold) || 1000);
  const total = Math.max(0, Math.floor(Number(seeds) || 0));
  const claimed = Math.max(0, Math.floor(Number(data.claimed) || 0));
  const claimable = Math.max(0, total - claimed);
  return {
    ...data,
    seeds: total,
    earned: total,
    claimed,
    claimable,
    canClaim: claimable >= threshold,
    nextThreshold: claimed + threshold,
    progress: Math.min(claimable, threshold),
  };
}

async function api(path, options = {}) {
  const init = { ...options, headers: { ...(options.headers || {}) } };
  if (init.body !== undefined) init.headers['Content-Type'] = 'application/json';
  const response = await fetch(path, init);
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const info = payload?.error || {};
    const error = new Error(info.message || `Request failed (${response.status}).`);
    error.code = info.code || 'REQUEST_FAILED';
    error.status = response.status;
    error.extra = info;
    throw error;
  }
  return payload;
}

function errorText(err) {
  const type = `${err?.data?.type || ''} ${err?.type || ''}`;
  if (/NETWORK/.test(type)) {
    return 'Your wallet is on a different Algorand network. Switch it to match this site and try again.';
  }
  if (/SESSION|CONNECT/.test(type)) {
    return 'The wallet session ended. Reconnect your wallet and try again.';
  }
  return err?.message || 'The wallet could not complete the request.';
}

function isCancellation(err) {
  const text = `${err?.data?.type || ''} ${err?.type || ''} ${err?.message || ''}`.toLowerCase();
  return /cancel|reject|declin|denied|modal_closed|closed by|user closed/.test(text);
}

function bytesToBase64(bytes) {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Pera Wallet connection and transaction-group signing. */
function usePeraWallet(chainId) {
  const [address, setAddress] = useState(null);
  const [connecting, setConnecting] = useState(false);
  const peraRef = useRef(null);

  useEffect(() => {
    if (!chainId || typeof window === 'undefined') return undefined;
    let disposed = false;
    let pera;
    try {
      pera = new PeraWalletConnect({ chainId, shouldShowSignTxnToast: false });
    } catch {
      return undefined;
    }
    peraRef.current = pera;
    const unsubscribe = pera.on('disconnect', () => {
      if (!disposed) setAddress(null);
    });
    pera
      .reconnectSession()
      .then((accounts) => {
        if (!disposed && accounts?.length) setAddress(accounts[0]);
      })
      .catch(() => {});

    return () => {
      disposed = true;
      try {
        unsubscribe?.();
      } catch {
        /* ignore */
      }
      if (peraRef.current === pera) peraRef.current = null;
      try {
        pera.dispose();
      } catch {
        /* ignore */
      }
    };
  }, [chainId]);

  const connect = useCallback(async () => {
    const pera = peraRef.current;
    if (!pera) throw new Error('Wallet is not ready yet. Try again in a moment.');
    setConnecting(true);
    try {
      const accounts = await pera.connect();
      if (!accounts?.length) throw new Error('No account was shared by the wallet.');
      setAddress(accounts[0]);
      return accounts[0];
    } catch (err) {
      if (isCancellation(err)) return null;
      throw new Error(errorText(err));
    } finally {
      setConnecting(false);
    }
  }, []);

  const disconnect = useCallback(async () => {
    const pera = peraRef.current;
    setAddress(null);
    if (pera) {
      try {
        await pera.disconnect();
      } catch {
        /* session may already be gone */
      }
    }
  }, []);

  const signGroup = useCallback(async (prepared, signer, message = 'Adopt a Toke Pal NFT') => {
    const pera = peraRef.current;
    if (!pera) throw new Error('Wallet is not connected.');
    const { groups, expected } = buildPeraSignRequest(prepared, signer, message);
    const signed = await pera.signTransaction(groups, signer);
    if (!signed?.length || signed.length !== expected) {
      throw new Error(
        `The wallet did not return all ${expected} signed transaction${expected === 1 ? '' : 's'}.`
      );
    }
    return signed.map((item) => bytesToBase64(item));
  }, []);

  return { address, connecting, connect, disconnect, signGroup };
}

/** Budling sticker face: the brand mark. */
function Mascot({ size = 32 }) {
  return (
    <img
      className="mascot-img"
      src="/pal-face.png"
      width={size}
      height={size}
      alt=""
      aria-hidden="true"
      draggable="false"
    />
  );
}

function ArrowIcon({ size = 14 }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" aria-hidden="true">
      <path d="M4 12L12 4M12 4H6M12 4V10" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

function Spinner() {
  return <span className="spinner" aria-hidden="true" />;
}

function SubTabs({ parentKey, label, tabs, active, badges, onSelect, onKeyDown }) {
  return (
    <div className="sub-tabs" role="tablist" aria-label={`${label} sections`}>
      {tabs.map((item, index) => {
        const selected = active === item.key;
        const badge = badges(item.key);
        return (
          <button
            key={item.key}
            type="button"
            role="tab"
            id={`subtab-${item.key}`}
            aria-selected={selected}
            aria-controls={`panel-${item.key}`}
            tabIndex={selected ? 0 : -1}
            className={`sub-tab ${selected ? 'is-active' : ''}`}
            onClick={() => onSelect(item.key)}
            onKeyDown={(event) => onKeyDown(event, index, parentKey)}
          >
            <span>{item.label}</span>
            {badge !== null && badge !== undefined && <span className="tab-count">{badge}</span>}
          </button>
        );
      })}
    </div>
  );
}

function Header({ config, address, connecting, balance, seedTotal, tab, admin = false, onSelectTab, onConnect, onDisconnect }) {
  const navTabs = admin ? [...TOP_TABS, ADMIN_TAB] : TOP_TABS;
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [linkCopied, setLinkCopied] = useState(false);
  const menuRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const onDocClick = (event) => {
      if (menuRef.current && !menuRef.current.contains(event.target)) setMenuOpen(false);
    };
    const onKey = (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDocClick);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDocClick);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  const handleConnect = async () => {
    try {
      await onConnect();
    } catch {
      /* the parent shows the error toast */
    }
  };

  const copyAddress = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  const copyGameLink = async () => {
    let ok = false;
    try {
      await navigator.clipboard.writeText(GAME_SHARE_URL);
      ok = true;
    } catch {
      // Fall back for browsers that block the clipboard API.
      try {
        const area = document.createElement('textarea');
        area.value = GAME_SHARE_URL;
        area.setAttribute('readonly', '');
        area.style.position = 'fixed';
        area.style.opacity = '0';
        document.body.appendChild(area);
        area.select();
        ok = document.execCommand('copy');
        document.body.removeChild(area);
      } catch {
        ok = false;
      }
    }
    if (!ok) return;
    setLinkCopied(true);
    setTimeout(() => setLinkCopied(false), 1800);
  };

  return (
    <header className="topbar">
      <div className="topbar-inner">
        <a className="brand" href="#top" aria-label="Toke Pals, back to top">
          <span className="brand-badge">
            <Mascot size={34} />
          </span>
          <span className="brand-copy">
            <span className="brand-name">Toke Pals</span>
            <span className="brand-sub">420 pals on Algorand</span>
          </span>
        </a>

        <nav className="nav" aria-label="Main navigation">
          {navTabs.map((item) => (
            <a
              key={item.key}
              href={`#${item.key}`}
              className={tab === item.key ? 'is-current' : ''}
              aria-current={tab === item.key ? 'true' : undefined}
              onClick={(event) => {
                event.preventDefault();
                onSelectTab?.(item.key);
              }}
            >
              {item.label}
            </a>
          ))}
        </nav>

        <div className="top-actions">
          <span className="chip chip-net" title={`Connected to Algorand ${config.network.label}`}>
            <span className="dot" /> {config.network.label}
          </span>

          <button
            type="button"
            className={`btn btn-sm share-btn ${linkCopied ? 'is-copied' : ''}`}
            onClick={copyGameLink}
            title="Copy the game link to share with its preview image"
            aria-label={linkCopied ? 'Game link copied' : 'Copy game link'}
          >
            {linkCopied ? (
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
                <path fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" d="M5 12.5l4.5 4.5L19 7.5" />
              </svg>
            ) : (
              <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true" focusable="false">
                <path fill="currentColor" d="M18 16.08c-.76 0-1.44.3-1.96.77L8.91 12.7c.05-.23.09-.46.09-.7s-.04-.47-.09-.7l7.05-4.11A2.99 2.99 0 0 0 18 8a3 3 0 1 0-3-3c0 .24.04.47.09.7L8.05 9.74A2.99 2.99 0 0 0 6 9a3 3 0 1 0 2.01 5.24l7.13 4.16c-.05.21-.08.43-.08.65A2.92 2.92 0 1 0 18 16.08z" />
              </svg>
            )}
            <span className="share-label">{linkCopied ? 'Copied' : 'Share'}</span>
          </button>

          {address ? (
            <div className="wallet-wrap" ref={menuRef}>
              <button
                type="button"
                className="btn btn-ink btn-sm"
                onClick={() => setMenuOpen((open) => !open)}
                aria-expanded={menuOpen}
                aria-haspopup="menu"
              >
                <span className="wallet-avatar" aria-hidden="true" />
                <span>{shortAddress(address)}</span>
              </button>
              {menuOpen && (
                <div className="wallet-menu" role="menu">
                  <span className="label">Connected wallet</span>
                  <span className="wallet-full">{address}</span>
                  <div className="wallet-menu-row">
                    <span>
                      {balance.loading && !balance.data
                        ? 'Checking balance…'
                        : balance.data
                          ? `${formatAlgo(balance.data.spendableMicroAlgos)} ALGO spendable`
                          : 'Balance unavailable'}
                    </span>
                    <button type="button" className="text-btn" onClick={copyAddress}>
                      {copied ? 'Copied' : 'Copy'}
                    </button>
                  </div>
                  <div className="wallet-menu-row">
                    <span>Seeds collected</span>
                    <strong>{Number(seedTotal || 0).toLocaleString('en-US')}</strong>
                  </div>
                  <button
                    type="button"
                    className="btn btn-ink btn-sm btn-block"
                    role="menuitem"
                    onClick={async () => {
                      setMenuOpen(false);
                      await onDisconnect();
                    }}
                  >
                    Disconnect
                  </button>
                </div>
              )}
            </div>
          ) : (
            <button type="button" className="btn btn-lime btn-sm" onClick={handleConnect} disabled={connecting}>
              {connecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          )}
        </div>
      </div>
    </header>
  );
}

function Marquee({ items }) {
  return (
    <div className="marquee" aria-hidden="true">
      <div className="marquee-track">
        {[0, 1].map((copy) => (
          <span className="marquee-set" key={copy}>
            {items.map((item) => (
              <span className="marquee-item" key={item}>{item}<b>★</b></span>
            ))}
          </span>
        ))}
      </div>
    </div>
  );
}

// One pod-care press per browser per card per day. The server hashes this id.
const POD_VISITOR_KEY = 'toke-pod-visitor';
function podVisitorId() {
  const make = () => {
    const raw =
      window.crypto?.randomUUID?.() ||
      `pod-${Date.now()}-${Math.random().toString(36).slice(2, 12)}-${Math.random().toString(36).slice(2, 12)}`;
    return raw.replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  };
  try {
    let id = '';
    try {
      id = window.localStorage.getItem(POD_VISITOR_KEY) || '';
    } catch {
      id = '';
    }
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      id = make();
      try {
        window.localStorage.setItem(POD_VISITOR_KEY, id);
      } catch {
        /* storage may be blocked */
      }
    }
    return id;
  } catch {
    return make();
  }
}

const REACTIONS = {
  poke: { fx: ['✦', '★', '✦'], lines: ['hehe!', 'boop!', 'eeks!', 'that tickles!'] },
  treat: { fx: ['●', '▲', '●'], lines: ['nom nom!', 'yum!', 'more please!', 'snack time!'] },
  pet: { fx: ['♥', '♥', '♥'], lines: ['purr…', 'so cozy!', 'best day!', 'love you!'] },
};
const HELLOS = ['draw me?', 'pick me?', 'got any snacks?', 'good vibes only', 'press the big button'];

function PalPod({
  config,
  state,
  token,
  mint,
  lastMinted,
  address,
  connecting,
  balance,
  balanceLoading,
  insufficient,
  checkingWallet,
  urlTooLong,
  assetUrlBytes,
  maxUrlBytes,
  onMint,
  onConnect,
  onRefreshBalance,
  owned = false,
  adopted = false,
  care = null,
  onCare = null,
  onPodCare = null,
}) {
  const [reaction, setReaction] = useState(null);
  const [bubble, setBubble] = useState(null);
  const [counter, setCounter] = useState(0);
  const [careClock, setCareClock] = useState(() => Date.now());
  const timerRef = useRef(null);

  const loaded = Boolean(state);
  const soldOut = Boolean(state?.soldOut);
  const minted = state?.minted ?? 0;
  const total = state?.total ?? config.total;
  const remaining = state?.remaining ?? total;
  const percent = total ? (minted / total) * 100 : 0;
  const percentLabel = minted === 0 ? '0' : percent >= 100 ? '100' : percent.toFixed(1);
  const busy = mint.step !== 'idle';
  const inProgress = Boolean(state?.inProgress) && !busy;
  const sale = saleInfoForConfig(config);
  const price = sale.priceAlgo;
  const requiredAlgo = Number(config.requiredSpendableMicroAlgos) / 1_000_000;
  const salesOpen = Boolean(config.sale?.ready);

  useEffect(() => {
    setReaction(null);
    setBubble(null);
  }, [token?.id]);

  useEffect(() => () => clearTimeout(timerRef.current), []);

  // Pod care saves for an owned card, or for a card still in the box.
  const canPodCare = !adopted && !owned;
  const careSaving = owned || canPodCare;
  const careCooldownUntil = careSaving && care ? Math.max(0, Number(care.cooldownUntil) || 0) : 0;
  useEffect(() => {
    if (!careCooldownUntil) return undefined;
    setCareClock(Date.now());
    const timer = setInterval(() => setCareClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [careCooldownUntil]);
  const careCoolingLeft = careCooldownUntil > careClock ? careCooldownUntil - careClock : 0;

  const poke = (type) => {
    if (!token || careCoolingLeft > 0) return;
    const info = REACTIONS[type];
    const n = counter + 1;
    setCounter(n);
    setReaction({ type, key: `${type}-${n}`, fx: info.fx });
    setBubble(info.lines[(token.id + n) % info.lines.length]);
    if (owned && onCare) onCare(token.id, type);
    else if (canPodCare && onPodCare) onPodCare(token.id, type);
    clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => {
      setReaction(null);
      setBubble(null);
    }, 1500);
  };

  const drawn = mint.prepared?.token || null;

  let label;
  if (!loaded) label = 'Loading…';
  else if (busy) {
    if (mint.step === 'preparing') label = 'Drawing a pal…';
    else if (mint.step === 'signing') label = 'Approve in your wallet…';
    else label = 'Confirming on-chain…';
  } else if (soldOut) label = 'All 420 adopted';
  else if (inProgress) label = 'Purchase in progress…';
  else if (!salesOpen) label = 'Sales open soon';
  else if (urlTooLong) label = 'Real sales need a shorter URL';
  else if (!address) label = connecting ? 'Connecting…' : 'Connect wallet to adopt';
  else if (checkingWallet) label = 'Checking wallet…';
  else if (insufficient) label = 'Not enough ALGO';
  else label = `Adopt a random pal · ${price} ALGO`;

  const disabled =
    !loaded ||
    busy ||
    soldOut ||
    inProgress ||
    !salesOpen || urlTooLong || connecting || checkingWallet || (Boolean(address) && insufficient);

  let helper = null;
  if (!soldOut) {
    if (!salesOpen) {
      helper = (
        <div className="pod-helper">
          <span>Sales are not open yet. The pals are being minted to the treasury. Check back soon.</span>
        </div>
      );
    } else if (urlTooLong) {
      helper = (
        <div className="pod-helper pod-helper-warn">
          <span>
            One approval = one pal. You pay {price} ALGO to the treasury. 0.1 ALGO stays locked as the NFT
            minimum. 0.002 ALGO network fees.
          </span>
        </div>
      );
    } else if (!address) {
      helper = (
        <div className="pod-helper">
          <span>
            You need Pera Wallet and {requiredAlgo} ALGO spendable to buy: {price} ALGO for the pal, 0.1 ALGO
            locked for the NFT and 0.002 ALGO fees.
          </span>
        </div>
      );
    } else {
      helper = (
        <div className="pod-helper">
          <div className="balance-line">
            <span className={`dot ${insufficient ? 'dot-warn' : 'dot-ok'}`} />
            <span>
              {balanceLoading && !balance.data
                ? 'Checking wallet balance…'
                : balance.data
                  ? `${formatAlgo(balance.data.spendableMicroAlgos)} ALGO spendable`
                  : 'Wallet balance unavailable'}
            </span>
            <button
              type="button"
              className="refresh-btn"
              onClick={onRefreshBalance}
              disabled={balanceLoading}
              aria-label="Refresh wallet balance"
              title="Refresh balance"
            >
              ↻
            </button>
          </div>
          {insufficient ? (
            <span className="insufficient">
              Add ALGO to your wallet first. Each purchase needs {requiredAlgo} ALGO spendable.
              {config.network.faucetUrl && (
                <>
                  {' '}
                  <a href={config.network.faucetUrl} target="_blank" rel="noreferrer">
                    Open the {config.network.label} faucet <ArrowIcon size={11} />
                  </a>
                </>
              )}
            </span>
          ) : (
            <span className="cost-note">
              One approval = one pal. You pay {price} ALGO to the treasury. 0.1 ALGO stays locked in your
              wallet as the NFT minimum. 0.002 ALGO network fees.
            </span>
          )}
        </div>
      );
    }
  }

  const hello = token ? HELLOS[token.id % HELLOS.length] : '';
  const screenClass = [
    'pod-screen',
    reaction ? `is-${reaction.type}` : '',
    token?.holo ? 'is-holo' : '',
  ].filter(Boolean).join(' ');

  return (
    <section className="pod-wrap" aria-label="Pal pod: adopt a random pal">
      <div className="pod">
        <div className="pod-head">
          <a
            className="pod-brand"
            href="https://tokelandia.xyz"
            target="_blank"
            rel="noopener noreferrer"
            title="Visit TokeLandia, the Algorand meta town"
          >
            TOKELANDIA <span aria-hidden="true">↗</span>
          </a>
          <span className="pod-led"><i /> {!loaded ? 'BOOTING' : soldOut ? 'BOX EMPTY' : 'LINE OPEN'}</span>
        </div>

        <div className={screenClass} id="mint">
          <div className="pod-screen-top">
            <span className="pod-tag">
              {!loaded ? 'LOADING' : soldOut ? 'LAST PAL' : drawn ? 'YOU DREW' : "TODAY'S PAL"}
            </span>
            <span className="pod-num">#{pad(token?.id || 1)}</span>
          </div>

          {token && (
            <div className="pod-art" key={token.id}>
              <img
                src={token.image}
                width="640"
                height="640"
                alt={`${token.name}: ${token.pal}, ${token.strain} strain, ${token.hangout}`}
              />
              {token.holo && <span className="foil" aria-hidden="true" />}
            </div>
          )}

          {reaction && (
            <div className="react-fx" key={reaction.key} aria-hidden="true">
              <span className="fx fx-a">{reaction.fx[0]}</span>
              <span className="fx fx-b">{reaction.fx[1]}</span>
              <span className="fx fx-c">{reaction.fx[2]}</span>
            </div>
          )}

          <div className="pod-bubble" aria-live="polite">
            {bubble || hello}
          </div>

          {token && (
            <div className="pod-screen-foot">
              <strong>{token.pal}</strong>
              <span>{token.strain} · {token.hangout}</span>
              {token.holo && <em>★ HOLO</em>}
            </div>
          )}
        </div>

        <div className="pod-buttons" role="group" aria-label="Play with this pal">
          <button type="button" className="pad-btn pad-poke" onClick={() => poke('poke')} disabled={careCoolingLeft > 0}>
            <span>POKE</span>
            {careCoolingLeft > 0 && <small className="pad-btn-timer">{careRestLabel(careCoolingLeft)}</small>}
          </button>
          <button type="button" className="pad-btn pad-treat" onClick={() => poke('treat')} disabled={careCoolingLeft > 0}>
            <span>TREAT</span>
            {careCoolingLeft > 0 && <small className="pad-btn-timer">{careRestLabel(careCoolingLeft)}</small>}
          </button>
          <button type="button" className="pad-btn pad-pet" onClick={() => poke('pet')} disabled={careCoolingLeft > 0}>
            <span>PET</span>
            {careCoolingLeft > 0 && <small className="pad-btn-timer">{careRestLabel(careCoolingLeft)}</small>}
          </button>
        </div>

        {token && careSaving && (
          <div className="pod-care">
            <CarePanel token={token} care={care} statusOnly podMode={canPodCare} />
          </div>
        )}

        {token && adopted && !owned && address && (
          <p className="pod-care-note">
            This pal already has a home, so Poke, Treat and Pet are just for fun here. Care saves only
            on cards you own: open your card in Battle or the Sticker Book to care for it.
          </p>
        )}

        <div className="pod-controls">
          <div className="pod-line">
            <span><strong>{minted}</strong> adopted</span>
            <div
              className="meter"
              role="progressbar"
              aria-label="Pals adopted"
              aria-valuemin={0}
              aria-valuemax={total}
              aria-valuenow={minted}
            >
              <div className="meter-fill" style={{ width: `${percent}%` }} />
            </div>
            <span><strong>{remaining}</strong> left</span>
          </div>
          <p className="pod-next">
            {percentLabel}% of 420 · {soldOut ? 'All pals adopted' : `${remaining} pals still in the box`}
          </p>
          {!soldOut && (
            <p className="pod-next price-next">
              {sale.leftAtPrice} {sale.leftAtPrice === 1 ? 'pal' : 'pals'} left at {price} ALGO
              {sale.nextPriceAlgo === null ? ' · top price' : ` · next price ${sale.nextPriceAlgo} ALGO`}
            </p>
          )}

          {inProgress && (
            <div className="notice notice-warn" role="status">
              A mint{state.activeAttempt ? ` for #${pad(state.activeAttempt.token)}` : ''} is already in progress,
              likely from another tab. Only one pal can be adopted at a time. It unlocks by itself after a few minutes.
            </div>
          )}

          {!soldOut && urlTooLong && (
            <div className="notice notice-warn">
              Sales need a shorter https address: the metadata link is {assetUrlBytes} bytes and
              Algorand allows {maxUrlBytes}. Set <code>PUBLIC_BASE_URL</code> to a shorter https address.
            </div>
          )}

          {soldOut ? (
            <div className="soldout-box">
              <span className="soldout-icon" aria-hidden="true"><Mascot size={34} /></span>
              <div>
                <strong>All 420 pals found a home.</strong>
                <span>The box is empty. Thanks for playing!</span>
              </div>
            </div>
          ) : (
            <>
              <button type="button" className="btn btn-pink btn-adopt" onClick={onMint} disabled={disabled}>
                {busy && <Spinner />}
                <span>{label}</span>
              </button>

              {mint.error && <div className="notice notice-error" role="alert">{mint.error}</div>}

              {lastMinted && !busy && (
                <div className="success-box" role="status">
                  <img className="success-art" src={lastMinted.tokenData?.image || `/a/${lastMinted.token}.png`} alt="" width="56" height="56" />
                  <div className="success-copy">
                    <span className="label label-success">Yours on-chain</span>
                    <strong>Toke Pal #{pad(lastMinted.token)} is yours</strong>
                    <span>
                      ASA #{lastMinted.assetId} ·{' '}
                      <a href={`${config.network.explorerBase}/asset/${lastMinted.assetId}/`} target="_blank" rel="noreferrer">
                        View on explorer <ArrowIcon size={11} />
                      </a>
                    </span>
                  </div>
                </div>
              )}

              {helper}
              <p className="pod-funds-note">
                Where the ALGO goes: 45% real HSED · 35% prizes · 20% development.{' '}
                <a href="#facts">See the split</a>
              </p>
            </>
          )}
        </div>
      </div>
      <span className="pod-sticker pod-sticker-a" aria-hidden="true">1 mint = 1 pal</span>
      <span className="pod-sticker pod-sticker-b" aria-hidden="true">est. 420</span>
    </section>
  );
}

const STAT_ROWS = [
  ['chill', 'Chill'],
  ['munchies', 'Munchies'],
  ['giggles', 'Giggles'],
  ['zoomies', 'Zoomies'],
];

function StatBars({ stats }) {
  return (
    <div className="stat-bars" aria-label="Pal stats">
      {STAT_ROWS.map(([key, label]) => {
        const value = stats?.[key] ?? 0;
        return (
          <div className="stat-row" key={key}>
            <span className="stat-label">{label}</span>
            <div className="stat-track">
              <div className="stat-fill" style={{ width: `${value * 10}%` }} />
            </div>
            <span className="stat-num">{value}</span>
          </div>
        );
      })}
    </div>
  );
}

function FactsStrip({ config }) {
  const sale = saleInfoForConfig(config);
  const cost = sale.priceAlgo;
  const baseCost = sale.basePriceMicroAlgos / 1_000_000;
  const stepCost = sale.stepPriceMicroAlgos / 1_000_000;
  return (
    <section id="facts" className="strip" aria-label="Collection facts">
      <div className="strip-grid">
        <div className="fact fact-a">
          <span className="fact-num">420</span>
          <span className="fact-label">pals in the box</span>
          <span className="fact-sub">10 pals × 7 strains × 6 hangouts</span>
        </div>
        <div className="fact fact-b">
          <span className="fact-num">1 in 5</span>
          <span className="fact-label">is a Holo</span>
          <span className="fact-sub">84 shiny pals with a foil sheen</span>
        </div>
        <div className="fact fact-c">
          <span className="fact-num">1 = 1</span>
          <span className="fact-label">one mint, one pal</span>
          <span className="fact-sub">No batch button. Ever.</span>
        </div>
        <div className="fact fact-d">
          <span className="fact-num">{cost}</span>
          <span className="fact-label">ALGO per pal now</span>
          <span className="fact-sub">
            Starts at {baseCost} · +{stepCost} ALGO per {sale.groupSize} adopted · top {sale.maxPriceAlgo} ALGO
          </span>
        </div>
      </div>
    </section>
  );
}

const FUNDS_SPLIT = [
  { key: 'hsed', pct: 45, label: 'Buys real HSED on MainNet' },
  { key: 'prizes', pct: 35, label: 'Prizes and giveaways' },
  { key: 'dev', pct: 20, label: 'Development and expenses' },
];

/** ALGO from a full sell-out at the current price ladder, before fees. */
function fullSellOutAlgo(config) {
  const sale = saleInfoForConfig(config);
  const count = Math.max(0, Number(sale.total) || 0);
  const size = Math.max(1, Number(sale.groupSize) || 1);
  const base = Number(sale.basePriceMicroAlgos) || 0;
  const step = Number(sale.stepPriceMicroAlgos) || 0;
  let micro = 0;
  for (let i = 0; i < count; i += 1) micro += base + Math.floor(i / size) * step;
  return micro / 1_000_000;
}

function FundsBreakdown({ config }) {
  const totalAlgo = fullSellOutAlgo(config);
  const formatAlgoShare = (pct) => {
    const value = (totalAlgo * pct) / 100;
    return value.toLocaleString('en-US', {
      maximumFractionDigits: totalAlgo * pct % 100 === 0 ? 0 : 2,
    });
  };
  return (
    <section className="funds" aria-labelledby="funds-title">
      <div className="funds-head">
        <span className="kicker">Where the ALGO goes</span>
        <h2 id="funds-title">Every adoption goes back into the project.</h2>
        <p className="section-lead">
          ALGO from sales is split three ways. Fees come off first. The split applies to real ALGO on
          MainNet; this site runs on {config.network.label} today.
        </p>
      </div>
      <div
        className="funds-bar"
        role="img"
        aria-label="45% buys real HSED on MainNet, 35% prizes and giveaways, 20% development and expenses"
      >
        {FUNDS_SPLIT.map((row) => (
          <span key={row.key} className={`funds-seg funds-seg-${row.key}`} style={{ width: `${row.pct}%` }}>
            {row.pct}%
          </span>
        ))}
      </div>
      <ul className="funds-list">
        {FUNDS_SPLIT.map((row) => (
          <li key={row.key} className={`funds-item funds-item-${row.key}`}>
            <strong>{row.pct}%</strong>
            <span>{row.label}</span>
            <em>{formatAlgoShare(row.pct)} ALGO at full sell-out</em>
          </li>
        ))}
      </ul>
      <p className="funds-note">
        A full sell-out of 420 pals at the current price ladder is {totalAlgo.toLocaleString('en-US')} ALGO
        before fees.
      </p>
    </section>
  );
}

function HowItWorks({ config }) {
  const sale = saleInfoForConfig(config);
  const cost = sale.priceAlgo;
  return (
    <section id="how" className="how">
      <div className="how-head">
        <span className="kicker">How to play</span>
        <h2>Three moves. One pal.</h2>
      </div>
      <div className="how-grid">
        <article className="how-card how-1">
          <span className="how-num">01</span>
          <h3>Connect &amp; insert</h3>
          <p>Connect Pera Wallet. Each pal costs {cost} ALGO. Your keys never leave your wallet.</p>
        </article>
        <article className="how-card how-2">
          <span className="how-num">02</span>
          <h3>Press adopt</h3>
          <p>One approval draws a random unsold pal and pays the treasury. You opt in and get the NFT in the same atomic group.</p>
        </article>
        <article className="how-card how-3">
          <span className="how-num">03</span>
          <h3>Say hi</h3>
          <p>Your pal lands in your wallet as a playable card: Signature Move, strain twist, Mastery XP and a spot in the Pal-dex.</p>
        </article>
      </div>
      <p className="how-foot">
        Real sales run on Algorand <strong>{config.network.label}</strong>. Each pal currently costs {cost} ALGO.
        The price starts at {sale.basePriceMicroAlgos / 1_000_000} ALGO and rises by{' '}
        {sale.stepPriceMicroAlgos / 1_000_000} ALGO every {sale.groupSize} pals adopted, up to{' '}
        {sale.maxPriceAlgo} ALGO. 0.1 ALGO stays locked in your wallet as the NFT minimum balance and 0.002 ALGO
        covers network fees.
        {config.network.faucetUrl && (
          <>
            {' '}Need test ALGO?{' '}
            <a href={config.network.faucetUrl} target="_blank" rel="noreferrer">
              Use the {config.network.label} faucet <ArrowIcon size={11} />
            </a>
          </>
        )}
      </p>
    </section>
  );
}

const ONCHAIN_FACTS = [
  {
    tag: '01 · The NFT',
    title: 'Your card is an NFT.',
    text: 'Each pal is one Algorand asset. The wallet that holds the asset owns the card. When you sell or trade the card, the new owner gets the card and its record.',
  },
  {
    tag: '02 · The note',
    title: 'The record is the card note.',
    text: 'The record is a short text block stored on the card. It is called an ARC-69 note. Anyone can read it on an Algorand explorer. It holds the card traits, level, XP, wins, losses, streak and best streak. The art and traits never change.',
  },
  {
    tag: '03 · The updates',
    title: 'When the note updates.',
    text: 'Adoption writes the first note. Sticker Flick writes a new note when a card levels up. AI Battle writes a new note after a ranked fight (single, gauntlet, squad or weekly rival). Practice and the daily puzzle write no note. Care writes a new note when a press levels the card up.',
  },
  {
    tag: '04 · Fees',
    title: 'The treasury pays. You do not sign.',
    text: 'The treasury wallet signs and pays the small network fee for each note update. You do not sign and do not pay for card updates. You sign only to adopt a pal, claim seed tokens or enter the Weekly Royal.',
  },
  {
    tag: '05 · Slow network',
    title: 'If the network is slow.',
    text: 'The game saves your result first, then sends the note update. The Battle screen shows “Updated on chain” with a link to the transaction. If an update fails, the server retries it. You can also press “Retry update”.',
  },
  {
    tag: '06 · Off chain',
    title: 'What stays off chain.',
    text: 'Seed wins, care bond totals, cooldowns and Sticker Flick run state stay on the game server. Seed tokens are real Algorand assets (HSED). They go to your wallet when you claim them.',
  },
];

function BlockchainInfo({ config }) {
  const label = config?.network?.label || 'TestNet';
  const explorer = config?.network?.explorerBase;
  return (
    <section id="onchain" className="onchain" aria-labelledby="onchain-title">
      <div className="onchain-head">
        <span className="kicker">On the blockchain</span>
        <h2 id="onchain-title">How your card updates on chain.</h2>
        <p className="section-lead">
          Every Toke Pal is an NFT on Algorand {label}. The chain holds who owns the card. A short
          public record on the card holds how it grows.
        </p>
      </div>
      <div className="onchain-grid">
        {ONCHAIN_FACTS.map((fact) => (
          <article className="onchain-card" key={fact.tag}>
            <span className="onchain-num">{fact.tag}</span>
            <h3>{fact.title}</h3>
            <p>{fact.text}</p>
          </article>
        ))}
      </div>
      <p className="onchain-foot">
        The note holds no wallet address and no personal data. The chain shows which wallet holds each
        card, the same as any Algorand asset.
        {explorer && (
          <>
            {' '}
            <a href={explorer} target="_blank" rel="noreferrer">
              Open the {label} explorer <ArrowIcon size={11} />
            </a>
          </>
        )}
      </p>
    </section>
  );
}

const CARD_POWERS = [
  {
    tag: '01 · Play your pal',
    title: 'Your card is your player',
    text: 'Every card you own joins Sticker Flick with its own Zoomies, Munchies, strain twist and Home Turf bonus. Adopt a pal to get a playable card.',
  },
  {
    tag: '02 · Signature move',
    title: 'One big move per stage',
    text: 'Each of the ten pals brings a named Signature Move you can trigger once per stage: an extra flick, a syrup shield, a bowl pull, double seed points and more.',
  },
  {
    tag: '03 · Card mastery',
    title: 'Level up every single card',
    text: 'Clear stages with a card in Sticker Flick to earn Mastery XP and level it up. Each level adds +5% score, up to Lv 20. Every card has its own track, so every card is worth playing.',
  },
  {
    tag: '04 · Real ownership',
    title: 'Your wallet is your deck',
    text: 'Real mints are checked on chain. The game reads the Toke Pal assets in your wallet, so your cards keep working after a sale or a trade.',
  },
    { tag: '05 · AI battles',
    title: 'Fight for HSED',
    text: 'Battle any leveled card you own against an AI rival. Each round, pick Attack, Guard or your pal\'s Signature Move (once per fight). Card traits set your stats: Chill feeds HP and defense, Munchies feeds attack, Zoomies feeds speed and Giggles feeds crit chance. Level adds 6% per level. Strain adds one small effect. The home hangout gives +8%, and the hangout ring adds +10% or -10% damage. Pick a mode: single fight, gauntlet of 3 rivals, squad of 3 cards, weekly rival, daily puzzle or practice. Wins earn HSED, a small XP bonus, and care bond and badges shorten the rest a little. Wins and losses go on the card record, and the treasury writes the record into the NFT note.',
  },
  {
    tag: '06 · Care',
    title: 'Poke, treat and pet your pal',
    text: 'Each card you own has its own bond meter. Poke gives Mastery XP, Treat gives seeds, and Pet gives extra bond. Each reward pays once per card each day (UTC), with a daily bond cap of 30 and a 3-minute cooldown between presses. The care bar shows bond for the current UTC day and resets at midnight UTC; total bond stays on the card. Use all three actions once to earn the Care Pal badge. Before a card is adopted, anyone can care for today\'s pal in the home-screen pod to add a small head start (up to 12 XP, 30 bond and 15 seeds) that its first owner keeps. Pod Treat seeds wait on the card and pay out when the card is adopted. Three different pod visitors earn the Pod Raised badge. Care never changes battle power.',
  },
];

function CardPowers() {
  return (
    <section id="powers" className="powers" aria-labelledby="powers-title">
      <div className="powers-head">
        <span className="kicker">NFT utility</span>
        <h2 id="powers-title">Your pal is a playable card.</h2>
        <p className="section-lead">
          A Toke Pal is more than a picture. Every card you own is a player in Sticker Flick and AI
          battles, with a one-use Signature Move and a Mastery track that grows to Lv 20.
        </p>
      </div>
      <div className="powers-grid">
        {CARD_POWERS.map((power) => (
          <article className="power-card" key={power.tag}>
            <span className="power-tag">{power.tag}</span>
            <h3>{power.title}</h3>
            <p>{power.text}</p>
          </article>
        ))}
      </div>
    </section>
  );
}

function PalDex({
  tokens,
  mintedMap,
  state,
  filter,
  hangoutFilter,
  holoOnly,
  onFilterChange,
  onHangoutChange,
  onHoloToggle,
  onResetFilters,
  onRandom,
  page,
  onPageChange,
  onSelect,
  heldIds = [],
}) {
  const heldSet = useMemo(() => new Set(heldIds || []), [heldIds]);
  const minted = state?.minted ?? 0;
  const total = state?.total ?? tokens.length;
  const filters = [
    { key: 'all', label: 'All', count: total },
    { key: 'available', label: 'Available', count: Math.max(0, total - minted) },
    { key: 'minted', label: 'Adopted', count: minted },
  ];
  const hangouts = useMemo(() => {
    const seen = new Map();
    for (const token of tokens) {
      if (!seen.has(token.hangoutSlug)) {
        seen.set(token.hangoutSlug, { slug: token.hangoutSlug, name: token.hangout, hex: token.hangoutHex });
      }
    }
    return [...seen.values()];
  }, [tokens]);
  const inStatus = useMemo(() => {
    let list = tokens;
    if (filter === 'minted') list = list.filter((token) => mintedMap.has(token.id));
    else if (filter === 'available') list = list.filter((token) => !mintedMap.has(token.id));
    if (holoOnly) list = list.filter((token) => token.holo);
    return list;
  }, [tokens, filter, holoOnly, mintedMap]);
  const hangoutCounts = useMemo(() => {
    const counts = new Map();
    for (const token of inStatus) counts.set(token.hangoutSlug, (counts.get(token.hangoutSlug) || 0) + 1);
    return counts;
  }, [inStatus]);
  const filtered = useMemo(() => {
    if (hangoutFilter === 'all') return inStatus;
    return inStatus.filter((token) => token.hangoutSlug === hangoutFilter);
  }, [inStatus, hangoutFilter]);
  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(Math.max(1, page), pageCount);
  const pageStart = (currentPage - 1) * PAGE_SIZE;
  const visible = filtered.slice(pageStart, pageStart + PAGE_SIZE);
  const holoCount = useMemo(() => tokens.filter((token) => token.holo).length, [tokens]);

  return (
    <section id="paldex" className="paldex">
      <div className="dex-head">
        <div className="dex-title">
          <span className="kicker">The Pal-dex</span>
          <h2>Meet all 420.</h2>
          <p className="section-lead">
            Every pal has a card: stats, a signature move and a vibe. Adopted pals get a stamp.
            Tap any card to open it.
          </p>
        </div>
        <div className="dex-tools">
          <div className="tabs" role="tablist" aria-label="Filter by status">
            {filters.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={filter === item.key}
                className={`tab ${filter === item.key ? 'is-active' : ''}`}
                onClick={() => onFilterChange(item.key)}
              >
                {item.label} <span className="tab-count">{item.count}</span>
              </button>
            ))}
          </div>
          <button
            type="button"
            className={`holo-toggle ${holoOnly ? 'is-active' : ''}`}
            aria-pressed={holoOnly}
            onClick={onHoloToggle}
          >
            ★ Holo only <span className="tab-count">{holoCount}</span>
          </button>
          <button type="button" className="btn btn-lime btn-sm" onClick={onRandom}>
            🎲 Random pal
          </button>
        </div>
      </div>

      <div className="chip-row" role="group" aria-label="Filter by hangout">
        <button
          type="button"
          className={`chip-btn ${hangoutFilter === 'all' ? 'is-active' : ''}`}
          aria-pressed={hangoutFilter === 'all'}
          onClick={() => onHangoutChange('all')}
        >
          All hangouts
        </button>
        {hangouts.map((hangout) => (
          <button
            key={hangout.slug}
            type="button"
            className={`chip-btn ${hangoutFilter === hangout.slug ? 'is-active' : ''}`}
            aria-pressed={hangoutFilter === hangout.slug}
            onClick={() => onHangoutChange(hangout.slug)}
          >
            <i style={{ backgroundColor: hangout.hex }} aria-hidden="true" />
            {hangout.name} <span className="tab-count">{hangoutCounts.get(hangout.slug) || 0}</span>
          </button>
        ))}
      </div>

      {visible.length === 0 ? (
        <div className="empty-state">
          <span className="empty-art" aria-hidden="true"><Mascot size={52} /></span>
          {filter === 'minted' ? (
            <>
              <h3>No pals adopted yet.</h3>
              <p>Adopt a random pal to start your box.</p>
            </>
          ) : (
            <>
              <h3>Nothing here.</h3>
              <p>Try another hangout, or turn the Holo filter off.</p>
            </>
          )}
          <button type="button" className="btn btn-ink btn-sm" onClick={onResetFilters}>Show all pals</button>
        </div>
      ) : (
        <div className="pal-grid">
          {visible.map((token) => {
            const record = mintedMap.get(token.id);
            const held = !record && heldSet.has(token.id);
            return (
              <button
                key={token.id}
                type="button"
                className={`pal-card ${record ? 'is-minted' : ''} ${held ? 'is-held' : ''} ${token.holo ? 'is-holo' : ''}`}
                style={{ '--hang': token.hangoutHex }}
                onClick={() => onSelect(token.id)}
                aria-label={`${token.name}, ${token.pal}, ${token.strain} strain, ${token.hangout}, ${token.vibe} vibe, ${token.finish}, ${record ? 'adopted' : held ? 'held, not adopted yet' : 'available'}`}
              >
                <div className="pal-card-head">
                  <span className="pal-card-name">{token.pal}</span>
                  <span className="pal-card-num">#{pad(token.id)}</span>
                </div>
                <div className="pal-card-art" style={{ backgroundColor: token.hangoutHex }}>
                  <img src={token.image} alt="" width="480" height="480" loading="lazy" decoding="async" />
                  {token.holo && <span className="foil" aria-hidden="true" />}
                  {token.holo && <span className="holo-tag">★ HOLO</span>}
                  {record && <span className="minted-tag">ADOPTED</span>}
                  {held && <span className="minted-tag minted-tag-held">HELD</span>}
                </div>
                <div className="pal-card-foot">
                  <span className="mini-tag"><i style={{ backgroundColor: token.strainHex }} aria-hidden="true" />{token.strain}</span>
                  <span className="mini-tag">{token.hangout}</span>
                </div>
                <div className="pal-card-sub">
                  <span>{token.vibe} · {token.move}</span>
                  <span className="pal-card-open">card →</span>
                </div>
              </button>
            );
          })}
        </div>
      )}

      {filtered.length > 0 && (
        <nav className="dex-pager" aria-label="Pal-dex pages">
          <button
            type="button"
            className="btn btn-ink btn-sm"
            onClick={() => onPageChange(currentPage - 1)}
            disabled={currentPage <= 1}
          >
            ← Prev
          </button>
          <div className="dex-pages" role="group" aria-label="Page numbers">
            {Array.from({ length: pageCount }, (_, index) => index + 1).map((number) => (
              <button
                key={number}
                type="button"
                className={`dex-page ${number === currentPage ? 'is-active' : ''}`}
                aria-label={`Page ${number}`}
                aria-current={number === currentPage ? 'page' : undefined}
                onClick={() => onPageChange(number)}
              >
                {number}
              </button>
            ))}
          </div>
          <button
            type="button"
            className="btn btn-ink btn-sm"
            onClick={() => onPageChange(currentPage + 1)}
            disabled={currentPage >= pageCount}
          >
            Next →
          </button>
          <span className="dex-page-note">
            Page {currentPage} of {pageCount} · Showing {pageStart + 1}–{Math.min(pageStart + PAGE_SIZE, filtered.length)} of {filtered.length}
          </span>
        </nav>
      )}
    </section>
  );
}

function PalModal({
  token,
  record,
  owned,
  mastery,
  progress,
  state,
  config,
  address,
  connecting,
  balanceLoading,
  insufficient,
  mintBusy,
  urlTooLong,
  assetUrlBytes,
  maxUrlBytes,
  onClose,
  onMint,
  onConnect,
  onPlay,
  onCare = null,
}) {
  const closeRef = useRef(null);
  const hasRecord = Boolean(record);
  const [chainHolder, setChainHolder] = useState(null);
  const explorer = config.network.explorerBase;
  const sale = saleInfoForConfig(config);
  const cost = sale.priceAlgo;
  const requiredAlgo = Number(config.requiredSpendableMicroAlgos) / 1_000_000;
  const salesOpen = Boolean(config.sale?.ready);
  const moveInfo = signatureMoveFor(token.palSlug);
  const twistInfo = twistForStrain(token.strain);
  const cardMastery = levelForXp(mastery?.[token.id] || 0);

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    closeRef.current?.focus();
    const onKey = (event) => {
      if (event.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', onKey);
    };
  }, [onClose]);

  // The Owner line shows the wallet that holds the card on chain now, not the
  // wallet from the adoption record. Fall back to the record if the lookup fails.
  useEffect(() => {
    if (!hasRecord) {
      setChainHolder(null);
      return undefined;
    }
    let live = true;
    setChainHolder(null);
    fetch(`/api/holder/${token.id}`, { cache: 'no-store' })
      .then((response) => (response.ok ? response.json() : null))
      .then((data) => {
        if (live && data && data.holder) setChainHolder(data.holder);
      })
      .catch(() => {
        /* Keep the sale record holder. */
      });
    return () => {
      live = false;
    };
  }, [hasRecord, token.id]);

  let cta = null;
  if (!record && !state?.soldOut) {
    if (urlTooLong) {
      cta = (
        <div className="modal-note">
          <span className="label">Public URL too long</span>
          <p>
            Minting needs a metadata link of {maxUrlBytes} bytes or less. This address makes it{' '}
            {assetUrlBytes} bytes. Set <code>PUBLIC_BASE_URL</code> to a shorter https address first.
          </p>
        </div>
      );
    } else {
      let label;
      let disabled = mintBusy || state?.inProgress;
      let action = onMint;
      if (!salesOpen) {
        label = 'Sales open soon';
        disabled = true;
      } else if (!address) {
        label = connecting ? 'Connecting…' : 'Connect Pera Wallet';
        disabled = disabled || connecting;
        action = onConnect;
      } else if (insufficient) {
        label = 'Not enough ALGO';
        disabled = true;
      } else {
        label = mintBusy ? 'Adopting…' : `Adopt a random pal · ${cost} ALGO`;
      }
      cta = (
        <div className="modal-cta">
          <button type="button" className="btn btn-pink btn-block" onClick={action} disabled={disabled}>
            {mintBusy && <Spinner />}
            <span>{label}</span>
          </button>
          <p className="modal-hint">
            Still in the box. Each mint draws a random pal, so you may draw this one or any other pal
            still inside.
          </p>
          <p className="modal-hint">
            {sale.leftAtPrice} {sale.leftAtPrice === 1 ? 'pal' : 'pals'} left at {sale.priceAlgo} ALGO.
            {sale.nextPriceAlgo === null ? ' Top price is active.' : ` Next price: ${sale.nextPriceAlgo} ALGO.`}
          </p>
          {address && !balanceLoading && insufficient && (
            <p className="modal-hint modal-hint-warn">
              Add at least {requiredAlgo} ALGO spendable first.{' '}
              {config.network.faucetUrl && (
                <a href={config.network.faucetUrl} target="_blank" rel="noreferrer">
                  Open faucet <ArrowIcon size={11} />
                </a>
              )}
            </p>
          )}
        </div>
      );
    }
  }

  const holder = chainHolder || record?.owner || null;
  const holderIsYou = Boolean(address) && holder === address;

  return (
    <div className="modal-backdrop" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-modal="true" aria-labelledby="pal-modal-title">
        <button ref={closeRef} type="button" className="modal-close" onClick={onClose} aria-label="Close pal card">
          ✕
        </button>

        <div className={`modal-card-art ${token.holo ? 'is-holo' : ''}`} style={{ backgroundColor: token.hangoutHex }}>
          <img src={token.image} width="720" height="720" alt={`${token.name}: ${token.description}`} />
          {token.holo && <span className="foil" aria-hidden="true" />}
          <div className="modal-art-tags">
            {token.holo && <span className="holo-tag">★ HOLO</span>}
            <span className="modal-edition">#{pad(token.id)} / 420</span>
          </div>
        </div>

        <div className="modal-info">
          <span className="kicker">
            {record ? `Owned on ${config.network.label}` : `Toke Pal #${pad(token.id)}`}
          </span>
          <h2 id="pal-modal-title">{token.pal}</h2>
          <p className="modal-desc">{token.description}</p>

          <div className="move-box">
            <span className="label">Signature move</span>
            <strong>{token.move}</strong>
            <span className="move-vibe">{token.vibe} vibe</span>
          </div>

          <StatBars stats={token.stats} />

          <dl className="trait-table">
            <div><dt>Pal</dt><dd>{token.pal}</dd></div>
            <div>
              <dt>Strain</dt>
              <dd><i className="swatch" style={{ backgroundColor: token.strainHex }} aria-hidden="true" />{token.strain}</dd>
            </div>
            <div>
              <dt>Hangout</dt>
              <dd><i className="swatch" style={{ backgroundColor: token.hangoutHex }} aria-hidden="true" />{token.hangout}</dd>
            </div>
            <div><dt>Vibe</dt><dd>{token.vibe}</dd></div>
            <div><dt>Finish</dt><dd>{token.finish}</dd></div>
          </dl>

          <div className="modal-perks" aria-label="Sticker Flick card perks">
            <span className="label">In Sticker Flick</span>
            <div className="perk-row">
              <strong>✦ {moveInfo?.name || 'Signature Move'}</strong>
              <span>{moveInfo?.blurb || 'One active move per stage.'}</span>
            </div>
            <div className="perk-row">
              <strong>Twist: {twistInfo?.twist || token.strain}</strong>
              <span>{twistInfo?.blurb || 'A strain rule change.'}</span>
            </div>
            <div className="perk-row">
              <strong>Home Turf: {token.hangout}</strong>
              <span>+10% flick power and +3 points per seed in this hangout.</span>
            </div>
            <div className="perk-row">
              <strong>Mastery Lv {cardMastery.level} · {cardMastery.title}</strong>
              {owned ? (
                <>
                  <span>
                    {cardMastery.maxed
                      ? `Top level · +${bonusPctForLevel(cardMastery.level)}% score`
                      : cardMastery.level === 1
                        ? `${cardMastery.into}/${cardMastery.need} XP to Lv 2 · +${bonusPctForLevel(2)}% score at Lv 2`
                        : `${cardMastery.into}/${cardMastery.need} XP to Lv ${cardMastery.level + 1} · +${bonusPctForLevel(cardMastery.level)}% score now`}
                  </span>
                  <div className="mastery-track" aria-hidden="true">
                    <div className="mastery-fill" style={{ width: `${cardMastery.pct}%` }} />
                  </div>
                </>
              ) : (
                <span>Adopt this card, then clear stages with it to earn XP and a score bonus.</span>
              )}
            </div>
            {progress?.[token.id] && (
              <div className="perk-row">
                <strong>Battle record</strong>
                <span>
                  {progress[token.id].wins}W · {progress[token.id].losses}L · best streak{' '}
                  {progress[token.id].bestStreak}
                </span>
              </div>
            )}
            {owned && (
              <button type="button" className="btn btn-lime btn-sm btn-block modal-play" onClick={() => onPlay(token.id)}>
                Play this card in Sticker Flick
              </button>
            )}
          </div>

          {owned && (
            <div className="modal-care">
              <CarePanel token={token} care={progress?.[token.id]?.care} onCare={onCare} />
            </div>
          )}

          {cta}

          {record && (
            <div className="ownership-box">
              <div className="ownership-head">
                <span className="label">On-chain record</span>
                <span className="ownership-badge">Adopted</span>
              </div>
              <dl className="record-list">
                <div>
                  <dt>Asset ID</dt>
                  <dd><a href={`${explorer}/asset/${record.assetId}/`} target="_blank" rel="noreferrer">ASA #{record.assetId} <ArrowIcon size={11} /></a></dd>
                </div>
                <div>
                  <dt>Transaction</dt>
                  <dd><a href={`${explorer}/tx/${record.txId}/`} target="_blank" rel="noreferrer">{shortAddress(record.txId, 8, 6)} <ArrowIcon size={11} /></a></dd>
                </div>
                <div>
                  <dt>Owner</dt>
                  <dd>
                    {holder ? (
                      <a href={`${explorer}/address/${holder}/`} target="_blank" rel="noreferrer" title={holder}>
                        {shortAddress(holder, 6, 6)} <ArrowIcon size={11} />
                      </a>
                    ) : (
                      'No on-chain holder found'
                    )}
                    {holderIsYou && <span className="leader-tag">You</span>}
                  </dd>
                </div>
                <div>
                  <dt>Adopted</dt>
                  <dd>{formatDate(record.mintedAt)}</dd>
                </div>
                <div>
                  <dt>Metadata</dt>
                  <dd><a href={`/m/${token.id}.json`} target="_blank" rel="noreferrer">ARC-3 JSON <ArrowIcon size={11} /></a></dd>
                </div>
              </dl>
            </div>
          )}

          {!record && state?.soldOut && (
            <div className="modal-note">
              <span className="label">Box empty</span>
              <p>All 420 pals have been adopted. This one already has a home.</p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

function SeedProfile({ config, address, connecting, profile, claim, pending = 0, onConnect, onClaim }) {
  const [copied, setCopied] = useState(false);
  const seedSettings = config.seeds || {};
  const data = profile.address === address ? profile.data : null;
  const loading = profile.address === address && profile.loading;
  const assetId = String(data?.assetId || seedSettings.assetId || '781911512');
  const threshold = Math.max(1, Number(data?.threshold || seedSettings.threshold || 1000));
  const seeds = Math.max(0, Math.floor(Number(data?.seeds) || 0));
  const claimable = Math.max(0, Math.floor(Number(data?.claimable) || 0));
  const claimed = Math.max(0, Math.floor(Number(data?.claimed) || 0));
  const canWithdraw = claimable >= threshold;
  const progress = Math.min(claimable, threshold);
  const remaining = Math.max(0, threshold - progress);
  const pct = Math.min(100, (progress / threshold) * 100);
  const seedInfo = data?.seed || null;
  const claimReady = Boolean(seedInfo?.ready);
  const claimBusy = claim.step !== 'idle';
  const tokenLabel = seedInfo?.name?.trim() ? `${seedInfo.name.trim()} (ASA #${assetId})` : `ASA #${assetId}`;

  const copyAddress = async () => {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      setCopied(false);
    }
  };

  let claimLabel = `Withdraw ${claimable} seed token${claimable === 1 ? '' : 's'}`;
  if (claimBusy) {
    if (claim.step === 'preparing') claimLabel = 'Checking your seeds…';
    else if (claim.step === 'signing') claimLabel = 'Approve in your wallet…';
    else claimLabel = 'Sending your tokens…';
  }

  let claimHelp = null;
  if (data && canWithdraw && !claimReady) {
    if (seedInfo?.reason === 'TREASURY_MISSING') {
      claimHelp = 'Seed withdrawals open when the treasury wallet is set.';
    } else if (seedInfo?.reason === 'SEED_ASSET_MISSING') {
      claimHelp = `ASA #${assetId} is not on ${config.network.label} yet. Seed withdrawals are not open on this network.`;
    } else if (seedInfo?.reason === 'NODE_UNAVAILABLE') {
      claimHelp = 'Could not reach the Algorand node to check the seed token. Try again soon.';
    } else {
      claimHelp = 'Seed withdrawals are not ready yet.';
    }
  }

  return (
    <section id="profile" className="seed-profile" aria-labelledby="profile-title">
      <div className="seed-profile-card">
        <div className="seed-profile-head">
          <div>
            <span className="kicker">Wallet profile</span>
            <h2 id="profile-title">Your seed wallet.</h2>
          </div>
          <p className="seed-profile-rule">
            Play Sticker Flick to earn seeds, and win AI battles to earn HSED. 1 seed = 1 HSED token{' '}
            (ASA #{assetId}). You can withdraw when you have {threshold} or more seeds.
          </p>
        </div>

        {!address ? (
          <div className="seed-profile-empty">
            <p>
              Connect Pera Wallet to see your wallet address and seed count. When you have {threshold} seeds or
              more, you can withdraw seed tokens here.
            </p>
            <button
              type="button"
              className="btn btn-lime btn-sm"
              onClick={() => {
                onConnect().catch(() => {});
              }}
              disabled={connecting}
            >
              {connecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          </div>
        ) : (
          <div className="seed-profile-body">
            <div className="seed-profile-address">
              <span className="label">Wallet address</span>
              <code>{address}</code>
              <div className="seed-profile-address-actions">
                <button type="button" className="text-btn" onClick={copyAddress}>
                  {copied ? 'Copied' : 'Copy address'}
                </button>
                {config.network.explorerBase && (
                  <a
                    className="seed-profile-link"
                    href={`${config.network.explorerBase}/address/${address}/`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    View on explorer <ArrowIcon size={11} />
                  </a>
                )}
              </div>
            </div>

            <div className="seed-profile-count">
              <span className="label">Seeds collected</span>
              <strong>{loading && !data ? '…' : seeds.toLocaleString('en-US')}</strong>
              <span className="seed-profile-next">
                {loading && !data
                  ? 'Loading your profile…'
                  : canWithdraw
                    ? `${claimable.toLocaleString('en-US')} unclaimed seed token${claimable === 1 ? '' : 's'} ready to withdraw`
                    : `${remaining} more seed${remaining === 1 ? '' : 's'} to reach the ${threshold}-seed minimum`}
              </span>
              <div
                className="meter seed-profile-meter"
                role="progressbar"
                aria-label="Unclaimed seeds toward the withdrawal minimum"
                aria-valuemin={0}
                aria-valuemax={threshold}
                aria-valuenow={progress}
              >
                <div className="meter-fill" style={{ width: `${pct}%` }} />
              </div>
              {pending > 0 && (
                <span className="seed-profile-note">
                  {pending} seed{pending === 1 ? '' : 's'} queued. They sync at the server rate limit and
                  will land shortly.
                </span>
              )}
            </div>

            <div className="seed-profile-claim">
              <span className="label">Seed tokens · 1 for 1</span>
              {canWithdraw ? (
                <>
                  <strong>
                    You can withdraw {claimable} seed token{claimable === 1 ? '' : 's'}.
                  </strong>
                  <span className="seed-profile-next">
                    {tokenLabel} · withdrawn so far {claimed}
                  </span>
                  <button
                    type="button"
                    className="btn btn-pink btn-sm seed-claim-btn"
                    onClick={onClaim}
                    disabled={claimBusy || !claimReady}
                  >
                    {claimBusy && <Spinner />}
                    <span>{claimLabel}</span>
                  </button>
                  {claimHelp && <span className="seed-profile-note">{claimHelp}</span>}
                </>
              ) : (
                <>
                  <strong>No withdrawal ready yet.</strong>
                  <span className="seed-profile-next">
                    Withdrawals need {threshold} unclaimed seeds. You have {claimable}
                    {claimed > 0 ? ` · withdrawn so far ${claimed}` : ''}.
                  </span>
                </>
              )}
              {claim.error && (
                <div className="notice notice-error" role="alert">
                  {claim.error}
                </div>
              )}
              {seedInfo?.ready && (
                <span className="seed-profile-note">
                  Seed token on {config.network.label}: {tokenLabel}.
                </span>
              )}
              {profile.error && (
                <span className="seed-profile-note">
                  Saving is offline right now. Your seed count stays on this device and will sync later.
                </span>
              )}
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function Footer({ config }) {
  return (
    <footer className="site-footer">
      <div className="footer-inner">
        <div className="footer-brand">
          <Mascot size={26} />
          <span>Toke Pals</span>
        </div>
        <p>
          420 one-of-one sticker pals on Algorand {config.network.label}. 10 pals × 7 strains × 6 hangouts,
          adopted one at a time.
        </p>
        <a
          className="btn btn-lime btn-sm footer-discord"
          href="https://discord.gg/GeYjUwESBm"
          target="_blank"
          rel="noopener noreferrer"
          aria-label="Join the Toke Pals Discord (opens in a new tab)"
        >
          <svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true" focusable="false">
            <path
              fill="currentColor"
              d="M20.317 4.37a19.79 19.79 0 0 0-4.885-1.516.074.074 0 0 0-.079.037c-.21.375-.444.865-.608 1.25a18.27 18.27 0 0 0-5.487 0 12.64 12.64 0 0 0-.617-1.25.077.077 0 0 0-.079-.037A19.736 19.736 0 0 0 3.677 4.37a.07.07 0 0 0-.032.027C.533 9.046-.32 13.58.099 18.058a.082.082 0 0 0 .031.056 19.9 19.9 0 0 0 5.993 3.03.078.078 0 0 0 .084-.028c.462-.63.874-1.295 1.226-1.994a.076.076 0 0 0-.041-.106 13.107 13.107 0 0 1-1.872-.892.077.077 0 0 1-.008-.128c.126-.094.252-.192.372-.291a.074.074 0 0 1 .078-.01c3.928 1.793 8.18 1.793 12.062 0a.074.074 0 0 1 .078.01c.12.098.246.198.373.292a.077.077 0 0 1-.006.127 12.299 12.299 0 0 1-1.873.892.077.077 0 0 0-.041.107c.36.698.772 1.362 1.225 1.993a.076.076 0 0 0 .084.028 19.839 19.839 0 0 0 6.002-3.03.077.077 0 0 0 .032-.054c.5-5.177-.838-9.674-3.549-13.66a.061.061 0 0 0-.031-.03zM8.02 15.33c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.956-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.956 2.418-2.157 2.418zm7.975 0c-1.183 0-2.157-1.085-2.157-2.419 0-1.333.955-2.419 2.157-2.419 1.21 0 2.176 1.096 2.157 2.42 0 1.333-.946 2.418-2.157 2.418z"
            />
          </svg>
          Join our Discord
        </a>
        <a href="#top" className="footer-top">Back to top ↑</a>
      </div>
      <p className="footer-tokelandia">
        Toke Pals is a TokeLandia collection.{' '}
        <a href="https://tokelandia.xyz" target="_blank" rel="noopener noreferrer">
          Explore TokeLandia, the Algorand meta town ↗
        </a>
      </p>
      <FooterLegal />
    </footer>
  );
}

function DiscordLinkPanel({ address, connecting, state, onConnect, onChange, onLink }) {
  const busy = state.step !== 'idle';
  const stepText = {
    preparing: 'Making a safe link request…',
    signing: 'Check your wallet and sign the request.',
    confirming: 'Checking the signature…',
  }[state.step];
  return (
    <section className="discord-link" aria-labelledby="discord-link-title">
      <div className="discord-link-head">
        <span className="kicker">Discord</span>
        <h2 id="discord-link-title">Link your wallet to Discord.</h2>
        <p className="section-lead">
          Run <code>/link</code> in Discord to get a short code. Enter the code here and sign once with your
          wallet. Then the Discord commands use this wallet and skip the wallet option.
        </p>
      </div>
      {address ? (
        <form
          className="discord-link-form"
          onSubmit={(event) => {
            event.preventDefault();
            onLink();
          }}
        >
          <label className="discord-link-field">
            <span>Link code</span>
            <input
              type="text"
              value={state.code}
              onChange={(event) => onChange(event.target.value)}
              placeholder="ABC234"
              autoComplete="off"
              autoCapitalize="characters"
              spellCheck="false"
              maxLength={6}
              disabled={busy}
            />
          </label>
          <button type="submit" className="btn btn-lime" disabled={busy || !state.code.trim()}>
            {busy ? 'Linking…' : 'Link wallet'}
          </button>
        </form>
      ) : (
        <div className="discord-link-empty">
          <p>Connect your Algorand wallet to link it.</p>
          <button type="button" className="btn btn-lime" onClick={onConnect} disabled={connecting}>
            {connecting ? 'Connecting…' : 'Connect wallet'}
          </button>
        </div>
      )}
      {stepText && <p className="discord-link-step">{stepText}</p>}
      {state.error && (
        <p className="discord-link-error" role="alert">
          {state.error}
        </p>
      )}
      {state.done && !state.error && (
        <p className="discord-link-done" role="status">
          Wallet linked. Discord commands now use this wallet.
        </p>
      )}
    </section>
  );
}

export default function App() {
  const [config, setConfig] = useState(null);
  const [collection, setCollection] = useState(null);
  const [state, setState] = useState(null);
  const [booting, setBooting] = useState(true);
  const [bootError, setBootError] = useState(null);
  const [mint, setMint] = useState({ step: 'idle', error: null, prepared: null });
  const [lastMinted, setLastMinted] = useState(null);
  const [toast, setToast] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [filter, setFilter] = useState('all');
  const [hangoutFilter, setHangoutFilter] = useState('all');
  const [holoOnly, setHoloOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [balance, setBalance] = useState({ loading: false, data: null, error: null });
  const [mastery, setMastery] = useState(readMastery);
  const [progress, setProgress] = useState({});
  const [holdings, setHoldings] = useState({ address: null, tokenIds: [], loaded: false });
  const [seedCounts, setSeedCounts] = useState(readSeedTotals);
  const [seedPending, setSeedPending] = useState(readSeedPending);
  const [seedProfile, setSeedProfile] = useState({ address: null, loading: false, data: null, error: null });
  const [claim, setClaim] = useState({ step: 'idle', error: null });
  const [discordLink, setDiscordLink] = useState({ code: '', step: 'idle', error: null, done: false });
  const [playRequest, setPlayRequest] = useState(null);
  const [tab, setTab] = useState(() => routeFromHash().tab);
  const [subTabs, setSubTabs] = useState(initialSubTabs);
  const hubRef = useRef(null);
  const mintBusyRef = useRef(false);
  const seedRetryRef = useRef(null);
  const seedFlushingRef = useRef(false);
  const seedFlushAgainRef = useRef(false);
  const xpQueueRef = useRef(Promise.resolve());

  const { address, connecting, connect, disconnect, signGroup } = usePeraWallet(config?.network?.chainId);
  const treasuryAddress = String(config?.sale?.treasuryAddress || '').trim();
  const isAdmin = Boolean(address && treasuryAddress && address === treasuryAddress);
  const hubTabs = useMemo(() => (isAdmin ? [...TOP_TABS, ADMIN_TAB] : TOP_TABS), [isAdmin]);

  const showToast = useCallback((type, message, extra = {}) => {
    setToast({ id: Date.now() + Math.random(), type, message, ...extra });
  }, []);

  const loadState = useCallback(async () => {
    const next = await api('/api/state');
    setState(next);
    return next;
  }, []);

  const loadConfig = useCallback(async () => {
    const configQuery = encodeURIComponent(window.location.origin);
    const cfg = await api(`/api/config?base=${configQuery}`);
    setConfig(cfg);
    return cfg;
  }, []);

  // Refresh the price when the page comes back to the foreground.
  useEffect(() => {
    const refresh = () => {
      if (!document.hidden) loadConfig().catch(() => {});
    };
    window.addEventListener('focus', refresh);
    document.addEventListener('visibilitychange', refresh);
    return () => {
      window.removeEventListener('focus', refresh);
      document.removeEventListener('visibilitychange', refresh);
    };
  }, [loadConfig]);

  // Initial load: config, collection, and the active ledger.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const configQuery = encodeURIComponent(window.location.origin);
        const [cfg, col] = await Promise.all([api(`/api/config?base=${configQuery}`), api('/api/collection')]);
        const initial = await api('/api/state');
        if (cancelled) return;
        setConfig(cfg);
        setCollection(col);
        setState(initial);
        const requested = Number(new URLSearchParams(window.location.search).get('nug'));
        if (Number.isInteger(requested) && requested >= 1 && requested <= col.tokens.length) {
          setSelectedId(requested);
        }
      } catch (err) {
        if (!cancelled) setBootError(err.message || 'Could not load the app.');
        return;
      }
      if (!cancelled) setBooting(false);
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  // /link in Discord opens the game with the code in the address: /play?link=ABC234.
  useEffect(() => {
    try {
      const fromUrl = new URLSearchParams(window.location.search).get('link');
      if (!fromUrl) return;
      const code = String(fromUrl)
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 6);
      if (code) setDiscordLink((prev) => ({ ...prev, code }));
    } catch {
      /* ignore a bad URL */
    }
  }, []);

  const loadBalance = useCallback(async () => {
    if (!address) {
      setBalance({ loading: false, data: null, error: null });
      return;
    }
    setBalance((prev) => ({ ...prev, loading: true, error: null }));
    try {
      const data = await api(`/api/account/${address}`);
      setBalance({ loading: false, data, error: null });
    } catch (err) {
      setBalance({ loading: false, data: null, error: err.message });
    }
  }, [address]);

  useEffect(() => {
    loadBalance();
  }, [loadBalance]);

  // Also read which Toke Pal assets the wallet holds on chain.
  useEffect(() => {
    if (!address) {
      setHoldings({ address: null, tokenIds: [], loaded: false });
      return undefined;
    }
    let cancelled = false;
    api(`/api/holdings/${address}`)
      .then((result) => {
        if (!cancelled) setHoldings({ address, tokenIds: result.tokenIds || [], loaded: true });
      })
      .catch(() => {
        if (!cancelled) setHoldings({ address, tokenIds: [], loaded: false });
      });
    return () => {
      cancelled = true;
    };
  }, [address, state?.minted]);

  const applyProgressEntry = useCallback((id, entry) => {
    if (!id || !entry) return;
    setProgress((prev) => ({ ...prev, [id]: entry }));
    setMastery((prev) => {
      const current = Math.max(0, Math.floor(Number(prev[id]) || 0));
      const nextXp = Math.max(current, Math.floor(Number(entry.xp) || 0));
      if (nextXp === current) return prev;
      const next = { ...prev, [id]: nextXp };
      writeMastery(next);
      return next;
    });
  }, []);

  const loadProgress = useCallback(async () => {
    try {
      const ownerQuery = address ? `?address=${encodeURIComponent(address)}` : '';
      const data = await api(`/api/progress${ownerQuery}`);
      const map = data?.progress && typeof data.progress === 'object' ? data.progress : {};
      setProgress(map);
      setMastery((prev) => {
        let changed = false;
        const next = { ...prev };
        for (const [id, entry] of Object.entries(map)) {
          const key = Number(id);
          const xp = Math.max(0, Math.floor(Number(entry?.xp) || 0));
          if (key > 0 && xp > (Number(prev[key]) || 0)) {
            next[key] = xp;
            changed = true;
          }
        }
        if (changed) writeMastery(next);
        return changed ? next : prev;
      });
    } catch {
      /* Server progress is optional; local mastery still works. */
    }
  }, [address]);

  const adjustMastery = useCallback((id, delta) => {
    if (!id || !delta) return;
    setMastery((prev) => {
      const current = Math.max(0, Math.floor(Number(prev[id]) || 0));
      const nextXp = Math.max(0, current + delta);
      if (nextXp === current) return prev;
      const next = { ...prev, [id]: nextXp };
      writeMastery(next);
      return next;
    });
  }, []);

  const handleCardXp = useCallback(
    (id, amount) => {
      const gained = Math.max(0, Math.floor(Number(amount) || 0));
      if (!id || !gained) return;
      adjustMastery(id, gained);
      if (!address) return;
      const payload = { tokenId: id, amount: gained, baseUrl: window.location.origin, address };
      const send = () =>
        api('/api/progress/xp', { method: 'POST', body: JSON.stringify(payload) })
          .then((result) => {
            if (result?.progress) {
              applyProgressEntry(id, result.progress);
              const accepted = Math.max(0, Math.floor(Number(result.gained)));
              if (Number.isFinite(accepted) && accepted < gained) adjustMastery(id, accepted - gained);
            }
          })
          .catch((err) => {
            if (err?.code === 'CARD_COOLDOWN' || err?.code === 'RUN_COOLDOWN') {
              adjustMastery(id, -gained);
              loadProgress();
              showToast('error', err.message || 'This card is resting.');
            }
            /* Keep local progress if the server is unavailable. */
          });
      xpQueueRef.current = xpQueueRef.current.then(send, send);
    },
    [address, adjustMastery, applyProgressEntry, loadProgress, showToast]
  );

  const handleRunSave = useCallback(
    (id, run) => {
      if (!id || !run) return Promise.resolve(null);
      if (!address) return Promise.resolve(null);
      const payload = { tokenId: id, run, address };
      const send = () =>
        api('/api/progress/run', { method: 'POST', body: JSON.stringify(payload) })
          .then((result) => {
            // A live server run wins over a fresh or rolled-back local run.
            if (result?.stale && result?.progress) applyProgressEntry(id, result.progress);
            return result;
          })
          .catch((err) => {
            if (err?.status && err.status >= 400 && err.status < 500) {
              // The server refused this run (resting or invalid). Resync and
              // stop retrying; only network errors are retried.
              loadProgress();
              return { stale: true, run: null, rejected: true, code: err.code || 'RUN_REJECTED' };
            }
            throw err;
          });
      const request = xpQueueRef.current.then(send, send);
      xpQueueRef.current = request.then(() => undefined, () => undefined);
      return request;
    },
    [address, applyProgressEntry, loadProgress]
  );

  const handleRunLost = useCallback(
    (id) => {
      if (!id) return Promise.resolve(null);
      if (!address) return Promise.resolve(null);
      const payload = { tokenId: id, baseUrl: window.location.origin, address };
      const send = () =>
        api('/api/progress/run-lost', { method: 'POST', body: JSON.stringify(payload) })
          .then((result) => {
            if (result?.progress) applyProgressEntry(id, result.progress);
            return result;
          })
          .catch((err) => {
            if (err?.code === 'RUN_COOLDOWN' && err?.status && err.status >= 400 && err.status < 500) {
              // The run already ended and the card is resting. Sync and stop.
              loadProgress();
              return { stale: true, run: null, rejected: true, resting: true, code: err.code };
            }
            if (err?.status && err.status >= 400 && err.status < 500) {
              loadProgress();
              return { stale: true, run: null, rejected: true, code: err.code || 'RUN_REJECTED' };
            }
            throw err;
          });
      // Wait for queued XP reports so the last stage and full-run bonus land before the rest starts.
      const request = xpQueueRef.current.then(send, send);
      xpQueueRef.current = request.then(() => undefined, () => undefined);
      return request;
    },
    [address, applyProgressEntry, loadProgress]
  );

  useEffect(() => {
    if (booting) return undefined;
    loadProgress();
    return undefined;
  }, [booting, loadProgress]);

  const rememberSeeds = useCallback((targetAddress, seeds) => {
    const value = Math.max(0, Math.floor(Number(seeds) || 0));
    setSeedCounts((prev) => {
      if ((Number(prev[targetAddress]) || 0) === value) return prev;
      const next = { ...prev, [targetAddress]: value };
      writeSeedTotals(next);
      return next;
    });
  }, []);

  const applyServerSummary = useCallback(
    (targetAddress, result) => {
      const seeds = Math.max(0, Math.floor(Number(result.seeds) || 0));
      rememberSeeds(targetAddress, seeds);
      setSeedProfile((prev) => {
        if (prev.address !== targetAddress) return prev;
        const base = prev.data || {
          address: targetAddress,
          threshold: config?.seeds?.threshold || 1000,
          claimed: 0,
          seed: null,
        };
        return { ...prev, error: null, data: applySeedTotal({ ...base, ...result }, seeds) };
      });
    },
    [config, rememberSeeds]
  );

  // Send queued seeds to the server. The server accepts them at a limited
  // rate; seeds over the limit stay queued and try again shortly.
  const flushPendingSeeds = useCallback(
    async (targetAddress) => {
      if (!targetAddress) return;
      if (seedFlushingRef.current) {
        seedFlushAgainRef.current = true;
        return;
      }
      seedFlushingRef.current = true;
      clearTimeout(seedRetryRef.current);
      let remaining = 0;
      let retryIn = 0;
      try {
        do {
          seedFlushAgainRef.current = false;
          remaining = Math.max(0, Math.floor(Number(readSeedPending()[targetAddress]) || 0));
          while (remaining > 0) {
            const chunk = Math.min(remaining, 500);
            let response;
            try {
              response = await api(`/api/profile/${targetAddress}/seeds`, {
                method: 'POST',
                body: JSON.stringify({ amount: chunk }),
              });
            } catch (err) {
              // 429 means the wallet hit the server seed rate limit.
              if (err?.status === 429) {
                retryIn = Math.max(5, Number(err.extra?.retryAfterSeconds) || 15);
              }
              remaining = Math.max(0, Math.floor(Number(readSeedPending()[targetAddress]) || 0));
              break;
            }
            const accepted = Math.max(0, Math.min(chunk, Math.floor(Number(response.accepted ?? chunk))));
            const current = Math.max(0, Math.floor(Number(readSeedPending()[targetAddress]) || 0));
            remaining = Math.max(0, current - accepted);
            const nextPending = { ...readSeedPending(), [targetAddress]: remaining };
            writeSeedPending(nextPending);
            setSeedPending(nextPending);
            applyServerSummary(targetAddress, response);
            if (accepted < chunk) {
              retryIn = Math.max(5, Number(response.retryAfterSeconds) || 15);
              break;
            }
          }
        } while (seedFlushAgainRef.current && remaining === 0);
      } finally {
        seedFlushingRef.current = false;
      }
      if (remaining > 0 && retryIn > 0) {
        seedRetryRef.current = setTimeout(() => {
          flushPendingSeeds(targetAddress);
        }, Math.min(retryIn, 60) * 1000);
      }
    },
    [applyServerSummary]
  );

  // Wallet seed profile: load the saved total for the connected wallet, then
  // send any seeds still queued on this device.
  useEffect(() => {
    clearTimeout(seedRetryRef.current);
    seedFlushAgainRef.current = false;
    if (!address) {
      setSeedProfile({ address: null, loading: false, data: null, error: null });
      setClaim({ step: 'idle', error: null });
      return undefined;
    }
    let cancelled = false;
    setClaim({ step: 'idle', error: null });
    setSeedProfile({ address, loading: true, data: null, error: null });
    (async () => {
      const data = await api(`/api/profile/${address}`);
      if (cancelled) return;
      const seeds = Math.max(0, Math.floor(Number(data.seeds) || 0));
      rememberSeeds(address, seeds);
      setSeedProfile({ address, loading: false, data: applySeedTotal(data, seeds), error: null });
      flushPendingSeeds(address);
    })().catch((err) => {
      if (cancelled) return;
      const cached = Math.max(0, Math.floor(Number(readSeedTotals()[address]) || 0));
      setSeedProfile({
        address,
        loading: false,
        data: applySeedTotal(
          {
            address,
            threshold: config?.seeds?.threshold || 1000,
            claimed: 0,
            seed: null,
          },
          cached
        ),
        error: err.message || 'Could not load your seed profile.',
      });
    });
    return () => {
      cancelled = true;
      clearTimeout(seedRetryRef.current);
    };
  }, [address, config, flushPendingSeeds, rememberSeeds]);

  // Seeds from a cleared Sticker Flick stage count toward the wallet total.
  const handleSeedsEarned = useCallback(
    (amount) => {
      const gained = Math.max(0, Math.floor(Number(amount) || 0));
      if (!gained || !address) return;
      const nextPending = {
        ...readSeedPending(),
        [address]: Math.max(0, Math.floor(Number(readSeedPending()[address]) || 0)) + gained,
      };
      writeSeedPending(nextPending);
      setSeedPending(nextPending);
      flushPendingSeeds(address);
    },
    [address, flushPendingSeeds]
  );

  // HSED won in AI battles is saved on the server immediately; refresh the
  // wallet profile so the seed panel shows the new balance right away.
  const handleBattleSeeds = useCallback(
    (reward) => {
      const amount = Math.max(0, Math.floor(Number(reward?.amount) || 0));
      if (!amount || !address) return;
      const balance = Number(reward?.balance);
      if (Number.isFinite(balance) && balance >= 0) {
        const total = Math.max(0, Math.floor(balance));
        rememberSeeds(address, total);
        setSeedProfile((prev) => {
          if (prev.address !== address) return prev;
          const base = prev.data || {
            address,
            threshold: config?.seeds?.threshold || 1000,
            claimed: 0,
            seed: null,
          };
          return { ...prev, error: null, data: applySeedTotal({ ...base, seeds: total }, total) };
        });
      }
      api(`/api/profile/${address}`)
        .then((data) => {
          const seeds = Math.max(0, Math.floor(Number(data.seeds) || 0));
          rememberSeeds(address, seeds);
          setSeedProfile((prev) =>
            prev.address === address
              ? { ...prev, loading: false, error: null, data: applySeedTotal(data, seeds) }
              : prev
          );
        })
        .catch(() => {});
    },
    [address, config, rememberSeeds]
  );

  // Poke, Treat or Pet an owned card. The server saves bond and daily rewards.
  const handleCare = useCallback(
    async (tokenId, action) => {
      if (!address || !tokenId || !action) return null;
      let result;
      try {
        result = await api('/api/care', {
          method: 'POST',
          body: JSON.stringify({ address, tokenId, action, baseUrl: window.location.origin }),
        });
      } catch (err) {
        if (err?.code === 'CARE_COOLDOWN') loadProgress();
        showToast('error', err.message || 'Care could not be saved. Please try again.');
        return null;
      }
      if (result?.progress) applyProgressEntry(tokenId, result.progress);
      const balance = Number(result?.seedsBalance);
      if (Number.isFinite(balance) && balance >= 0) {
        rememberSeeds(address, balance);
        setSeedProfile((prev) => {
          if (prev.address !== address) return prev;
          const base = prev.data || {
            address,
            threshold: config?.seeds?.threshold || 1000,
            claimed: 0,
            seed: null,
          };
          return { ...prev, error: null, data: applySeedTotal({ ...base, seeds: balance }, balance) };
        });
      }
      const gained = result?.gained || {};
      const bits = [];
      if (Number(gained.seeds) > 0) {
        bits.push(`+${gained.seeds} seed${Number(gained.seeds) === 1 ? '' : 's'}`);
      }
      if (Number(gained.xp) > 0) bits.push(`+${gained.xp} XP`);
      if (Number(gained.bonusBond) > 0) bits.push(`+${gained.bonusBond} bonus bond`);
      if (result?.badgeUnlocked) {
        const extra = bits.length ? ` (${bits.join(' · ')})` : '';
        showToast('success', `Care Pal badge unlocked on #${pad(tokenId)}${extra}.`);
      } else if (bits.length) {
        showToast('success', `#${pad(tokenId)}: ${bits.join(' · ')}.`);
      }
      return result;
    },
    [address, applyProgressEntry, config, loadProgress, rememberSeeds, showToast]
  );

  // Pod care for a card still in the box: small bond and XP head start, no seeds.
  const handlePodCare = useCallback(
    async (tokenId, action) => {
      if (!tokenId || !action) return null;
      let result;
      try {
        result = await api('/api/care/pod', {
          method: 'POST',
          body: JSON.stringify({ tokenId, action, visitor: podVisitorId() }),
        });
      } catch (err) {
        if (err?.code === 'CARE_COOLDOWN') loadProgress();
        showToast('error', err.message || 'Pod care could not be saved. Please try again.');
        return null;
      }
      if (result?.progress) applyProgressEntry(tokenId, result.progress);
      const gained = result?.gained || {};
      const bits = [];
      if (Number(gained.xp) > 0) bits.push(`+${gained.xp} XP`);
      if (Number(gained.seeds) > 0) bits.push(`+${gained.seeds} seeds saved for its first owner`);
      if (Number(gained.bond) > 0) bits.push(`+${gained.bond} bond`);
      if (result?.badgeUnlocked) {
        const extra = bits.length ? ` (${bits.join(' · ')})` : '';
        showToast('success', `Pod Raised badge unlocked on #${pad(tokenId)}${extra}!`);
      } else if (bits.length) {
        showToast('success', `#${pad(tokenId)}: ${bits.join(' · ')}.`);
      } else {
        showToast('info', `#${pad(tokenId)} is already at the pod head start cap. Thanks for caring!`);
      }
      return result;
    },
    [applyProgressEntry, loadProgress, showToast]
  );

  const handleClaimSeeds = useCallback(async () => {
    if (!address || claim.step !== 'idle') return;
    setClaim({ step: 'preparing', error: null });
    let claimId = null;
    try {
      const prepared = await api('/api/seeds/claim/prepare', {
        method: 'POST',
        body: JSON.stringify({ address }),
      });
      claimId = prepared.claimId;
      let signedTxns = [];
      if (prepared.txns?.length) {
        setClaim({ step: 'signing', error: null });
        try {
          signedTxns = await signGroup(prepared, address, 'Collect seed tokens');
        } catch (signErr) {
          await api('/api/seeds/claim/cancel', {
            method: 'POST',
            body: JSON.stringify({ claimId }),
          }).catch(() => {});
          if (isCancellation(signErr)) {
            setClaim({ step: 'idle', error: null });
            showToast('info', 'Seed collection cancelled. Nothing was sent.');
            return;
          }
          throw new Error(errorText(signErr));
        }
      }
      setClaim({ step: 'confirming', error: null });
      const result = await api('/api/seeds/claim/submit', {
        method: 'POST',
        body: JSON.stringify({ claimId, signedTxns }),
      });
      if (result.profile) {
        const seeds = Math.max(0, Math.floor(Number(result.profile.seeds) || 0));
        rememberSeeds(address, seeds);
        setSeedProfile({ address, loading: false, data: applySeedTotal(result.profile, seeds), error: null });
      }
      setClaim({ step: 'idle', error: null });
      const count = Number(result.claim?.amount) || 1;
      showToast(
        'success',
        `Withdrew ${count} seed token${count === 1 ? '' : 's'} (ASA #${result.claim?.assetId || '781911512'}).`,
        { record: { txId: result.claim?.txId, assetId: result.claim?.assetId } }
      );
    } catch (err) {
      if (claimId) {
        await api('/api/seeds/claim/cancel', {
          method: 'POST',
          body: JSON.stringify({ claimId }),
        }).catch(() => {});
      }
      const message = err.message || 'The seed collection did not finish. Please try again.';
      setClaim({ step: 'idle', error: message });
      showToast('error', message);
    }
  }, [address, claim.step, rememberSeeds, showToast, signGroup]);

  useEffect(() => {
    if (!toast) return undefined;
    const timer = setTimeout(() => setToast(null), 7000);
    return () => clearTimeout(timer);
  }, [toast]);

  const handleConnect = useCallback(async () => {
    try {
      const account = await connect();
      if (account) showToast('info', `Wallet connected: ${shortAddress(account, 6, 6)}`);
      return account;
    } catch (err) {
      showToast('error', err.message || 'Could not connect the wallet.');
      throw err;
    }
  }, [connect, showToast]);

  const handleDisconnect = useCallback(async () => {
    await disconnect();
    setLastMinted(null);
    showToast('info', 'Wallet disconnected.');
  }, [disconnect, showToast]);

  const handleDiscordLinkChange = useCallback((value) => {
    const code = String(value || '')
      .toUpperCase()
      .replace(/[^A-Z0-9]/g, '')
      .slice(0, 6);
    setDiscordLink((prev) => ({ ...prev, code, error: null }));
  }, []);

  const handleDiscordLink = useCallback(async () => {
    if (discordLink.step !== 'idle') return;
    if (!address) {
      await handleConnect().catch(() => {});
      return;
    }
    const code = String(discordLink.code || '').trim();
    if (!code) {
      setDiscordLink((prev) => ({
        ...prev,
        error: 'Enter the code from /link in Discord.',
        done: false,
      }));
      return;
    }
    setDiscordLink((prev) => ({ ...prev, step: 'preparing', error: null, done: false }));
    try {
      const prepared = await api('/api/discord/link/prepare', {
        method: 'POST',
        body: JSON.stringify({ code, address }),
      });
      setDiscordLink((prev) => ({ ...prev, step: 'signing', error: null }));
      let signedTxn;
      try {
        const signedTxns = await signGroup(prepared, address, 'Link your wallet to Discord');
        signedTxn = signedTxns?.[0];
      } catch (signErr) {
        if (isCancellation(signErr)) {
          setDiscordLink((prev) => ({ ...prev, step: 'idle', error: null }));
          showToast('info', 'Wallet link cancelled. Nothing was sent.');
          return;
        }
        throw new Error(errorText(signErr));
      }
      setDiscordLink((prev) => ({ ...prev, step: 'confirming', error: null }));
      await api('/api/discord/link/confirm', {
        method: 'POST',
        body: JSON.stringify({ attemptId: prepared.attemptId, address, signedTxn }),
      });
      setDiscordLink({ code: '', step: 'idle', error: null, done: true });
      showToast('success', 'Wallet linked to Discord. Discord commands now use this wallet.');
    } catch (err) {
      const message = err.message || 'The wallet link did not finish. Please try again.';
      setDiscordLink((prev) => ({ ...prev, step: 'idle', error: message }));
      showToast('error', message);
    }
  }, [address, discordLink.code, discordLink.step, handleConnect, showToast, signGroup]);

  const handleMint = useCallback(async () => {
    if (mintBusyRef.current) return;
    if (!config || !collection || !state || state.soldOut || state.inProgress) return;

    const bytes = new TextEncoder().encode(
      new URL('/a/420.png#i', config.metadataBase || window.location.origin).href
    ).length;
    if (bytes > (config.assetUrlMaxBytes || 96)) {
      showToast('error', 'Minting needs a shorter public URL. Set PUBLIC_BASE_URL to a shorter https address.');
      return;
    }

    if (!address) {
      await handleConnect().catch(() => {});
      return;
    }

    mintBusyRef.current = true;
    setLastMinted(null);
    setMint({ step: 'preparing', error: null, prepared: null });
    let prepared = null;

    try {
      prepared = await api('/api/mint/prepare', {
        method: 'POST',
        body: JSON.stringify({ address, baseUrl: window.location.origin }),
      });
      if (Number(prepared.priceMicroAlgos) !== Number(config.mintCostMicroAlgos)) {
        showToast(
          'info',
          `The price is now ${Number(prepared.priceMicroAlgos) / 1_000_000} ALGO. Your wallet shows the current price.`
        );
        loadConfig().catch(() => {});
      }
      setMint({ step: 'signing', error: null, prepared });

      let signedTxns;
      try {
        signedTxns = await signGroup(prepared, address);
      } catch (signErr) {
        await api('/api/mint/cancel', {
          method: 'POST',
          body: JSON.stringify({ attemptId: prepared.attemptId }),
        }).catch(() => {});
        prepared = null;
        if (isCancellation(signErr)) {
          setMint({ step: 'idle', error: null, prepared: null });
          showToast('info', 'Purchase cancelled. Nothing was sent.');
          return;
        }
        throw new Error(errorText(signErr));
      }
      setMint({ step: 'confirming', error: null, prepared });
      const response = await api('/api/mint/submit', {
        method: 'POST',
        body: JSON.stringify({ attemptId: prepared.attemptId, signedTxns }),
      });

      const record = response.minted;
      if (response.state) {
        setState(response.state);
      } else {
        await loadState();
      }
      const podSeeds = Math.max(
        0,
        Math.floor(Number(response.podTreatSeeds ?? record?.podTreatSeeds) || 0)
      );
      const tokenData = collection.tokens[record.token - 1];
      const richRecord = { ...record, tokenData };
      setLastMinted(richRecord);
      setMint({ step: 'idle', error: null, prepared: null });
      const podSeedNote = podSeeds > 0 ? ` +${podSeeds} saved pod Treat seeds added to your seeds.` : '';
      setToast({
        id: Date.now() + Math.random(),
        type: 'success',
        message: `Toke Pal #${pad(record.token)} is yours. Paid ${Number(record.priceMicroAlgos) / 1_000_000} ALGO. ASA #${record.assetId}.${podSeedNote}`,
        record: richRecord,
      });
      if (podSeeds > 0 && address) {
        // The sale paid the saved pod Treat seeds to this wallet. Refresh the count.
        api(`/api/profile/${address}`)
          .then((data) => {
            const seeds = Math.max(0, Math.floor(Number(data.seeds) || 0));
            rememberSeeds(address, seeds);
            setSeedProfile((prev) =>
              prev.address === address
                ? { ...prev, loading: false, error: null, data: applySeedTotal(data, seeds) }
                : prev
            );
          })
          .catch(() => {
            const cached =
              Math.max(0, Math.floor(Number(readSeedTotals()[address]) || 0)) + podSeeds;
            rememberSeeds(address, cached);
            setSeedProfile((prev) => {
              if (prev.address !== address) return prev;
              const base = prev.data || {
                address,
                threshold: config?.seeds?.threshold || 1000,
                claimed: 0,
                seed: null,
              };
              return { ...prev, loading: false, error: null, data: applySeedTotal({ ...base, seeds: cached }, cached) };
            });
          });
      }
      loadBalance();
      // The next pal can cost more once this sale moves the ladder.
      loadConfig().catch(() => {});
    } catch (err) {
      if (prepared && err?.code !== 'CONFIRMATION_TIMEOUT') {
        await api('/api/mint/cancel', {
          method: 'POST',
          body: JSON.stringify({ attemptId: prepared.attemptId }),
        }).catch(() => {});
      }
      setMint({ step: 'idle', error: err.message || 'The purchase did not finish. Please try again.', prepared: null });
      loadState().catch(() => {});
      loadConfig().catch(() => {});
    } finally {
      mintBusyRef.current = false;
    }
  }, [address, collection, config, handleConnect, loadBalance, loadConfig, loadState, rememberSeeds, showToast, signGroup, state]);

  const selectTab = useCallback((key, options = {}) => {
    let nextTab = key;
    let nextSub = null;
    if (!TOP_KEYS.includes(key)) {
      const parent = Object.keys(SUB_TABS).find((parentKey) =>
        SUB_TABS[parentKey].some((item) => item.key === key)
      );
      if (!parent) return;
      nextTab = parent;
      nextSub = key;
    }
    const { scroll = true, updateHash = true } = options;
    setTab(nextTab);
    if (nextSub) setSubTabs((prev) => ({ ...prev, [nextTab]: nextSub }));
    else if (nextTab === 'play') setSubTabs((prev) => ({ ...prev, play: 'select' }));
    if (updateHash) {
      const hash = nextSub || nextTab;
      try {
        window.history.replaceState(null, '', `#${hash}`);
      } catch {
        /* history may be restricted */
      }
    }
    if (scroll) {
      window.requestAnimationFrame(() => {
        hubRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      });
    }
  }, []);

  // The admin tab is only for the connected treasury wallet.
  useEffect(() => {
    if (tab === 'admin' && !isAdmin) selectTab('adopt', { scroll: false });
  }, [tab, isAdmin, selectTab]);

  const openModal = useCallback((id) => {
    setSelectedId(id);
    try {
      const url = new URL(window.location.href);
      url.searchParams.set('nug', String(id));
      url.hash = `nug-${id}`;
      window.history.replaceState(null, '', url);
    } catch {
      /* history may be restricted */
    }
  }, []);

  const closeModal = useCallback(() => {
    setSelectedId(null);
    try {
      const url = new URL(window.location.href);
      url.searchParams.delete('nug');
      url.hash = '';
      window.history.replaceState(null, '', url.pathname + url.search);
    } catch {
      /* history may be restricted */
    }
  }, []);

  const playCard = useCallback((id) => {
    closeModal();
    selectTab('game');
    setPlayRequest({ id, nonce: `${Date.now()}-${Math.random()}` });
  }, [closeModal, selectTab]);

  // Hash links such as /#book open the matching tab, including on first load.
  useEffect(() => {
    if (booting) return undefined;
    const applyHash = () => {
      const raw = window.location.hash.replace(/^#/, '');
      if (raw === 'top') {
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      if (raw.startsWith('nug-')) return;
      const route = routeFromHash();
      setTab(route.tab);
      if (route.sub) setSubTabs((prev) => ({ ...prev, [route.tab]: route.sub }));
      else if (route.tab === 'play') setSubTabs((prev) => ({ ...prev, play: 'select' }));
      if (HASH_ROUTES[raw]) {
        window.requestAnimationFrame(() => {
          hubRef.current?.scrollIntoView({ block: 'start' });
        });
      }
    };
    applyHash();
    window.addEventListener('hashchange', applyHash);
    return () => window.removeEventListener('hashchange', applyHash);
  }, [booting]);

  const tokens = collection?.tokens || [];
  const mintedMap = useMemo(() => new Map((state?.mints || []).map((record) => [record.token, record])), [state]);

  // Every Toke Pal asset the connected wallet holds on chain, including the
  // unsold pals kept in the treasury wallet. Used to show held cards in the
  // Sticker Book and Pal-dex.
  const heldIds = useMemo(() => {
    if (!state?.mints) return [];
    if (!address) return [];
    const ids = new Set();
    if (holdings.address === address && holdings.loaded) {
      // The chain says which cards this wallet really holds.
      for (const id of holdings.tokenIds) ids.add(id);
    } else {
      // Fallback while the holdings call loads or if the node is unavailable.
      for (const record of state.mints) {
        if (record.owner === address) ids.add(record.token);
      }
    }
    return [...ids].sort((a, b) => a - b);
  }, [state, address, holdings]);
  const heldSet = useMemo(() => new Set(heldIds), [heldIds]);
  // Any Toke Pal held in the wallet works for play and care, including pals
  // received by trade. Adoption is not required.
  const ownedIds = heldIds;
  const ownedSet = heldSet;
  const localSeeds = address ? Math.max(0, Math.floor(Number(seedCounts[address]) || 0)) : 0;
  const profileSeeds =
    seedProfile.address === address && seedProfile.data ? Math.max(0, Math.floor(Number(seedProfile.data.seeds) || 0)) : 0;
  const mySeeds = Math.max(localSeeds, profileSeeds);
  const pendingSeeds = address ? Math.max(0, Math.floor(Number(seedPending[address]) || 0)) : 0;
  const spotlightId = spotlightIdForDate(new Date(), tokens.length || 420);

  const drawnToken = mint.prepared?.token ? tokens[mint.prepared.token - 1] : null;
  let featured = null;
  if (tokens.length) {
    if (state?.soldOut) featured = tokens[tokens.length - 1];
    else if (drawnToken) featured = drawnToken;
    else featured = tokens[spotlightId - 1] || tokens[0];
  }
  const selectedToken = selectedId ? tokens[selectedId - 1] : null;
  const selectedRecord = selectedId ? mintedMap.get(selectedId) : null;

  const assetUrlBytes = config
    ? new TextEncoder().encode(
        new URL('/a/420.png#i', config.metadataBase || window.location.origin).href
      ).length
    : 0;
  const maxUrlBytes = config?.assetUrlMaxBytes || 96;
  const urlTooLong = assetUrlBytes > maxUrlBytes;

  const required = config ? BigInt(config.requiredSpendableMicroAlgos) : 5102000n;
  const spendable = balance.data ? BigInt(balance.data.spendableMicroAlgos) : null;
  const insufficient = Boolean(address) && spendable !== null && spendable < required;
  const checkingWallet = Boolean(address) && balance.loading && !balance.data;
  const mintBusy = mint.step !== 'idle';

  const handleFilter = (next) => {
    setFilter(next);
    setPage(1);
  };

  const handleHangoutFilter = (next) => {
    setHangoutFilter(next);
    setPage(1);
  };

  const toggleHolo = () => {
    setHoloOnly((value) => !value);
    setPage(1);
  };

  const resetFilters = () => {
    setFilter('all');
    setHangoutFilter('all');
    setHoloOnly(false);
    setPage(1);
  };

  const handlePageChange = (next) => {
    setPage(Math.max(1, Math.floor(Number(next) || 1)));
    window.requestAnimationFrame(() => {
      document.getElementById('paldex')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    });
  };

  const openRandom = () => {
    if (tokens.length) openModal(1 + Math.floor(Math.random() * tokens.length));
  };

  const tabBadge = (key) => {
    if (key === 'adopt') return `${saleInfoForConfig(config).priceAlgo} ALGO`;
    if (key === 'play') return `${ownedIds.length} card${ownedIds.length === 1 ? '' : 's'}`;
    if (key === 'collect') return tokens.length || 420;
    return null;
  };

  const subTabBadge = (key) => {
    if (key === 'select') return null;
    if (key === 'game') return HOLES.length;
    if (key === 'battle') return 'AI';
    if (key === 'book') return ownedIds.length;
    if (key === 'paldex') return tokens.length || 420;
    if (key === 'powers') return CARD_POWERS.length;
    return null;
  };

  const onHubTabKeyDown = (event, index) => {
    let nextIndex = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % hubTabs.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + hubTabs.length) % hubTabs.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = hubTabs.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const key = hubTabs[nextIndex].key;
    selectTab(key, { scroll: false });
    window.requestAnimationFrame(() => document.getElementById(`tab-${key}`)?.focus());
  };

  const onSubTabKeyDown = (event, index, parentKey) => {
    const list = SUB_TABS[parentKey] || [];
    if (!list.length) return;
    let nextIndex = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % list.length;
    else if (event.key === 'ArrowLeft') nextIndex = (index - 1 + list.length) % list.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = list.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    const item = list[nextIndex];
    if (!item) return;
    selectTab(item.key, { scroll: false });
    window.requestAnimationFrame(() => document.getElementById(`subtab-${item.key}`)?.focus());
  };

  if (booting) {
    return (
      <div className="boot-screen">
        <div className="boot-mark"><Mascot size={64} /></div>
        <p className="boot-title">Toke Pals</p>
        <p className="boot-sub">Warming up the pod…</p>
      </div>
    );
  }

  if (bootError || !config || !collection) {
    return (
      <div className="boot-screen">
        <div className="boot-mark"><Mascot size={64} /></div>
        <p className="boot-title">The pals are hiding.</p>
        <p className="boot-sub">{bootError || 'Could not load the app.'}</p>
        <button type="button" className="btn btn-pink" onClick={() => window.location.reload()}>Try again</button>
      </div>
    );
  }

  return (
    <div className="app">
      <Header
        config={config}
        address={address}
        connecting={connecting}
        balance={balance}
        seedTotal={mySeeds}
        tab={tab}
        admin={isAdmin}
        onSelectTab={selectTab}
        onConnect={handleConnect}
        onDisconnect={handleDisconnect}
      />

      <main id="top">
        <section id="hub" className="hub" ref={hubRef} aria-label="Adopt, play, collect and learn">
          <div className="hub-head">
            <span className="kicker">Adopt · Play · Collect · Info</span>
            <span className="hub-head-note">Switch tabs any time. Your game stays where you left it.</span>
          </div>
          <div className="hub-tabs" role="tablist" aria-label="Main sections">
            {hubTabs.map((item, index) => {
              const selected = tab === item.key;
              const badge = tabBadge(item.key);
              return (
                <button
                  key={item.key}
                  type="button"
                  role="tab"
                  id={`tab-${item.key}`}
                  aria-selected={selected}
                  aria-controls={`panel-${item.key}`}
                  tabIndex={selected ? 0 : -1}
                  className={`hub-tab ${selected ? 'is-active' : ''}`}
                  onClick={() => selectTab(item.key)}
                  onKeyDown={(event) => onHubTabKeyDown(event, index)}
                >
                  <span className="hub-tab-top">
                    <span className="hub-tab-label">{item.label}</span>
                    {badge !== null && <span className="hub-tab-badge">{badge}</span>}
                  </span>
                  <span className="hub-tab-hint">{item.hint}</span>
                </button>
              );
            })}
          </div>

          <div
            id="panel-adopt"
            className="hub-panel"
            role="tabpanel"
            aria-labelledby="tab-adopt"
            hidden={tab !== 'adopt'}
          >
            <section className="hero">
              <div className="hero-inner">
                <div className="hero-copy">
                  <p className="hero-eyebrow"><span aria-hidden="true">★</span> 420 one-of-one Toke Pals · Algorand</p>
                  <h1>
                    Adopt a Toke Pal.
                    <span className="hl">Tiny stoner. Big mood.</span>
                  </h1>
                  <p className="hero-lead">
                    Ten hand-drawn pals, seven strain colours and six hangouts. Every pal is a playable
                    card in Sticker Flick with its own stats, a Signature Move and a Mastery track. No
                    batch button and no quantity picker: each mint draws one random pal for your wallet.
                  </p>
                  <p className="hero-hint">
                    <span aria-hidden="true">▶</span> The pod shows today&apos;s pal. Press adopt to draw a random
                    pal from the box. Poke, treat or pet it to give it a small head start before it is
                    adopted.
                  </p>
                </div>

                {featured && (
                  <PalPod
                    config={config}
                    state={state}
                    token={featured}
                    mint={mint}
                    lastMinted={lastMinted}
                    address={address}
                    connecting={connecting}
                    balance={balance}
                    balanceLoading={balance.loading}
                    insufficient={insufficient}
                    checkingWallet={checkingWallet}
                    urlTooLong={urlTooLong}
                    assetUrlBytes={assetUrlBytes}
                    maxUrlBytes={maxUrlBytes}
                    onMint={handleMint}
                    onConnect={handleConnect}
                    onRefreshBalance={loadBalance}
                    owned={ownedSet.has(featured.id)}
                    adopted={mintedMap.has(featured.id) || Boolean(drawnToken)}
                    care={progress[featured.id]?.care || null}
                    onCare={handleCare}
                    onPodCare={handlePodCare}
                  />
                )}
              </div>
            </section>

            <SeedProfile
              config={config}
              address={address}
              connecting={connecting}
              profile={seedProfile}
              claim={claim}
              pending={pendingSeeds}
              onConnect={handleConnect}
              onClaim={handleClaimSeeds}
            />

            <Marquee
              items={['420 POCKET PALS', '10 PALS', '7 STRAINS', '6 HANGOUTS', '1 IN 5 HOLO', 'ONE MINT AT A TIME', 'ON ALGORAND']}
            />
          </div>

          <div
            id="panel-play"
            className="hub-panel"
            role="tabpanel"
            aria-labelledby="tab-play"
            hidden={tab !== 'play'}
          >
            <SubTabs
              parentKey="play"
              label="Play"
              tabs={SUB_TABS.play}
              active={subTabs.play}
              badges={subTabBadge}
              onSelect={selectTab}
              onKeyDown={onSubTabKeyDown}
            />
            <div
              id="panel-select"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-select"
              hidden={subTabs.play !== 'select'}
            >
              <section className="play-select" aria-labelledby="play-select-title">
                <div className="play-select-head">
                  <span className="kicker">Choose a game</span>
                  <h2 id="play-select-title">Pick your game.</h2>
                  <p className="section-lead">
                    Play Sticker Flick to clear stages and level your cards, take a card into an AI
                    battle to win HSED, or enter your best card in the free Weekly Royal. Choose one
                    to start.
                  </p>
                </div>
                <div className="play-options">
                  <button
                    type="button"
                    className="play-option play-option-flick"
                    onClick={() => selectTab('game')}
                  >
                    <span className="play-option-art">
                      <img
                        className="play-option-bg"
                        src="/game/hangouts/couch-fort.jpg"
                        alt=""
                        width="480"
                        height="270"
                        draggable="false"
                      />
                      <img
                        className="play-option-pal"
                        src="/game/pals/budling.png"
                        alt=""
                        width="132"
                        height="132"
                        draggable="false"
                      />
                    </span>
                    <span className="play-option-body">
                      <span className="play-option-tag">12 stages · Mastery XP</span>
                      <strong>Sticker Flick</strong>
                      <span className="play-option-desc">
                        Flick your pal into the snack bowl. Clear stages, use Signature Moves and level
                        up your cards.
                      </span>
                      <span className="play-option-cta">Play Sticker Flick →</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="play-option play-option-battle"
                    onClick={() => selectTab('battle')}
                  >
                    <span className="play-option-art">
                      <img
                        className="play-option-seed"
                        src="/game/seed.png"
                        alt=""
                        width="120"
                        height="120"
                        draggable="false"
                      />
                      <img
                        className="play-option-pal"
                        src="/game/pals/shroomie.png"
                        alt=""
                        width="132"
                        height="132"
                        draggable="false"
                      />
                    </span>
                    <span className="play-option-body">
                      <span className="play-option-tag">AI rival · HSED wins</span>
                      <strong>AI Battle</strong>
                      <span className="play-option-desc">
                        Fight a leveled card you own against an AI rival. Wins earn HSED, and higher levels
                        pay more HSED per win.
                      </span>
                      <span className="play-option-cta">Open AI Battle →</span>
                    </span>
                  </button>
                  <button
                    type="button"
                    className="play-option play-option-battle play-option-royal"
                    onClick={() => selectTab('royal')}
                  >
                    <span className="play-option-art">
                      <img
                        className="play-option-seed"
                        src="/game/seed.png"
                        alt=""
                        width="120"
                        height="120"
                        draggable="false"
                      />
                      <img
                        className="play-option-pal"
                        src="/game/pals/puff-cloud.png"
                        alt=""
                        width="132"
                        height="132"
                        draggable="false"
                      />
                    </span>
                    <span className="play-option-body">
                      <span className="play-option-tag">Free weekly · Top 5 HSED</span>
                      <strong>Weekly Royal</strong>
                      <span className="play-option-desc">
                        Enter one card for free. Every Tuesday at 22:20 UTC the arena runs one Battle
                        Royal. The top 5 cards win HSED seeds.
                      </span>
                      <span className="play-option-cta">Open Weekly Royal →</span>
                    </span>
                  </button>
                </div>
                <DiscordLinkPanel
                  address={address}
                  connecting={connecting}
                  state={discordLink}
                  onConnect={handleConnect}
                  onChange={handleDiscordLinkChange}
                  onLink={handleDiscordLink}
                />
                {ownedIds.length === 0 && (
                  <p className="play-select-note">
                    You need a card to play.{' '}
                    <button type="button" className="text-btn" onClick={() => selectTab('adopt')}>
                      Adopt a pal first →
                    </button>
                  </p>
                )}
              </section>
            </div>
            <div
              id="panel-game"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-game"
              hidden={subTabs.play !== 'game'}
            >
              <StickerFlick
                tokens={tokens}
                ownedIds={ownedIds}
                spotlightId={spotlightId}
                mastery={mastery}
                progress={progress}
                onCardXp={handleCardXp}
                onRunSave={handleRunSave}
                onRunLost={handleRunLost}
                onSeedsEarned={handleSeedsEarned}
                playRequest={playRequest}
                onAdopt={() => selectTab('adopt')}
                active={tab === 'play' && subTabs.play === 'game'}
                runScope={`real:${address || ''}`}
              />
            </div>
            <div
              id="panel-battle"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-battle"
              hidden={subTabs.play !== 'battle'}
            >
              <Battle
                tokens={tokens}
                ownedIds={ownedIds}
                progress={progress}
                mastery={mastery}
                address={address}
                connecting={connecting}
                config={config}
                onConnect={handleConnect}
                onProgress={applyProgressEntry}
                onSeedsReward={handleBattleSeeds}
                onReloadProgress={loadProgress}
                onCare={handleCare}
              />
            </div>
            <div
              id="panel-royal"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-royal"
              hidden={subTabs.play !== 'royal'}
            >
              <Royal
                tokens={tokens}
                ownedIds={ownedIds}
                progress={progress}
                mastery={mastery}
                address={address}
                connecting={connecting}
                config={config}
                onConnect={handleConnect}
                onAdopt={() => selectTab('adopt')}
                signGroup={signGroup}
              />
            </div>
          </div>

          <div
            id="panel-leaders"
            className="hub-panel"
            role="tabpanel"
            aria-labelledby="tab-leaders"
            hidden={tab !== 'leaders'}
          >
            <Leaderboard tokens={tokens} config={config} address={address} />
          </div>

          <div
            id="panel-collect"
            className="hub-panel"
            role="tabpanel"
            aria-labelledby="tab-collect"
            hidden={tab !== 'collect'}
          >
            <SubTabs
              parentKey="collect"
              label="Collect"
              tabs={SUB_TABS.collect}
              active={subTabs.collect}
              badges={subTabBadge}
              onSelect={selectTab}
              onKeyDown={onSubTabKeyDown}
            />
            <div
              id="panel-book"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-book"
              hidden={subTabs.collect !== 'book'}
            >
                              <StickerBook
                  tokens={tokens}
                  ownedIds={ownedIds}
                  heldIds={heldIds}
                  mastery={mastery}
                  progress={progress}
                  onSelect={openModal}
                />
            </div>
            <div
              id="panel-paldex"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-paldex"
              hidden={subTabs.collect !== 'paldex'}
            >
                              <PalDex
                  tokens={tokens}
                  mintedMap={mintedMap}
                  heldIds={heldIds}
                  state={state}
                filter={filter}
                hangoutFilter={hangoutFilter}
                holoOnly={holoOnly}
                onFilterChange={handleFilter}
                onHangoutChange={handleHangoutFilter}
                onHoloToggle={toggleHolo}
                onResetFilters={resetFilters}
                onRandom={openRandom}
                page={page}
                onPageChange={handlePageChange}
                onSelect={openModal}
              />
            </div>
          </div>

          {isAdmin && (
            <div
              id="panel-admin"
              className="hub-panel"
              role="tabpanel"
              aria-labelledby="tab-admin"
              hidden={tab !== 'admin'}
            >
              <AdminPanel config={config} />
            </div>
          )}

          <div
            id="panel-info"
            className="hub-panel"
            role="tabpanel"
            aria-labelledby="tab-info"
            hidden={tab !== 'info'}
          >
            <SubTabs
              parentKey="info"
              label="Info"
              tabs={SUB_TABS.info}
              active={subTabs.info}
              badges={subTabBadge}
              onSelect={selectTab}
              onKeyDown={onSubTabKeyDown}
            />
            <div
              id="panel-facts"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-facts"
              hidden={subTabs.info !== 'facts'}
            >
              <FactsStrip config={config} />
              <FundsBreakdown config={config} />
            </div>
            <div
              id="panel-how"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-how"
              hidden={subTabs.info !== 'how'}
            >
              <HowItWorks config={config} />
            </div>
            <div
              id="panel-chain"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-chain"
              hidden={subTabs.info !== 'chain'}
            >
              <BlockchainInfo config={config} />
            </div>
            <div
              id="panel-powers"
              className="hub-panel hub-subpanel"
              role="tabpanel"
              aria-labelledby="subtab-powers"
              hidden={subTabs.info !== 'powers'}
            >
              <CardPowers />
            </div>
          </div>
        </section>
      </main>

      <Footer config={config} />

      {selectedToken && (
        <PalModal
          token={selectedToken}
          record={selectedRecord}
          owned={ownedSet.has(selectedToken.id)}
          mastery={mastery}
          progress={progress}
          state={state}
          config={config}
          address={address}
          connecting={connecting}
          balanceLoading={balance.loading}
          insufficient={insufficient}
          mintBusy={mintBusy}
          urlTooLong={urlTooLong}
          assetUrlBytes={assetUrlBytes}
          maxUrlBytes={maxUrlBytes}
          onClose={closeModal}
          onMint={() => {
            closeModal();
            handleMint();
          }}
          onConnect={() => {
            handleConnect().catch(() => {});
          }}
          onPlay={playCard}
          onCare={handleCare}
        />
      )}

      {toast && (
        <div className={`toast toast-${toast.type}`} role="status">
          <span className="toast-dot" aria-hidden="true" />
          <div className="toast-copy">
            <span>{toast.message}</span>
            {toast.record?.txId ? (
              <a href={`${config.network.explorerBase}/tx/${toast.record.txId}/`} target="_blank" rel="noreferrer">
                View transaction <ArrowIcon size={11} />
              </a>
            ) : toast.record?.assetId ? (
              <a href={`${config.network.explorerBase}/asset/${toast.record.assetId}/`} target="_blank" rel="noreferrer">
                View on explorer <ArrowIcon size={11} />
              </a>
            ) : null}
          </div>
          <button type="button" className="toast-close" onClick={() => setToast(null)} aria-label="Dismiss message">✕</button>
        </div>
      )}
    </div>
  );
}

