import { useEffect, useMemo, useState } from 'react';
import { BATTLE_COOLDOWN_MINUTES, MASTERY_MAX, battleWinSeedsForLevel, levelForXp, restLabel } from './mastery.js';
import { playSound, unlockSound, readSoundSetting, writeSoundSetting, subscribeSoundSetting } from './sound.js';

const pad = (n) => String(n).padStart(3, '0');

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
  return (
    <div className={classes}>
      {art ? (
        <img key={animKey} src={art} alt="" width="160" height="160" />
      ) : (
        <div key={animKey} className="battle-rival-hidden" aria-hidden="true">?</div>
      )}
      <strong>{fighter?.pal || 'AI rival'}</strong>
      <span>{fighter ? `Lv ${fighter?.level ?? 1} · ${fighter?.strain || 'Unknown strain'}` : 'Mystery pal'}</span>
      {showHp && (
        <>
          <div className="battle-hp" aria-hidden="true">
            <div style={{ width: `${pct}%` }} />
          </div>
          <span className="battle-hp-label">{Math.max(0, Number(hp) || 0)} / {fighter?.maxHp ?? 0} HP</span>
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
}) {
  const label = burstLabel(fx);
  return (
    <div className={`battle-live ${waiting ? 'is-waiting' : 'is-replaying'}`} role="status" aria-live="polite">
      <div className="battle-live-head">
        <div>
          <span className="label">{title}</span>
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
          <a href={`${explorer}/transaction/${chain.txId}`} target="_blank" rel="noreferrer">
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
          <a href={`${explorer}/transaction/${chain.txId}`} target="_blank" rel="noreferrer">
            View transaction →
          </a>
        )}
      </div>
    );
  }
  return (
    <div className="battle-chain">
      <span>Demo battle: progress is saved on this server only. No chain update.</span>
    </div>
  );
}

