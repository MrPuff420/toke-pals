import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { BATTLE_COOLDOWN_MINUTES, MASTERY_MAX, battleWinSeedsForLevel, levelForXp, restLabel } from './mastery.js';
import { playSound, unlockSound, readSoundSetting, writeSoundSetting, subscribeSoundSetting } from './sound.js';
import CarePanel from './Care.jsx';
import {
  BATTLE_ARENAS,
  BATTLE_MODES,
  DAILY_PUZZLE_SEEDS,
  GAUNTLET_REWARD_MULT,
  GAUNTLET_STAGES,
  HANGOUT_BEATS,
  HOME_BONUS,
  SQUAD_SIZE,
  STAT_INFO,
  battleWinXpForBadges,
  bondRestFactor,
  buildBattleFighter,
} from '../shared/battle.js';

const pad = (n) => String(n).padStart(3, '0');

function shortAddress(address, head = 6, tail = 4) {
  const text = String(address || '');
  if (text.length <= head + tail + 1) return text;
  return `${text.slice(0, head)}…${text.slice(-tail)}`;
}

async function postJson(path, body) {
  const response = await fetch(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const error = new Error(payload?.error?.message || `Request failed (${response.status}).`);
    error.code = payload?.error?.code || 'REQUEST_FAILED';
    throw error;
  }
  return payload;
}

async function getJson(path) {
  const response = await fetch(path);
  if (!response.ok) throw new Error('Request failed.');
  return response.json();
}

