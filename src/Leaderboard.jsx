import { useEffect, useMemo, useState } from 'react';

const pad = (n) => String(n).padStart(3, '0');

function shortAddress(address, head = 6, tail = 4) {
  if (!address) return '';
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

async function fetchBoard(mode) {
  const response = await fetch(`/api/leaderboard?mode=${mode}`, { cache: 'no-store' });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error?.message || 'The leaderboard could not load. Please try again.');
  }
  return payload;
}

function HolderLine({ holder, demo, explorer, address }) {
  if (demo) {
    return (
      <span className="leader-holder">
        Holder: <b>Demo box</b>
      </span>
    );
  }
  if (!holder) {
    return (
      <span className="leader-holder">
        Holder: <b>No wallet record</b>
      </span>
    );
  }
  const you = Boolean(address) && holder === address;
  return (
    <span className="leader-holder">
      Holder:{' '}
      {explorer ? (
        <a href={`${explorer}/account/${holder}`} target="_blank" rel="noreferrer" title={holder}>
          {shortAddress(holder)}
        </a>
      ) : (
        <b title={holder}>{shortAddress(holder)}</b>
      )}
      {you && <span className="leader-tag">You</span>}
    </span>
  );
}

export default function Leaderboard({ tokens = [], mode = 'real', config = null, address = null }) {
  const [board, setBoard] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [refreshTick, setRefreshTick] = useState(0);

  const byId = useMemo(() => {
    const map = new Map();
    for (const token of tokens || []) map.set(token.id, token);
    return map;
  }, [tokens]);

  const explorer = config?.network?.explorerBase || null;

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    fetchBoard(mode)
      .then((data) => {
        if (!live) return;
        setBoard(data);
        setLoading(false);
      })
      .catch((err) => {
        if (!live) return;
        setError(err.message || 'The leaderboard could not load. Please try again.');
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [mode, refreshTick]);

  const cards = board?.cards || [];
  const wallets = board?.wallets || [];
  const demo = mode === 'demo';

  return (
    <section className="leaderboard" aria-labelledby="leaders-title">
      <div className="battle-head leader-head">
        <span className="kicker">Leaderboard</span>
        <h2 id="leaders-title">Top cards and their wallet holders.</h2>
        <p className="section-lead">
          Cards are ranked by Mastery XP from Sticker Fling and AI battles. Each card shows the wallet that
          holds it. Wallets are ranked by the total XP of their cards.
          {demo ? ' Demo cards share the demo box.' : ''}
        </p>
        <button
          type="button"
          className="btn btn-ink btn-sm leader-refresh"
          onClick={() => setRefreshTick((n) => n + 1)}
          disabled={loading}
        >
          {loading ? 'Loading…' : 'Refresh'}
        </button>
      </div>

      {error && (
        <div className="notice notice-error battle-notice" role="alert">
          {error}
        </div>
      )}

      {!error && (
        <div className="leader-grid">
          <div className="leader-panel" aria-labelledby="leader-cards-title">
            <h3 id="leader-cards-title">Top cards</h3>
            {loading && !board && <p className="leader-empty">Loading the board…</p>}
            {!loading && !cards.length && (
              <p className="leader-empty">
                No ranked cards yet. Play Sticker Fling or an AI battle to open a card&apos;s record.
              </p>
            )}
            {cards.length > 0 && (
              <ol className="leader-list">
                {cards.map((card) => {
                  const token = byId.get(card.tokenId);
                  const art = token?.thumb || token?.image || '';
                  const you = !demo && address && card.holder === address;
                  return (
                    <li key={card.tokenId} className={`leader-row rank-${card.rank} ${you ? 'is-you' : ''}`}>
                      <span className="leader-rank" aria-label={`Rank ${card.rank}`}>
                        {card.rank}
                      </span>
                      <span className="leader-card-art">
                        {art ? <img src={art} alt="" width="44" height="44" loading="lazy" /> : null}
                      </span>
                      <span className="leader-card-main">
                        <strong>
                          {card.pal} <span>#{pad(card.tokenId)}</span>
                          {card.holo ? ' ★ Holo' : ''}
                        </strong>
                        <span>
                          Lv {card.level} · {card.title}
                        </span>
                        <HolderLine holder={card.holder} demo={demo} explorer={explorer} address={address} />
                      </span>
                      <span className="leader-meta">
                        <span>XP {card.xp}</span>
                        <span>
                          {card.wins}W · {card.losses}L
                        </span>
                        <span>Best streak {card.bestStreak}</span>
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          <div className="leader-panel" aria-labelledby="leader-wallets-title">
            <h3 id="leader-wallets-title">Top wallets</h3>
            {loading && !board && <p className="leader-empty">Loading the board…</p>}
            {!loading && !wallets.length && (
              <p className="leader-empty">
                No wallet records yet. Cards held in real wallets show up here after their first battle or run.
              </p>
            )}
            {wallets.length > 0 && (
              <ol className="leader-list">
                {wallets.map((wallet) => {
                  const key = wallet.demo ? 'demo' : wallet.address;
                  const you = !wallet.demo && address && wallet.address === address;
                  const label = wallet.demo ? 'Demo box' : shortAddress(wallet.address);
                  return (
                    <li key={key} className={`leader-row rank-${wallet.rank} ${you ? 'is-you' : ''}`}>
                      <span className="leader-rank" aria-label={`Rank ${wallet.rank}`}>
                        {wallet.rank}
                      </span>
                      <span className="leader-card-main">
                        <strong>
                          {wallet.demo || !explorer ? (
                            <b title={wallet.address || 'Demo box'}>{label}</b>
                          ) : (
                            <a
                              href={`${explorer}/account/${wallet.address}`}
                              target="_blank"
                              rel="noreferrer"
                              title={wallet.address}
                            >
                              {label}
                            </a>
                          )}
                          {you && <span className="leader-tag">You</span>}
                        </strong>
                        <span>
                          {wallet.cards} {wallet.cards === 1 ? 'card' : 'cards'} · Best Lv {wallet.bestLevel}
                        </span>
                      </span>
                      <span className="leader-meta">
                        <span>XP {wallet.xp}</span>
                        <span>
                          {wallet.wins}W · {wallet.losses}L
                        </span>
                        <span>Best streak {wallet.bestStreak}</span>
                        {wallet.seeds !== null && wallet.seeds !== undefined && <span>Seeds {wallet.seeds}</span>}
                      </span>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