export default function Battle({
  tokens = [],
  ownedIds = [],
  progress = {},
  mastery = {},
  mode = 'real',
  address = null,
  connecting = false,
  config = null,
  onConnect = null,
  onProgress = null,
  onSeedsReward = null,
  onReloadProgress = null,
}) {
  const owned = useMemo(() => {
    const wanted = new Set(ownedIds || []);
    return tokens.filter((token) => wanted.has(token.id));
  }, [tokens, ownedIds]);

  const [selectedId, setSelectedId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(null);
  const [result, setResult] = useState(null);
  const [retrying, setRetrying] = useState(false);
  const [replay, setReplay] = useState(null);
  const [soundOn, setSoundOnState] = useState(readSoundSetting);
  const [clock, setClock] = useState(() => Date.now());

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
    setResult(null);
    setError(null);
  }, [owned, selectedId]);

  // A battle saved while the node was busy may finish its NFT update a few
  // seconds later. Poll progress and show the confirmed state when it lands.
  useEffect(() => {
    if (!result || !onReloadProgress) return undefined;
    const waitingChain = result.chain?.status === 'pending' || result.chain?.status === 'queued';
    const retryingFailed = result.chain?.status === 'failed' && !retrying;
    if (!waitingChain && !retryingFailed) return undefined;
    const tokenId = result.player?.tokenId;
    const live = tokenId ? progress?.[tokenId]?.chain : null;
    if (live && (live.status === 'confirmed' || live.status === 'failed')) {
      const sameTx = Boolean(result.chain.txId) && live.txId === result.chain.txId;
      const liveAt = live.at ? Date.parse(live.at) : 0;
      const resultAt = result.chain.at ? Date.parse(result.chain.at) : 0;
      const newer = Boolean(live.at) && liveAt >= resultAt;
      const changed =
        live.status !== result.chain.status ||
        live.txId !== result.chain.txId ||
        live.error !== result.chain.error ||
        live.at !== result.chain.at;
      if ((sameTx || newer) && changed) {
        setResult((prev) => (prev ? { ...prev, chain: live } : prev));
        return undefined;
      }
    }
    const timer = setInterval(() => onReloadProgress(mode), waitingChain ? 4000 : 10000);
    return () => clearInterval(timer);
  }, [result, progress, mode, onReloadProgress, retrying]);

  // Play the fight log back as a short animation: hits, crits, heals and
  // HP drops show on the two fighters before the full result appears.
  useEffect(() => {
    if (!replay || replay.done) return undefined;
    const log = replay.log;
    if (replay.index + 1 >= log.length) {
      const timer = setTimeout(() => {
        setReplay((prev) => (prev ? { ...prev, done: true, line: null, fx: null } : prev));
      }, 650);
      return () => clearTimeout(timer);
    }
    const delay = replay.index < 0 ? 550 : replay.stepMs;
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
  const battleUntil = entry?.battleCooldownUntil ? Date.parse(entry.battleCooldownUntil) : NaN;
  const battleCooldownMs = Number.isFinite(battleUntil) && battleUntil > clock ? battleUntil - clock : 0;
  const onCooldown = battleCooldownMs > 0;

  const retryChain = async (tokenId) => {
    if (!tokenId || retrying) return;
    if (mode === 'real' && !address) {
      onConnect?.();
      return;
    }
    setRetrying(true);
    setError(null);
    try {
      const payload = { mode, tokenId, baseUrl: window.location.origin };
      if (mode === 'real') payload.address = address;
      const data = await postJson('/api/progress/chain', payload);
      if (data?.progress) onProgress?.(tokenId, data.progress);
      setResult((prev) => {
        if (!prev) return prev;
        return { ...prev, chain: data?.chain || data?.progress?.chain || prev.chain };
      });
    } catch (err) {
      setError(err.message || 'The NFT update could not be retried. Please try again.');
    } finally {
      setRetrying(false);
    }
  };

  const startReplay = (data) => {
    const log = Array.isArray(data?.log) ? data.log : [];
    if (!log.length || reduceMotion()) {
      setReplay(null);
      return;
    }
    setReplay({
      log,
      index: -1,
      tick: 0,
      playerHp: Number(data.player?.maxHp) || 0,
      enemyHp: Number(data.enemy?.maxHp) || 0,
      line: null,
      fx: null,
      round: 0,
      done: false,
      stepMs: Math.min(560, Math.max(220, 5200 / log.length)),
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

  const fight = async () => {
    if (!selected || busy || onCooldown) return;
    if (mode === 'real' && !address) {
      onConnect?.();
      return;
    }
    unlockSound();
    setBusy(true);
    setError(null);
    setReplay(null);
    try {
      const payload = {
        mode,
        tokenId: selected.id,
        baseUrl: window.location.origin,
      };
      if (mode === 'real') payload.address = address;
      const data = await postJson('/api/battle/fight', payload);
      setResult(data);
      startReplay(data);
      if (data?.progress) onProgress?.(selected.id, data.progress);
      if (data?.seedReward?.amount > 0) onSeedsReward?.(data.seedReward);
    } catch (err) {
      setReplay(null);
      setError(err.message || 'The battle could not finish. Please try again.');
      if (err.code === 'BATTLE_COOLDOWN') onReloadProgress?.(mode);
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="battle" aria-labelledby="battle-title">
      <div className="battle-head">
        <span className="kicker">AI battles</span>
        <h2 id="battle-title">Battle your leveled pals. Win HSED.</h2>
        <p className="section-lead">
                            Sticker Fling levels your cards. Pick a leveled card you own, fight an AI rival, and win
                  HSED. Higher card levels pay more HSED per win. Wins and losses go on the card&apos;s record.
                  Each card rests {BATTLE_COOLDOWN_MINUTES}{' '}
                  minutes between fights. Hologram cards rest half as long. The level cap is {MASTERY_MAX}.
        </p>
      </div>

      {owned.length === 0 ? (
        <div className="empty-state battle-empty">
          <h3>No battle cards yet.</h3>
          <p>
            {mode === 'demo'
              ? 'Adopt a demo pal first, then come back to battle.'
              : address
                ? 'Adopt a Toke Pal first, then come back to battle with it.'
                : 'Connect your wallet and adopt a Toke Pal to start battling.'}
          </p>
          {mode === 'real' && !address && (
            <button type="button" className="btn btn-lime btn-sm" onClick={() => onConnect?.()} disabled={connecting}>
              {connecting ? 'Connecting…' : 'Connect wallet'}
            </button>
          )}
        </div>
      ) : (
        <>
          <div className="battle-picker" role="listbox" aria-label="Choose a card for battle">
            {owned.map((token) => {
              const cardEntry = progress?.[token.id];
              const cardXp = Math.max(Number(cardEntry?.xp) || 0, Number(mastery?.[token.id]) || 0);
              const cardInfo = levelForXp(cardXp);
              const cardUntil = cardEntry?.battleCooldownUntil ? Date.parse(cardEntry.battleCooldownUntil) : NaN;
              const cardCooling = Number.isFinite(cardUntil) && cardUntil > clock;
              const active = token.id === selectedId;
              return (
                <button
                  key={token.id}
                  type="button"
                  role="option"
                  aria-selected={active}
                  className={`battle-card ${active ? 'is-active' : ''} ${cardCooling ? 'is-cooling' : ''}`}
                  onClick={() => {
                    setSelectedId(token.id);
                    setResult(null);
                    setReplay(null);
                    setError(null);
                  }}
                >
                  <img src={token.thumb || token.image} alt="" width="64" height="64" loading="lazy" />
                  {token.holo && <span className="battle-card-holo">★ HOLO</span>}
                  <strong>{token.pal}</strong>
                  <span>
                    #{pad(token.id)} · Lv {cardInfo.level}
                    {cardCooling ? ` · Resting ${restLabel(cardUntil - clock)}` : ''}
                  </span>
                </button>
              );
            })}
          </div>

          {selected && (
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
                    <span>Chill {selected.stats?.chill ?? 0}</span>
                    <span>Munchies {selected.stats?.munchies ?? 0}</span>
                    <span>Giggles {selected.stats?.giggles ?? 0}</span>
                    <span>Zoomies {selected.stats?.zoomies ?? 0}</span>
                  </div>
                  <div className="mastery-track" aria-hidden="true">
                    <div className="mastery-fill" style={{ width: `${info.pct}%` }} />
                  </div>
                  <div className="battle-record">
                    <span>{wins}W · {losses}L</span>
                    <span>Streak {streak}</span>
                    <span>Best streak {bestStreak}</span>
                    <span>Lv {info.level}/{MASTERY_MAX}</span>
                  </div>
                </div>
              </div>

              <div className="battle-start">
                <p>
                  Your pal&apos;s stats, strain, Signature Move and level set its battle power. Level
                  this card in Sticker Fling first, then bring it here.
                </p>
                <p>
                  {mode === 'demo'
                    ? 'Demo battle: the server keeps the record, with no HSED reward, no wallet and no chain update.'
                    : `Win at Lv ${info.level}: +${winReward} HSED added to your wallet seed balance. Rewards grow as the card levels up${nextWinReward === null ? '' : `: Lv ${info.level + 1} pays +${nextWinReward} HSED`}. Loss: no HSED. The server checks your wallet holds this card, and the treasury writes the new record into the NFT.`}
                </p>
                <p>Each card needs {BATTLE_COOLDOWN_MINUTES} minutes between fights. Hologram cards need half that time.</p>
                {onCooldown && (
                  <p className="battle-cooldown" aria-live="polite">
                    This card rests for {restLabel(battleCooldownMs)} before its next battle.
                  </p>
                )}
                {mode === 'real' && !address ? (
                  <button type="button" className="btn btn-pink" onClick={() => onConnect?.()} disabled={connecting}>
                    {connecting ? 'Connecting…' : 'Connect wallet to battle'}
                  </button>
                ) : (
                  <button type="button" className="btn btn-pink" onClick={fight} disabled={busy || onCooldown}>
                    {onCooldown ? `Resting ${restLabel(battleCooldownMs)}` : busy ? 'Fighting…' : 'Fight an AI pal'}
                  </button>
                )}
              </div>
            </div>
          )}

          {busy && selected && (
            <LiveArena
              title="Battle in progress"
              subtitle="Fighting the AI rival"
              waiting
              player={{ pal: selected.pal, level: info.level, strain: selected.strain, move: selected.move }}
              playerArt={selected.image || selected.thumb}
              callout="Running the fight. This can take a moment."
              soundOn={soundOn}
              onToggleSound={toggleSound}
            />
          )}

          {error && <div className="notice notice-error battle-notice" role="alert">{error}</div>}

          {result && !busy && replay && !replay.done && (
            <LiveArena
              title="Battle in progress"
              subtitle={replay.round ? `Round ${replay.round}` : 'Get ready'}
              player={result.player}
              playerHp={replay.playerHp}
              playerArt={tokens[result.player.tokenId - 1]?.image}
              enemy={result.enemy}
              enemyHp={replay.enemyHp}
              enemyArt={tokens[result.enemy.tokenId - 1]?.image}
              fx={replay.fx}
              animKey={replay.tick}
              callout={replay.line || 'The pals step into the arena.'}
              onSkip={skipReplay}
              soundOn={soundOn}
              onToggleSound={toggleSound}
            />
          )}

          {result && !busy && !(replay && !replay.done) && (
            <div className={`battle-result ${result.won ? 'is-win' : 'is-loss'}`} role="status">
              <div className="battle-result-head">
                <div>
                  <span className="label">Battle result</span>
                  <h3>{result.won ? 'You win!' : 'You lost.'}</h3>
                </div>
                <div className="battle-gain">
                  <strong>
                    {result.seedReward?.amount > 0 ? `+${result.seedReward.amount} HSED` : 'No HSED'}
                  </strong>
                  <span>
                    Lv {result.progress.level} · {result.progress.title}
                    {result.seedReward?.balance !== null && result.seedReward?.balance !== undefined
                      ? ` · Seed balance ${result.seedReward.balance}`
                      : ''}
                  </span>
                </div>
              </div>

              <div className="battle-versus">
                <FighterCard
                  fighter={result.player}
                  hp={result.finalHp?.player}
                  art={tokens[result.player.tokenId - 1]?.image}
                  side="player"
                />
                <span className="battle-vs">VS</span>
                <FighterCard
                  fighter={result.enemy}
                  hp={result.finalHp?.enemy}
                  art={tokens[result.enemy.tokenId - 1]?.image}
                  side="enemy"
                />
              </div>

              <div className="battle-roster">
                <span>{result.progress.wins}W · {result.progress.losses}L</span>
                <span>Streak {result.progress.streak}</span>
                <span>Best streak {result.progress.bestStreak}</span>
                <span>Total XP {result.progress.xp}</span>
              </div>

              <ChainStatus
                chain={result.chain}
                config={config}
                onRetry={() => retryChain(result.player?.tokenId || selectedId)}
                retrying={retrying}
              />
              {result.seedReward?.error && (
                <div className="battle-chain is-failed">
                  <span>HSED reward failed: {result.seedReward.error}</span>
                </div>
              )}

              <ol className="battle-log" aria-label="Battle log">
                {result.log.map((line, index) => (
                  <li key={`${line.round}-${index}`} className={`side-${line.side}`}>
                    <b>R{line.round}</b> {line.text}
                  </li>
                ))}
              </ol>

              <div className="battle-result-actions">
                <button type="button" className="btn btn-lime" onClick={fight} disabled={busy || onCooldown}>
                  {onCooldown ? `Resting ${restLabel(battleCooldownMs)}` : busy ? 'Fighting…' : 'Fight again'}
                </button>
              </div>
            </div>
          )}
        </>
      )}
    </section>
  );
}