function reduceMotion() {
  return typeof window !== 'undefined'
    && typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

function battleFxFor(entry) {
  const text = String(entry?.text || '');
  const side = entry?.side === 'player' || entry?.side === 'enemy' ? entry.side : 'system';
  if (side === 'system') return { kind: 'system' };
  const heal = /heals\b/i.test(text);
  const down = /is down/i.test(text);
  return {
    kind: heal ? 'heal' : down ? 'down' : 'hit',
    attacker: side,
    target: side === 'player' ? 'enemy' : 'player',
    crit: /critical/i.test(text),
  };
}

function burstLabel(fx) {
  if (!fx || fx.kind === 'system') return '';
  if (fx.kind === 'heal') return 'HEAL';
  if (fx.kind === 'down') return 'DOWN!';
  return fx.crit ? 'CRIT!' : 'HIT!';
}

function playBattleSound(fx) {
  if (!fx || fx.kind === 'system') return;
  if (fx.kind === 'heal') playSound('battle-heal');
  else if (fx.kind === 'down') playSound('battle-down');
  else playSound(fx.crit ? 'battle-crit' : 'battle-hit');
}

function FighterCard({ fighter, hp, art, fx = null, animKey = 0, side = 'player', showHp = true }) {
  const pct = fighter?.maxHp ? Math.max(0, Math.min(100, (Number(hp) / fighter.maxHp) * 100)) : 0;
  const classes = [
    'battle-fighter',
    `side-${side}`,
    fx && fx.kind === 'hit' && fx.attacker === side ? 'is-attacking' : '',
    fx && fx.kind === 'hit' && fx.target === side ? 'is-hit' : '',
    fx && fx.kind === 'down' && fx.target === side ? 'is-down' : '',
    fx && fx.kind === 'heal' && fx.attacker === side ? 'is-healing' : '',
  ].filter(Boolean).join(' ');
  const badges = Array.isArray(fighter?.badges) ? fighter.badges : [];
  const attackNow = fighter ? Math.round((Number(fighter.attack) || 0) * (Number(fighter.attackMul) || 1)) : 0;
  return (
    <div className={classes}>
      {art ? (
        <img key={animKey} src={art} alt="" width="160" height="160" />
      ) : (
        <div key={animKey} className="battle-rival-hidden" aria-hidden="true">?</div>
      )}
      <strong>{fighter?.pal || 'AI rival'}</strong>
      <span>
        {fighter
          ? `Lv ${fighter?.level ?? 1} · ${fighter?.strain || 'Unknown strain'}${fighter?.role ? ` · ${fighter.role}` : ''}`
          : 'Mystery pal'}
      </span>
      {fighter?.homeBonus && (
        <em className="battle-home-flag">Home arena +{Math.round(HOME_BONUS * 100)}%</em>
      )}
      {fighter && (
        <span className="battle-fighter-line">
          ATK {attackNow} · DEF {fighter.defense} · SPD {fighter.speed} · CRIT {fighter.critPct}%
        </span>
      )}
      {badges.length > 0 && (
        <span className="battle-fighter-badges">
          {badges.map((badge) => (
            <em key={badge}>★ {badge}</em>
          ))}
        </span>
      )}
      {showHp && fighter && (
        <>
          <div className="battle-hp" aria-hidden="true">
            <div style={{ width: `${pct}%` }} />
          </div>
          <span className="battle-hp-label">
            {Math.max(0, Number(hp) || 0)} / {fighter?.maxHp ?? 0} HP
            {fighter?.shield > 0 ? ` · shield ${fighter.shield}` : ''}
            {fighter?.burn > 0 ? ' · burning' : ''}
            {fighter?.guard ? ' · guarding' : ''}
          </span>
        </>
      )}
      {fighter?.move && (
        <span className="battle-move">
          {fighter.move}{fighter.effect ? ` · ${fighter.effect}` : ''}
        </span>
      )}
    </div>
  );
}

function LiveArena({
  title,
  subtitle,
  waiting = false,
  idle = false,
  arenaName = null,
  player,
  playerHp,
  playerArt,
  enemy,
  enemyHp,
  enemyArt,
  fx = null,
  animKey = 0,
  callout = null,
  onSkip = null,
  soundOn = true,
  onToggleSound = null,
  children = null,
}) {
  const label = burstLabel(fx);
  const arenaClass = idle ? 'is-idle' : waiting ? 'is-waiting' : 'is-replaying';
  return (
    <div className={`battle-live ${arenaClass}`} role="status" aria-live="polite">
      <div className="battle-live-head">
        <div>
          <span className="label">
            {arenaName ? `Arena · ${arenaName}${title ? ` · ${title}` : ''}` : title}
          </span>
          <h3>{subtitle}</h3>
        </div>
        <div className="battle-live-actions">
          {onToggleSound && (
            <button
              type="button"
              className="btn btn-ink btn-sm battle-sound"
              onClick={onToggleSound}
              aria-pressed={soundOn}
              title="Turn battle sounds on or off"
            >
              {soundOn ? 'Sound on' : 'Sound off'}
            </button>
          )}
          {onSkip && (
            <button type="button" className="btn btn-ink btn-sm" onClick={onSkip}>
              Skip animation
            </button>
          )}
        </div>
      </div>
      <div className="battle-versus">
        <FighterCard
          fighter={player}
          hp={playerHp}
          art={playerArt}
          fx={fx}
          animKey={animKey}
          side="player"
          showHp={!waiting}
        />
        <div className="battle-vs-wrap">
          <span className="battle-vs">VS</span>
          {waiting && <span className="battle-spark" aria-hidden="true">✦</span>}
          {label && (
            <span key={animKey} className={`battle-burst is-${fx.kind}${fx.crit ? ' is-crit' : ''}`}>
              {label}
            </span>
          )}
        </div>
        <FighterCard
          fighter={enemy}
          hp={enemyHp}
          art={enemyArt}
          fx={fx}
          animKey={animKey}
          side="enemy"
          showHp={!waiting}
        />
      </div>
      {callout && (
        <p key={animKey} className={`battle-callout ${waiting ? 'is-waiting' : ''}`}>{callout}</p>
      )}
      {children && <div className="battle-arena-controls">{children}</div>}
    </div>
  );
}

function FighterStats({ fighter, title }) {
  if (!fighter) return null;
  const info = STAT_INFO[fighter.roleKey] || null;
  const attackNow = Math.round((Number(fighter.attack) || 0) * (Number(fighter.attackMul) || 1));
  const badges = Array.isArray(fighter.badges) ? fighter.badges : [];
  return (
    <div className="battle-stat-card">
      <span className="label">{title}</span>
      <strong>{fighter.pal} <em>Lv {fighter.level}</em></strong>
      <p>
        {fighter.strain} · {fighter.hangout}
        {fighter.homeBonus && (
          <> · <strong className="battle-home-inline">home arena +{Math.round(HOME_BONUS * 100)}%</strong></>
        )}
      </p>
      <dl className="battle-stat-rows">
        <div><dt>HP</dt><dd>{fighter.maxHp} <span>Chill feeds HP and defense</span></dd></div>
        <div><dt>Attack</dt><dd>{attackNow} <span>Munchies feeds attack</span></dd></div>
        <div><dt>Defense</dt><dd>{fighter.defense} <span>Chill feeds HP and defense</span></dd></div>
        <div><dt>Speed</dt><dd>{fighter.speed} <span>Zoomies feeds speed</span></dd></div>
        <div><dt>Crit</dt><dd>{fighter.critPct}% <span>Giggles feeds critical hit chance</span></dd></div>
      </dl>
      <div className="battle-tags">
        <span>
          Role: {fighter.role}{info ? `. Top trait: ${info.label} feeds ${info.feeds}.` : '.'}
        </span>
        {fighter.strainText && <span>{fighter.strain} effect: {fighter.strainText}.</span>}
        {fighter.move && (
          <span>Signature Move: {fighter.move} · {fighter.moveText || fighter.effect || 'once per fight'}.</span>
        )}
        {badges.length > 0 && <span>Badges: {badges.join(', ')}. Extra win XP: +{badges.length * 10}%.</span>}
      </div>
    </div>
  );
}

function ChainStatus({ chain, config, onRetry = null, retrying = false }) {
  if (!chain) return null;
  const explorer = config?.network?.explorerBase;
  if (chain.status === 'confirmed') {
    return (
      <div className="battle-chain is-confirmed">
        <span>NFT metadata updated on chain.</span>
        {chain.txId && explorer && (
          <a href={`${explorer}/tx/${chain.txId}/`} target="_blank" rel="noreferrer">
            View transaction →
          </a>
        )}
      </div>
    );
  }
  if (chain.status === 'failed') {
    return (
      <div className="battle-chain is-failed">
        <span>Battle saved. Card update did not go through yet. It will retry.</span>
        {onRetry && (
          <button type="button" className="btn btn-ink btn-sm" onClick={onRetry} disabled={retrying}>
            {retrying ? 'Retrying…' : 'Retry update'}
          </button>
        )}
      </div>
    );
  }
  if (chain.status === 'queued' || chain.status === 'pending') {
    return (
      <div className="battle-chain is-pending">
        <span>Battle saved. Waiting for the network to confirm the NFT update.</span>
        {chain.txId && explorer && (
          <a href={`${explorer}/tx/${chain.txId}/`} target="_blank" rel="noreferrer">
            View transaction →
          </a>
        )}
      </div>
    );
  }
  return null;
}

function SideTable({ title, rows, emptyText, valueLabel }) {
  return (
    <div className="battle-side-table">
      <h4>{title}</h4>
      {rows.length === 0 ? (
        <p className="battle-side-empty">{emptyText}</p>
      ) : (
        <ol>
          {rows.map((row) => (
            <li key={`${row.rank}-${row.address}`}>
              <b>#{row.rank}</b>
              <span title={row.address}>{shortAddress(row.address)}</span>
              <em>{valueLabel(row)}</em>
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}

export default function Battle({
  tokens = [],
  ownedIds = [],
  progress = {},
  mastery = {},
  address = null,
  connecting = false,
  config = null,
  onConnect = null,
  onProgress = null,
  onSeedsReward = null,
  onReloadProgress = null,
  onCare = null,
}) {
  const owned = useMemo(() => {
    const wanted = new Set(ownedIds || []);
    return tokens.filter((token) => wanted.has(token.id));
  }, [tokens, ownedIds]);
  const tokenById = useMemo(() => new Map(tokens.map((token) => [token.id, token])), [tokens]);

  const [mode, setMode] = useState('normal');
  const [selectedId, setSelectedId] = useState(null);
  const [squadIds, setSquadIds] = useState([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [battle, setBattle] = useState(null);
  const [replay, setReplay] = useState(null);
  const [sideInfo, setSideInfo] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [soundOn, setSoundOnState] = useState(readSoundSetting);
  const [clock, setClock] = useState(() => Date.now());

  const modeInfo = BATTLE_MODES.find((item) => item.key === mode) || BATTLE_MODES[0];
  const inBattle = Boolean(battle && !battle.done);
  const showLobby = !battle && !busy;
  const replayRunning = Boolean(replay && !replay.done);
  const sectionRef = useRef(null);
  const lobbyScrollRef = useRef(false);

  // Scroll an element of the Battle tab into view, clear of the sticky header.
  const scrollBattleTo = useCallback((selector) => {
    const target = sectionRef.current?.querySelector(selector);
    if (!target) return;
    const header = document.querySelector('.topbar');
    const headerBottom = header ? Math.max(0, header.getBoundingClientRect().bottom) : 0;
    const top = target.getBoundingClientRect().top + window.scrollY - headerBottom - 6;
    window.scrollTo({
      top: Math.max(0, Math.round(top)),
      behavior: reduceMotion() ? 'auto' : 'smooth',
    });
  }, []);

  // Bring the arena board into view when a new fight starts.
  useEffect(() => {
    if (!battle?.battleId || battle.done) return;
    scrollBattleTo('.battle-live');
  }, [battle?.battleId, battle?.done, scrollBattleTo]);

  // Bring the result into view once the last round animation has ended.
  useEffect(() => {
    if (!battle?.done || replayRunning || busy) return;
    scrollBattleTo('.battle-result');
  }, [battle?.done, battle?.battleId, replayRunning, busy, scrollBattleTo]);

  // After "Back to lobby", show the top of the lobby.
  useEffect(() => {
    if (!showLobby || !lobbyScrollRef.current) return;
    lobbyScrollRef.current = false;
    scrollBattleTo('.battle-head');
  }, [showLobby, scrollBattleTo]);

  // The sound switch follows the player's saved setting on this device and
  // stays in step with the Sticker Flick sound button.
  useEffect(() => subscribeSoundSetting((next) => setSoundOnState(next)), []);

  useEffect(() => {
    const isCooling = (at) => owned.some((token) => {
      const cardEntry = progress?.[token.id];
      const until = cardEntry?.battleCooldownUntil ? Date.parse(cardEntry.battleCooldownUntil) : NaN;
      return Number.isFinite(until) && until > at;
    });
    if (!isCooling(Date.now())) return undefined;
    setClock(Date.now());
    const timer = setInterval(() => {
      const at = Date.now();
      setClock(at);
      if (!isCooling(at)) clearInterval(timer);
    }, 5000);
    return () => clearInterval(timer);
  }, [owned, progress]);

  useEffect(() => {
    if (selectedId !== null && owned.some((token) => token.id === selectedId)) return;
    setSelectedId(owned[0]?.id ?? null);
    setBattle(null);
    setReplay(null);
    setError(null);
  }, [owned, selectedId]);

  useEffect(() => {
    setSquadIds((prev) => {
      const next = prev.filter((id) => owned.some((token) => token.id === id)).slice(0, SQUAD_SIZE);
      return next.length === prev.length && next.every((id, index) => id === prev[index]) ? prev : next;
    });
  }, [owned]);

  // Load the weekly rival or today's puzzle table when that mode is open.
  useEffect(() => {
    if (mode !== 'weekly' && mode !== 'daily') {
      setSideInfo(null);
      return undefined;
    }
    let alive = true;
    (async () => {
      try {
        const query = address ? `?address=${encodeURIComponent(address)}` : '';
        const data = await getJson(`/api/battle/${mode}${query}`);
        if (alive) setSideInfo(data);
      } catch {
        /* The panel stays quiet when the table cannot load. */
      }
    })();
    return () => {
      alive = false;
    };
  }, [mode, address, battle?.battleId, battle?.done]);

  // A battle saved while the node was busy may finish its NFT update a few
  // seconds later. Poll progress and show the confirmed state when it lands.
  useEffect(() => {
    if (!battle || !battle.done || !onReloadProgress) return undefined;
    const waitingChain = battle.chain?.status === 'pending' || battle.chain?.status === 'queued';
    const retryingFailed = battle.chain?.status === 'failed' && !retrying;
    if (!waitingChain && !retryingFailed) return undefined;
    const tokenId = battle.players?.[0]?.tokenId;
    const live = tokenId ? progress?.[tokenId]?.chain : null;
    if (live && (live.status === 'confirmed' || live.status === 'failed')) {
      const sameTx = Boolean(battle.chain.txId) && live.txId === battle.chain.txId;
      const liveAt = live.at ? Date.parse(live.at) : 0;
      const battleAt = battle.chain.at ? Date.parse(battle.chain.at) : 0;
      const newer = Boolean(live.at) && liveAt >= battleAt;
      const changed =
        live.status !== battle.chain.status ||
        live.txId !== battle.chain.txId ||
        live.error !== battle.chain.error ||
        live.at !== battle.chain.at;
      if ((sameTx || newer) && changed) {
        setBattle((prev) => (prev ? { ...prev, chain: live } : prev));
        return undefined;
      }
    }
    const timer = setInterval(() => onReloadProgress(), waitingChain ? 4000 : 10000);
    return () => clearInterval(timer);
  }, [battle, progress, onReloadProgress, retrying]);

  // Play the round log back as a short animation before the next choice.
  useEffect(() => {
    if (!replay || replay.done) return undefined;
    const log = replay.log;
    if (replay.index + 1 >= log.length) {
      const timer = setTimeout(() => {
        setReplay((prev) => (prev ? { ...prev, done: true, line: null, fx: null } : prev));
      }, 650);
      return () => clearTimeout(timer);
    }
    const delay = replay.index < 0 ? 500 : replay.stepMs;
    const timer = setTimeout(() => {
      const nextIndex = replay.index + 1;
      const entry = replay.log[nextIndex];
      if (!entry) {
        setReplay((prev) => (prev ? { ...prev, done: true, line: null, fx: null } : prev));
        return;
      }
      const fx = battleFxFor(entry);
      if (readSoundSetting()) playBattleSound(fx);
      setReplay((prev) => {
        if (!prev || prev.done) return prev;
        return {
          ...prev,
          index: nextIndex,
          tick: prev.tick + 1,
          playerTokenId: entry.playerTokenId ?? prev.playerTokenId,
          enemyTokenId: entry.enemyTokenId ?? prev.enemyTokenId,
          playerHp: Number.isFinite(entry.playerHp) ? entry.playerHp : prev.playerHp,
          enemyHp: Number.isFinite(entry.enemyHp) ? entry.enemyHp : prev.enemyHp,
          line: String(entry.text || ''),
          fx,
          round: Number(entry.round) || prev.round,
        };
      });
    }, delay);
    return () => clearTimeout(timer);
  }, [replay]);

  const selected = owned.find((token) => token.id === selectedId) || null;
  const entry = selected ? progress?.[selected.id] : null;
  const xp = Math.max(
    Number(entry?.xp) || 0,
    Number(mastery?.[selected?.id]) || 0
  );
  const info = levelForXp(xp);
  const wins = Number(entry?.wins) || 0;
  const losses = Number(entry?.losses) || 0;
  const streak = Number(entry?.streak) || 0;
  const bestStreak = Number(entry?.bestStreak) || 0;
  const winReward = battleWinSeedsForLevel(info.level);
  const nextWinReward = info.maxed ? null : battleWinSeedsForLevel(info.level + 1);
  const bond = Math.max(0, Number(entry?.care?.bond) || 0);
  const restFactor = bondRestFactor(bond);
  const earnedBadges = (entry?.care?.badges || []).filter((badge) => badge.earned);
  const battleXp = battleWinXpForBadges(earnedBadges.length);

  const squadTokens = useMemo(
    () => squadIds.map((id) => owned.find((token) => token.id === id)).filter(Boolean),
    [squadIds, owned]
  );
  // Weekly and Daily use a fixed arena. Other modes roll a random arena when
  // the fight starts, so the preview shows base stats without a home bonus.
  const arenaLocked = mode === 'weekly' || mode === 'daily';
  const fixedArena = arenaLocked ? sideInfo?.arena || null : null;

  const preview = useMemo(() => {
    if (!selected) return null;
    return buildBattleFighter(selected, info.level);
  }, [selected, info.level]);

  const squadPreview = useMemo(
    () => squadTokens.map((token) => {
      const cardXp = Math.max(Number(progress?.[token.id]?.xp) || 0, Number(mastery?.[token.id]) || 0);
      const cardLevel = levelForXp(cardXp).level;
      return {
        token,
        level: cardLevel,
        fighter: buildBattleFighter(token, cardLevel),
      };
    }),
    [squadTokens, progress, mastery]
  );

  const cooldown = useMemo(() => {
    if (mode === 'practice' || mode === 'daily') return { cooling: false, ms: 0, tokenId: null };
    const ids = mode === 'squad' ? squadIds : selectedId ? [selectedId] : [];
    for (const id of ids) {
      const until = progress?.[id]?.battleCooldownUntil ? Date.parse(progress[id].battleCooldownUntil) : NaN;
      if (Number.isFinite(until) && until > clock) return { cooling: true, ms: until - clock, tokenId: id };
    }
    return { cooling: false, ms: 0, tokenId: null };
  }, [mode, squadIds, selectedId, progress, clock]);

  const resetBattle = useCallback(() => {
    setBattle(null);
    setReplay(null);
    setError(null);
  }, []);

  const backToLobby = () => {
    if (busy) return;
    lobbyScrollRef.current = true;
    resetBattle();
  };

  const pickMode = (nextMode) => {
    if (inBattle) return;
    setMode(nextMode);
    resetBattle();
  };

  const pickCard = (tokenId) => {
    if (inBattle) return;
    if (mode === 'squad') {
      setSquadIds((prev) => {
        if (prev.includes(tokenId)) return prev.filter((id) => id !== tokenId);
        if (prev.length >= SQUAD_SIZE) return prev;
        return [...prev, tokenId];
      });
    } else {
      setSelectedId(tokenId);
    }
    resetBattle();
  };

  const retryChain = async (tokenId) => {
    if (!tokenId || retrying) return;
    if (!address) {
      onConnect?.();
      return;
    }
    setRetrying(true);
    setError(null);
    try {
      const payload = { tokenId, baseUrl: window.location.origin, address };
      const data = await postJson('/api/progress/chain', payload);
      if (data?.progress) onProgress?.(tokenId, data.progress);
      setBattle((prev) => {
        if (!prev) return prev;
        return { ...prev, chain: data?.chain || data?.progress?.chain || prev.chain };
      });
    } catch (err) {
      setError(err.message || 'The NFT update could not be retried. Please try again.');
    } finally {
      setRetrying(false);
    }
  };

  const startReplay = (lines, before) => {
    if (!Array.isArray(lines) || !lines.length || !before || reduceMotion()) {
      setReplay(null);
      return;
    }
    setReplay({
      log: lines,
      index: -1,
      tick: 0,
      playerHp: Number.isFinite(before.playerHp) ? before.playerHp : 0,
      enemyHp: Number.isFinite(before.enemyHp) ? before.enemyHp : 0,
      playerTokenId: before.playerTokenId,
      enemyTokenId: before.enemyTokenId,
      line: null,
      fx: null,
      round: 0,
      done: false,
      stepMs: Math.min(620, Math.max(300, 3800 / lines.length)),
    });
  };

  const skipReplay = () => {
    setReplay((prev) => (prev ? { ...prev, done: true, line: null, fx: null } : prev));
  };

  const toggleSound = (event) => {
    event?.stopPropagation?.();
    const next = !soundOn;
    setSoundOnState(next);
    writeSoundSetting(next);
    if (next) {
      unlockSound();
      playSound('seed', 1);
    }
  };

  const startFight = async () => {
    if (busy) return;
    if (!address) {
      onConnect?.();
      return;
    }
    if (mode === 'squad' && squadIds.length !== SQUAD_SIZE) {
      setError(`Pick ${SQUAD_SIZE} cards for a squad battle.`);
      return;
    }
    if (!selectedId && mode !== 'squad') return;
    unlockSound();
    setBusy(true);
    setError(null);
    setReplay(null);
    try {
      const payload = { address, mode, baseUrl: window.location.origin };
      if (mode === 'squad') payload.tokenIds = squadIds;
      else payload.tokenId = selectedId;
      const data = await postJson('/api/battle/start', payload);
      setBattle(data);
    } catch (err) {
      setError(err.message || 'The battle could not start. Please try again.');
      if (err.code === 'BATTLE_COOLDOWN' || err.code === 'BATTLE_ACTIVE') onReloadProgress?.();
    } finally {
      setBusy(false);
    }
  };

  const chooseAction = async (action) => {
    if (!battle || battle.done || busy) return;
    unlockSound();
    setBusy(true);
    setError(null);
    try {
      const payload = {
        address,
        battleId: battle.battleId,
        action,
        baseUrl: window.location.origin,
      };
      const data = await postJson('/api/battle/act', payload);
      setBattle(data);
      if (data.progresses) {
        for (const [tokenId, cardProgress] of Object.entries(data.progresses)) {
          onProgress?.(Number(tokenId), cardProgress);
        }
      } else if (data.progress) {
        onProgress?.(data.progress.tokenId ?? selectedId, data.progress);
      }
      if (data.seedReward?.amount > 0) onSeedsReward?.(data.seedReward);
      startReplay(data.lines || [], data.before);
    } catch (err) {
      setError(err.message || 'That action could not be sent. Please try again.');
      if (err.code === 'BATTLE_NOT_FOUND' || err.code === 'BATTLE_DONE') onReloadProgress?.();
    } finally {
      setBusy(false);
    }
  };

  const activePlayer = battle ? battle.players[battle.playerIndex] : null;
  const activeEnemy = battle ? battle.enemies[battle.enemyIndex] : null;
  const replayPlayer = battle && replay
    ? battle.players.find((fighter) => fighter.tokenId === replay.playerTokenId) || activePlayer
    : activePlayer;
  const replayEnemy = battle && replay
    ? battle.enemies.find((fighter) => fighter.tokenId === replay.enemyTokenId) || activeEnemy
    : activeEnemy;

  const modeTitle = () => {
    if (!battle) return 'Battle in progress';
    if (replay && !replay.done) {
      return battle.stage?.total > 1
        ? `Round ${replay.round} · Rival ${battle.enemyIndex + 1} of ${battle.stage.total}`
        : `Round ${replay.round}`;
    }
    if (battle.done) return 'Battle result';
    return battle.stage?.total > 1
      ? `Round ${battle.round + 1} · Rival ${battle.enemyIndex + 1} of ${battle.stage.total}`
      : `Round ${battle.round + 1}`;
  };

  const startLabel = () => {
    if (cooldown.cooling) return `Resting ${restLabel(cooldown.ms)}`;
    if (busy) return 'Starting…';
    if (mode === 'gauntlet') return 'Start gauntlet';
    if (mode === 'squad') return 'Start squad battle';
    if (mode === 'weekly') return "Fight this week's rival";
    if (mode === 'daily') return 'Start daily puzzle';
    if (mode === 'practice') return 'Start practice fight';
    return 'Fight an AI pal';
  };

  const rewardText = () => {
    if (mode === 'practice') return 'Practice fight: no rest, no HSED and no XP. Your card record stays the same.';
    if (mode === 'gauntlet') {
      const parts = GAUNTLET_REWARD_MULT.map((mult, index) => {
        const amount = Math.round(winReward * mult);
        return `rival ${index + 1}: +${amount}`;
      });
      return `Gauntlet: beat ${GAUNTLET_STAGES} rivals in a row. HP carries over. HSED for each rival you beat: ${parts.join(', ')}. A loss ends the run and pays what you cleared.`;
    }
    if (mode === 'squad') {
      return `Squad win pays one win reward for each card that fought. Your cards rest ${BATTLE_COOLDOWN_MINUTES} minutes each after the battle.`;
    }
    if (mode === 'weekly') {
      return `Weekly rival: a strong Lv ${sideInfo?.rival?.level ?? '?'} rival for every player this week. A win pays +${winReward} HSED and a win on the weekly table.`;
    }
    if (mode === 'daily') {
      return `Daily puzzle: same 3 rivals, arena and rolls for all players today. First win each UTC day pays +${DAILY_PUZZLE_SEEDS} HSED. No rest.`;
    }
    return `Win at Lv ${info.level}: +${winReward} HSED added to your wallet seed balance, plus +${battleXp} XP${earnedBadges.length ? ' (with badge bonus)' : ''}. Rewards grow as the card levels up${nextWinReward === null ? '' : `: Lv ${info.level + 1} pays +${nextWinReward} HSED`}. Loss: no HSED and no XP.`;
  };

  const idleToken = mode === 'squad' ? (squadPreview[0]?.token || selected) : selected;
  const idleFighter = mode === 'squad' ? (squadPreview[0]?.fighter || preview) : preview;
  const idleBadges = idleToken
    ? (progress?.[idleToken.id]?.care?.badges || [])
      .filter((badge) => badge.earned)
      .map((badge) => badge.label)
    : [];
  const lastLog = battle?.log?.length ? battle.log[battle.log.length - 1] : null;
  // Name every card that gets the home arena bonus this fight. The board
  // shows it on each card; this line also lists squad cards that are waiting.
  const homeLine = (() => {
    if (!battle) return '';
    const parts = [];
    const add = (fighters, side) => {
      const counts = new Map();
      for (const fighter of fighters || []) {
        if (!fighter?.homeBonus) continue;
        counts.set(fighter.pal, (counts.get(fighter.pal) || 0) + 1);
      }
      for (const [pal, count] of counts) {
        parts.push(`${side} ${pal}${count > 1 ? ` ×${count}` : ''}`);
      }
    };
    add(battle.players, 'your');
    add(battle.enemies, 'rival');
    if (!parts.length) return '';
    return `Home arena +${Math.round(HOME_BONUS * 100)}% stats: ${parts.join(', ')}.`;
  })();

  return (
    <section className="battle" aria-label="AI battles" ref={sectionRef}>
      {showLobby && (
      <div className="battle-head">
        <span className="kicker">AI battles</span>
        <h2 id="battle-title">Pick your card, then start the fight in the arena.</h2>
        <p className="section-lead">
          In the arena, each round you choose Attack, Guard or your Signature Move.
        </p>
      </div>
      )}

      {error && <div className="notice notice-error battle-notice" role="alert">{error}</div>}

      {owned.length === 0 ? (
        <div className="empty-state battle-empty">
          <h3>No battle cards yet.</h3>
          <p>
            {address
              ? 'Adopt a Toke Pal first, then come back to battle with it.'
              : 'Connect your wallet and adopt a Toke Pal to start battling.'}
          </p>
          {!address && (
            <button type="button" className="btn btn-lime btn-sm" onClick={() => onConnect?.()} disabled={connecting}>
              {connecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          )}
        </div>
      ) : (
        <>
          {showLobby && (
            <>
          <div className="battle-modes" role="tablist" aria-label="Battle modes">
            {BATTLE_MODES.map((item) => (
              <button
                key={item.key}
                type="button"
                role="tab"
                aria-selected={mode === item.key}
                className={`battle-mode ${mode === item.key ? 'is-active' : ''}`}
                onClick={() => pickMode(item.key)}
                disabled={inBattle && mode !== item.key}
              >
                {item.label}
              </button>
            ))}
          </div>
          <p className="battle-mode-hint">{modeInfo.hint}</p>

          <div className="battle-picker" role="listbox" aria-label="Choose a card for battle">
            {owned.map((token) => {
              const cardEntry = progress?.[token.id];
              const cardXp = Math.max(Number(cardEntry?.xp) || 0, Number(mastery?.[token.id]) || 0);
              const cardInfo = levelForXp(cardXp);
              const cardUntil = cardEntry?.battleCooldownUntil ? Date.parse(cardEntry.battleCooldownUntil) : NaN;
              const cardCooling = Number.isFinite(cardUntil) && cardUntil > clock;
              const squadIndex = squadIds.indexOf(token.id);
              const active = mode === 'squad' ? squadIndex >= 0 : token.id === selectedId;
              return (
                <button
                  key={token.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`battle-card ${active ? 'is-active' : ''} ${cardCooling ? 'is-cooling' : ''}`}
                  disabled={inBattle}
                  onClick={() => pickCard(token.id)}
                >
                  <img src={token.thumb || token.image} alt="" width="64" height="64" loading="lazy" />
                  {token.holo && <span className="battle-card-holo">★ HOLO</span>}
                  <strong>{token.pal}</strong>
                  <span>
                    #{pad(token.id)} · Lv {cardInfo.level}
                    {mode === 'squad' && squadIndex >= 0 && (
                      <>
                        <br />
                        Squad {squadIndex + 1}
                      </>
                    )}
                    {cardCooling && mode !== 'practice' && mode !== 'daily'
                      ? ` · Resting ${restLabel(cardUntil - clock)}`
                      : ''}
                  </span>
                </button>
              );
            })}
          </div>

          {mode !== 'squad' && selected && (
            <div className="battle-panel">
              <div className="battle-selected">
                <div className="battle-selected-art">
                  <img
                    src={selected.image}
                    alt={`${selected.name}: ${selected.pal}, ${selected.strain} strain`}
                    width="120"
                    height="120"
                  />
                </div>
                <div>
                  <span className="label">Your fighter · #{pad(selected.id)}</span>
                  <h3>{selected.pal}</h3>
                  <p>{selected.strain} · {selected.hangout} · {selected.finish}</p>
                  <div className="battle-stats">
                    <span>Level {info.level} · {info.title}</span>
                    <span>XP {info.xp}{info.maxed ? ' (max)' : ` / ${info.need + info.into}`}</span>
                    <span>Chill {selected.stats?.chill ?? 0} → HP and defense</span>
                    <span>Munchies {selected.stats?.munchies ?? 0} → attack</span>
                    <span>Zoomies {selected.stats?.zoomies ?? 0} → speed</span>
                    <span>Giggles {selected.stats?.giggles ?? 0} → crit chance</span>
                  </div>
                  <div className="mastery-track" aria-hidden="true">
                    <div className="mastery-fill" style={{ width: `${info.pct}%` }} />
                  </div>
                  <div className="battle-record">
                    <span>{wins}W · {losses}L</span>
                    <span>Streak {streak}</span>
                    <span>Best streak {bestStreak}</span>
                    <span>Lv {info.level}/{MASTERY_MAX}</span>
                    {earnedBadges.map((badge) => (
                      <span key={badge.key}>★ {badge.label}</span>
                    ))}
                  </div>
                </div>
              </div>

              {preview && (
                <FighterStats
                  fighter={{ ...preview, badges: earnedBadges.map((badge) => badge.label) }}
                  title="Fight stats"
                />
              )}

              <div className="battle-start">
                <p>
                  {`Rest after a fight: ${restLabel(Math.round(BATTLE_COOLDOWN_MINUTES * 60 * 1000 * (selected.holo ? 0.5 : 1) * restFactor))}${selected.holo ? ' (Hologram: half rest)' : ''}${restFactor < 1 ? ` (bond: ${Math.round((1 - restFactor) * 100)}% shorter)` : ''}. Care bond 50 or more shortens the rest by 10%, and bond 200 or more by 20%. Care never raises battle power.`}
                </p>
                <p>{rewardText()}</p>
                {mode === 'squad' && (
                  <p>
                    Squad: pick {SQUAD_SIZE} cards in order. The next card steps in when the one before it
                    is down.
                  </p>
                )}
                {cooldown.cooling && (
                  <p className="battle-cooldown" aria-live="polite">
                    Card #{pad(cooldown.tokenId)} rests for {restLabel(cooldown.ms)} before its next battle.
                  </p>
                )}
                {!address ? (
                  <button type="button" className="btn btn-pink battle-lobby-start" onClick={() => onConnect?.()} disabled={connecting}>
                    {connecting ? 'Connecting…' : 'Connect wallet to battle'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-pink battle-lobby-start"
                    onClick={startFight}
                    disabled={busy || cooldown.cooling || inBattle}
                  >
                    {startLabel()}
                  </button>
                )}
              </div>
            </div>
          )}

          {mode === 'squad' && (
            <div className="battle-panel battle-squad">
              <div className="battle-start">
                <span className="label">Your squad · {squadIds.length}/{SQUAD_SIZE}</span>
                {squadPreview.length === 0 ? (
                  <p>Pick {SQUAD_SIZE} cards above. They fight in the order you pick them.</p>
                ) : (
                  <ol className="battle-squad-list">
                    {squadPreview.map((item, index) => (
                      <li key={item.token.id}>
                        <b>{index + 1}. {item.token.pal}</b>
                        <span>#{pad(item.token.id)} · Lv {item.level} · {item.fighter.role} · HP {item.fighter.maxHp} · ATK {item.fighter.attack} · DEF {item.fighter.defense} · SPD {item.fighter.speed} · CRIT {item.fighter.critPct}%</span>
                        <em>{item.fighter.strain} effect: {item.fighter.strainText}</em>
                        <em>Move: {item.fighter.move} · {item.fighter.moveText}</em>
                      </li>
                    ))}
                  </ol>
                )}
                <p>{rewardText()}</p>
                {cooldown.cooling && (
                  <p className="battle-cooldown" aria-live="polite">
                    Card #{pad(cooldown.tokenId)} rests for {restLabel(cooldown.ms)} before its next battle.
                  </p>
                )}
                {!address ? (
                  <button type="button" className="btn btn-pink battle-lobby-start" onClick={() => onConnect?.()} disabled={connecting}>
                    {connecting ? 'Connecting…' : 'Connect wallet to battle'}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-pink battle-lobby-start"
                    onClick={startFight}
                    disabled={busy || cooldown.cooling || inBattle || squadIds.length !== SQUAD_SIZE}
                  >
                    {inBattle ? 'Battle in progress' : startLabel()}
                  </button>
                )}
              </div>
              <div className="battle-arena-box">
                <span className="label">Arena · picked at random</span>
                <p className="battle-arena-note">
                  The arena is picked at random when the fight starts. Each squad card whose hangout matches the arena gets +{Math.round(HOME_BONUS * 100)}% HP, attack, defense and speed.
                </p>
                {squadTokens.length > 0 && (
                  <p className="battle-arena-note">
                    Squad hangouts: {squadTokens.map((token) => `${token.pal} · ${token.hangout}`).join('; ')}.
                  </p>
                )}
                <p className="battle-arena-note">
                  Ring: {BATTLE_ARENAS.map((name) => `${name} beats ${HANGOUT_BEATS[name]}`).join('; ')}. +10% damage to the hangout you beat, -10% to the one that beats you.
                </p>
              </div>
            </div>
          )}

          {(mode === 'normal' || mode === 'gauntlet' || mode === 'practice' || mode === 'weekly' || mode === 'daily') && (
            <div className="battle-panel battle-arena-wrap">
              <div className="battle-arena-box">
                <span className="label">{arenaLocked ? 'Arena (fixed)' : 'Arena · picked at random'}</span>
                {arenaLocked ? (
                  <div className="battle-arena-pick" role="group" aria-label="Fixed arena">
                    {BATTLE_ARENAS.map((name) => (
                      <button
                        key={name}
                        type="button"
                        className={`battle-arena-btn ${fixedArena === name ? 'is-active' : ''}`}
                        disabled
                      >
                        {name}
                        {selected?.hangout === name ? ' · home' : ''}
                      </button>
                    ))}
                  </div>
                ) : (
                  <p className="battle-arena-note">
                    The arena is picked at random when the fight starts. If your card&apos;s hangout matches the arena, your card gets +{Math.round(HOME_BONUS * 100)}% HP, attack, defense and speed.
                  </p>
                )}
                <p className="battle-arena-note">
                  {arenaLocked ? `Home arena gives +${Math.round(HOME_BONUS * 100)}% HP, attack, defense and speed to cards from that hangout. ` : ''}
                  Ring: {BATTLE_ARENAS.map((name) => `${name} beats ${HANGOUT_BEATS[name]}`).join('; ')}. +10% damage to the hangout you beat, -10% to the one that beats you.
                </p>
                {selected && (
                  <p className="battle-arena-note">
                    {arenaLocked
                      ? `Your hangout: ${selected.hangout}. Your rival's hangout can change the damage by +10% or -10%.`
                      : `Your card's home arena: ${selected.hangout}. It gets the bonus only when the random arena matches it.`}
                  </p>
                )}
              </div>
              {sideInfo && mode === 'weekly' && (
                <div className="battle-side-panel">
                  <span className="label">Weekly rival · week of {sideInfo.week?.key}</span>
                  {sideInfo.rival && (
                    <FighterStats fighter={sideInfo.rival} title="This week's rival" />
                  )}
                  <p className="battle-arena-note">
                    Every player faces the same rival until {sideInfo.week?.lockAt ? new Date(sideInfo.week.lockAt).toUTCString() : 'the week ends'}.
                    Your wins this week: {sideInfo.mine?.wins ?? 0}. Best HP left: {sideInfo.mine?.bestHpPct ?? 0}%.
                  </p>
                  <SideTable
                    title="Weekly wins"
                    rows={sideInfo.top || []}
                    emptyText="No wins yet this week."
                    valueLabel={(row) => `${row.wins}W · ${row.bestHpPct}% HP`}
                  />
                </div>
              )}
              {sideInfo && mode === 'daily' && (
                <div className="battle-side-panel">
                  <span className="label">Daily puzzle · {sideInfo.day}</span>
                  <p className="battle-arena-note">
                    Same 3 rivals at Lv {sideInfo.level} in {sideInfo.arena} for every player, with the same rolls.
                    Score = rivals beaten × 100 + HP left %. First win each UTC day pays +{sideInfo.reward} HSED.
                    Your best today: {sideInfo.mine?.score ?? 0}{sideInfo.mine?.rewarded ? ' · reward paid' : ''}.
                  </p>
                  <ol className="battle-daily-rivals">
                    {(sideInfo.rivals || []).map((rival) => (
                      <li key={rival.tokenId}>
                        <b>{rival.pal}</b> · Lv {rival.level} · {rival.strain} · {rival.hangout}
                        <span>HP {rival.maxHp} · ATK {rival.attack} · DEF {rival.defense} · SPD {rival.speed} · CRIT {rival.critPct}% · {rival.strainText}</span>
                      </li>
                    ))}
                  </ol>
                  <SideTable
                    title="Today's scores"
                    rows={sideInfo.top || []}
                    emptyText="No scores yet today."
                    valueLabel={(row) => `${row.score} pts`}
                  />
                </div>
              )}
            </div>
          )}

          <details className="battle-rules">
            <summary>How battles work</summary>
            <div className="battle-rules-body">
              <p>
                Each round, choose Attack, Guard or your pal&apos;s Signature Move (once per fight).
                Attack hits with your stats. Guard halves the next hit on your pal. Stats come from the card:
                Chill feeds HP and defense, Munchies feeds attack, Zoomies feeds speed and Giggles feeds
                critical hit chance. Level adds 6% to stats per level. The level cap is {MASTERY_MAX}.
                Your strain adds one small effect.
              </p>
              <p>
                Fight, Gauntlet, Squad and Practice pick the arena at random when the fight starts. If your
                card&apos;s hangout matches the arena, your card gets +{Math.round(HOME_BONUS * 100)}% HP, attack,
                defense and speed. The Weekly rival fights at its own hangout, and the Daily puzzle uses one arena
                for everyone. Each hangout deals +10% damage to one other and -10% to the one that beats it.
              </p>
              <p>
                A win pays HSED and +10 XP (care badges add +10% each). Each card rests {BATTLE_COOLDOWN_MINUTES}{' '}
                minutes between fights. Hologram cards rest half as long, and care bond shortens the rest.
                Care never raises battle power.{' '}
                <a href="#chain">How card updates work →</a>
              </p>
            </div>
          </details>

          {mode !== 'squad' && selected && !inBattle && (
            <div className="battle-care">
              <CarePanel token={selected} care={entry?.care} onCare={onCare} />
            </div>
          )}

            </>
          )}

          {busy && (!battle || battle.done) && idleToken && idleFighter && (
            <LiveArena
              title=""
              subtitle="Getting the arena ready"
              waiting
              arenaName={fixedArena}
              player={{ ...idleFighter, badges: idleBadges }}
              playerArt={idleToken.image || idleToken.thumb}
              callout="Opening the arena. This can take a moment."
              soundOn={soundOn}
              onToggleSound={toggleSound}
            />
          )}

          {battle && (inBattle || (battle.done && replay && !replay.done)) && (
            <>
              <LiveArena
                title={modeTitle()}
                arenaName={battle.arena}
                subtitle={replayPlayer?.pal && replayEnemy?.pal
                  ? `${replayPlayer.pal} vs ${replayEnemy.pal}`
                  : 'Battle in progress'}
                waiting={false}
                player={replayPlayer}
                playerHp={replay && !replay.done ? replay.playerHp : activePlayer?.hp}
                playerArt={tokenById.get(replayPlayer?.tokenId)?.image}
                enemy={replayEnemy}
                enemyHp={replay && !replay.done ? replay.enemyHp : activeEnemy?.hp}
                enemyArt={tokenById.get(replayEnemy?.tokenId)?.image}
                fx={replay && !replay.done ? replay.fx : null}
                animKey={replay && !replay.done ? replay.tick : 0}
                callout={replay && !replay.done
                  ? (replay.line || (battle.round === 0 ? 'The pals step into the arena.' : 'Here we go.'))
                  : (busy ? 'Resolving the round…' : 'Pick your action for this round.')}
                onSkip={replay && !replay.done ? skipReplay : null}
                soundOn={soundOn}
                onToggleSound={toggleSound}
              >
                {!(replay && !replay.done) && !busy && !battle.done && (
                  <div className="battle-actions" role="group" aria-label="Choose your action">
                    <button
                      type="button"
                      className="btn btn-pink battle-action"
                      onClick={() => chooseAction('attack')}
                      disabled={busy}
                    >
                      <b>Attack</b>
                      <span>Hit with your stats</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-ink battle-action"
                      onClick={() => chooseAction('guard')}
                      disabled={busy}
                    >
                      <b>Guard</b>
                      <span>Halves the next hit on your pal</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-lime battle-action"
                      onClick={() => chooseAction('move')}
                      disabled={busy || activePlayer?.moveUsed || !activePlayer?.moveKey}
                    >
                      <b>{activePlayer?.moveUsed ? 'Signature Move used' : `Use ${activePlayer?.move || 'Signature Move'}`}</b>
                      <span>{activePlayer?.moveUsed ? 'Once per fight' : `${activePlayer?.moveText || 'Once per fight'} · once per fight`}</span>
                    </button>
                  </div>
                )}
              </LiveArena>

              {!(replay && !replay.done) && !busy && !battle.done && (
                <>
                  {homeLine && <p className="battle-home-line">{homeLine}</p>}
                  <p className="battle-turn-note">{battle.turnNote}</p>
                  {lastLog && (
                    <p className="battle-stage-line">
                      <b>R{lastLog.round}</b> {lastLog.text}
                    </p>
                  )}
                  <details className="battle-details">
                    <summary>Match details</summary>
                    <div className="battle-compare">
                      <FighterStats fighter={replayPlayer} title="Your fighter" />
                      <FighterStats fighter={replayEnemy} title="Rival" />
                    </div>
                    <ol className="battle-log" aria-label="Battle log">
                      {battle.log.slice(-8).map((line, index) => (
                        <li key={`${line.round}-${index}`} className={`side-${line.side}`}>
                          <b>R{line.round}</b> {line.text}
                        </li>
                      ))}
                    </ol>
                  </details>
                </>
              )}
            </>
          )}

          {battle && battle.done && !(replay && !replay.done) && !busy && (
            <div className={`battle-result ${battle.won ? 'is-win' : 'is-loss'}`} role="status">
              <div className="battle-result-head">
                <div>
                  <span className="label">Battle result{battle.mode !== 'normal' ? ` · ${modeInfo.label}` : ''}</span>
                  <h3>
                    {battle.mode === 'practice'
                      ? (battle.won ? 'Practice win!' : 'Practice loss.')
                      : battle.won ? 'You win!' : 'You lost.'}
                  </h3>
                </div>
                <div className="battle-gain">
                  <strong>
                    {battle.seedReward?.amount > 0 ? `+${battle.seedReward.amount} HSED` : 'No HSED'}
                  </strong>
                  <span>
                    {battle.progress
                      ? `Lv ${battle.progress.level} · ${battle.progress.title}`
                      : `Round ${battle.round}`}
                    {battle.seedReward?.balance !== null && battle.seedReward?.balance !== undefined
                      ? ` · Seed balance ${battle.seedReward.balance}`
                      : ''}
                  </span>
                </div>
              </div>

              <p className="battle-reason">{battle.reason}</p>
              {battle.turnNote && <p className="battle-turn-note">{battle.turnNote}</p>}
              {battle.totalXp > 0 && (
                <p className="battle-xp-gain">
                  Battle XP +{battle.totalXp}
                  {earnedBadges.length > 0 ? ` (care badges add +${earnedBadges.length * 10}%)` : ''}.
                </p>
              )}

              <div className="battle-versus">
                <FighterCard
                  fighter={replayPlayer}
                  hp={replayPlayer?.hp}
                  art={tokenById.get(replayPlayer?.tokenId)?.image}
                  side="player"
                />
                <span className="battle-vs">VS</span>
                <FighterCard
                  fighter={replayEnemy}
                  hp={replayEnemy?.hp}
                  art={tokenById.get(replayEnemy?.tokenId)?.image}
                  side="enemy"
                />
              </div>

              {battle.progress && (
                <div className="battle-roster">
                  <span>{battle.progress.wins}W · {battle.progress.losses}L</span>
                  <span>Streak {battle.progress.streak}</span>
                  <span>Best streak {battle.progress.bestStreak}</span>
                  <span>Total XP {battle.progress.xp}</span>
                </div>
              )}

              <ChainStatus
                chain={battle.chain}
                config={config}
                onRetry={() => retryChain(battle.players?.[0]?.tokenId || selectedId)}
                retrying={retrying}
              />
              {battle.seedReward?.error && (
                <div className="battle-chain is-failed">
                  <span>HSED reward failed: {battle.seedReward.error}</span>
                </div>
              )}

              <ol className="battle-log" aria-label="Battle log">
                {battle.log.map((line, index) => (
                  <li key={`${line.round}-${index}`} className={`side-${line.side}`}>
                    <b>R{line.round}</b> {line.text}
                  </li>
                ))}
              </ol>

              <div className="battle-result-actions">
                <button
                  type="button"
                  className="btn btn-ink"
                  onClick={backToLobby}
                >
                  Back to lobby
                </button>
                <button
                  type="button"
                  className="btn btn-lime"
                  onClick={startFight}
                  disabled={busy || cooldown.cooling}
                >
                  {cooldown.cooling
                    ? `Resting ${restLabel(cooldown.ms)}`
                    : busy
                      ? 'Starting…'
                      : mode === 'practice'
                        ? 'Practice again'
                        : mode === 'daily'
                          ? 'Try the puzzle again'
                          : 'Fight again'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
