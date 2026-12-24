import { useEffect, useMemo, useState } from 'react';
import { levelForXp } from './mastery.js';

const pad = (n) => String(n).padStart(3, '0');

function shortAddress(address, head = 6, tail = 4) {
  if (!address) return '';
  return `${address.slice(0, head)}…${address.slice(-tail)}`;
}

function formatSeeds(value) {
  return Math.max(0, Math.floor(Number(value) || 0)).toLocaleString('en-US');
}

function ordinal(place) {
  const n = Number(place) || 0;
  if (n === 1) return '1st';
  if (n === 2) return '2nd';
  if (n === 3) return '3rd';
  return `${n}th`;
}

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Royal time shown on the site, always in UTC. */
function weekLabel(startAt) {
  const date = new Date(startAt);
  if (!Number.isFinite(date.getTime())) return '';
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mm = String(date.getUTCMinutes()).padStart(2, '0');
  return `${WEEKDAYS[date.getUTCDay()]} ${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()} · ${hh}:${mm} UTC`;
}

function countdownLabel(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

async function fetchRoyal(address) {
  const query = address ? `?address=${encodeURIComponent(address)}` : '';
  const response = await fetch(`/api/royal${query}`, { cache: 'no-store' });
  let payload = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    throw new Error(payload?.error?.message || 'The Weekly Royal could not load. Please try again.');
  }
  return payload;
}

export default function Royal({
  tokens = [],
  ownedIds = [],
  progress = {},
  mastery = {},
  address = null,
  connecting = false,
  config = null,
  onConnect,
  onAdopt,
  signGroup,
}) {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [notice, setNotice] = useState(null);
  const [selectedId, setSelectedId] = useState(null);
  const [busy, setBusy] = useState(false);
  const [busyLabel, setBusyLabel] = useState('');
  const [refreshTick, setRefreshTick] = useState(0);
  const [clock, setClock] = useState(() => Date.now());

  useEffect(() => {
    const timer = window.setInterval(() => setClock(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let live = true;
    setLoading(true);
    setError(null);
    setNotice(null);
    fetchRoyal(address)
      .then((payload) => {
        if (!live) return;
        setData(payload);
        setLoading(false);
      })
      .catch((err) => {
        if (!live) return;
        setError(err?.message || 'The Weekly Royal could not load. Please try again.');
        setLoading(false);
      });
    return () => {
      live = false;
    };
  }, [address, refreshTick]);

  const tokenById = useMemo(() => {
    const map = new Map();
    for (const token of tokens || []) map.set(token.id, token);
    return map;
  }, [tokens]);

  const owned = useMemo(() => {
    const ids = new Set(ownedIds || []);
    return (tokens || []).filter((token) => ids.has(token.id));
  }, [tokens, ownedIds]);

  useEffect(() => {
    if (!data) return;
    const ids = new Set(ownedIds || []);
    const mine = data.myEntry?.tokenId;
    if (mine && ids.has(mine)) {
      setSelectedId(mine);
    } else if (!selectedId || !ids.has(selectedId)) {
      setSelectedId(ownedIds?.[0] || null);
    }
    // Pick a sensible default only when the week, entry or owned cards change.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.weekKey, data?.myEntry?.tokenId, ownedIds]);

  const selected = owned.find((token) => token.id === selectedId) || null;
  const cardEntry = selected ? progress?.[selected.id] : null;
  const selectedXp = selected
    ? Math.max(Number(cardEntry?.xp) || 0, Number(mastery?.[selected.id]) || 0)
    : 0;
  const selectedInfo = levelForXp(selectedXp);
  const myEntry = data?.myEntry || null;
  const isSameEntry = Boolean(myEntry && selectedId && myEntry.tokenId === selectedId);
  const lockMs = data?.lockAt ? Date.parse(data.lockAt) : NaN;
  const remaining = Number.isFinite(lockMs) ? lockMs - clock : 0;
  const latest = data?.history?.[0] || null;
  const explorer = config?.network?.explorerBase || null;
  const threshold = Math.max(1, Number(config?.seeds?.threshold) || 1000);

  const join = async () => {
    if (!address || !selectedId || busy) return;
    if (typeof signGroup !== 'function') {
      setError('Reconnect your wallet to sign the Royal entry.');
      return;
    }
    setBusy(true);
    setBusyLabel('Preparing…');
    setError(null);
    setNotice(null);
    const hadEntry = Boolean(myEntry);
    const cardId = selectedId;
    try {
      const prepared = await fetch('/api/royal/prepare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, tokenId: cardId }),
      });
      let prepPayload = null;
      try {
        prepPayload = await prepared.json();
      } catch {
        prepPayload = null;
      }
      if (!prepared.ok) {
        throw new Error(prepPayload?.error?.message || 'Could not prepare the Royal entry. Please try again.');
      }
      setBusyLabel('Approve in your wallet…');
      let signed;
      try {
        signed = await signGroup(
          prepPayload,
          address,
          hadEntry ? 'Change your Weekly Royal card' : 'Enter the Weekly Royal'
        );
      } catch (signErr) {
        const text = `${signErr?.data?.type || ''} ${signErr?.type || ''} ${signErr?.message || ''}`.toLowerCase();
        if (/cancel|reject|declin|denied|modal_closed|closed by|user closed/.test(text)) {
          setNotice('Wallet approval cancelled. Your Royal card is unchanged.');
          return;
        }
        throw new Error(signErr?.message || 'The wallet could not sign the Royal entry. Please try again.');
      }
      if (!Array.isArray(signed) || !signed[0]) {
        throw new Error('The wallet did not return a signature. Please try again.');
      }
      setBusyLabel('Saving…');
      const response = await fetch('/api/royal/enter', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ address, tokenId: cardId, signedTxn: signed[0] }),
      });
      let payload = null;
      try {
        payload = await response.json();
      } catch {
        payload = null;
      }
      if (!response.ok) {
        throw new Error(payload?.error?.message || 'Could not join the Weekly Royal. Please try again.');
      }
      setData(payload);
      setNotice(hadEntry ? 'Your Royal card is changed.' : 'You are in this week’s Royal.');
    } catch (err) {
      setError(err?.message || 'Could not join the Weekly Royal. Please try again.');
    } finally {
      setBusy(false);
      setBusyLabel('');
    }
  };

  return (
    <section className="royal" aria-labelledby="royal-title">
      <div className="battle-head royal-head">
        <span className="kicker">Weekly Battle Royal</span>
        <h2 id="royal-title">One card. One arena. Weekly HSED prizes.</h2>
        <p className="section-lead">
          Every week, card holders enter one card for free. Entries open every Tuesday at 22:20 UTC
          and lock the next Tuesday at 22:20 UTC. All times on this site are shown in UTC. When entries
          lock, the server runs one Battle Royal with every entered card at its real level. The last
          card standing wins. At least {data?.minEntries ?? 2} entries are needed to run the week.
        </p>
      </div>

      {error && (
        <div className="notice notice-error battle-notice" role="alert">
          {error}
        </div>
      )}
      {notice && (
        <div className="notice battle-notice" role="status">
          {notice}
        </div>
      )}

      {loading && !data && <p className="royal-loading">Loading this week&apos;s Royal…</p>}

      {!loading && !data && !error && (
        <div className="empty-state battle-empty">
          <h3>The Weekly Royal could not load.</h3>
          <p>Refresh the page to try again.</p>
        </div>
      )}

      {data && (
        <>
          <div className="royal-week">
            <div className="royal-week-cell">
              <span className="label">Week opens (UTC)</span>
              <strong>{weekLabel(data.startAt)}</strong>
            </div>
            <div className="royal-week-cell">
              <span className="label">Entries lock in</span>
              <strong>{remaining > 0 ? countdownLabel(remaining) : 'Locking…'}</strong>
              <small>{weekLabel(data.lockAt)}</small>
            </div>
            <div className="royal-week-cell">
              <span className="label">Entries</span>
              <strong>{data.entryCount}</strong>
            </div>
            <button
              type="button"
              className="btn btn-ink btn-sm"
              onClick={() => setRefreshTick((n) => n + 1)}
              disabled={loading}
            >
              {loading ? 'Loading…' : 'Refresh'}
            </button>
          </div>

          <ol className="royal-prizes" aria-label="Weekly prizes">
            {(data.prizes || []).map((amount, index) => (
              <li key={amount} className={`royal-prize place-${index + 1}`}>
                <span className="royal-prize-place">{ordinal(index + 1)}</span>
                <strong>{formatSeeds(amount)}</strong>
                <span>HSED</span>
              </li>
            ))}
          </ol>
          <p className="royal-note">
            Prizes go to the wallet seed balance, 1 seed = 1 HSED token. You can withdraw when your
            unclaimed balance reaches {formatSeeds(threshold)} seeds. Entry is free. One entry per
            wallet.
          </p>

          {owned.length === 0 ? (
            <div className="empty-state battle-empty">
              <h3>{address ? 'No Royal cards yet.' : 'Connect a wallet to join the Royal.'}</h3>
              <p>
                {address
                  ? 'Adopt a Toke Pal first, then come back and enter it in the Weekly Royal.'
                  : 'Connect a wallet that holds a Toke Pal to enter.'}
              </p>
              {address ? (
                <button type="button" className="btn btn-lime btn-sm" onClick={() => onAdopt?.()}>
                  Adopt a pal
                </button>
              ) : (
                <button
                  type="button"
                  className="btn btn-lime btn-sm"
                  onClick={() => onConnect?.()}
                  disabled={connecting}
                >
                  {connecting ? 'Connecting…' : 'Connect wallet'}
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="battle-picker" role="listbox" aria-label="Choose a card for the Royal">
                {owned.map((token) => {
                  const entry = progress?.[token.id];
                  const xp = Math.max(Number(entry?.xp) || 0, Number(mastery?.[token.id]) || 0);
                  const info = levelForXp(xp);
                  const active = token.id === selectedId;
                  const entered = myEntry?.tokenId === token.id;
                  return (
                    <button
                      key={token.id}
                      type="button"
                      role="option"
                      aria-selected={active}
                      className={`battle-card ${active ? 'is-active' : ''}`}
                      onClick={() => {
                        setSelectedId(token.id);
                        setNotice(null);
                      }}
                    >
                      <img src={token.thumb || token.image} alt="" width="64" height="64" loading="lazy" />
                      {token.holo && <span className="battle-card-holo">★ HOLO</span>}
                      <strong>{token.pal}</strong>
                      <span>
                        #{pad(token.id)} · Lv {info.level}
                        {entered ? ' · In' : ''}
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
                      <span className="label">Your Royal card · #{pad(selected.id)}</span>
                      <h3>{selected.pal}</h3>
                      <p>
                        {selected.strain} · {selected.hangout} · {selected.finish}
                      </p>
                      <div className="battle-stats">
                        <span>
                          Level {selectedInfo.level} · {selectedInfo.title}
                        </span>
                        <span>Mastery XP {selectedInfo.xp}</span>
                        <span>Chill {selected.stats?.chill ?? 0}</span>
                        <span>Munchies {selected.stats?.munchies ?? 0}</span>
                        <span>Giggles {selected.stats?.giggles ?? 0}</span>
                        <span>Zoomies {selected.stats?.zoomies ?? 0}</span>
                      </div>
                      <div className="mastery-track" aria-hidden="true">
                        <div className="mastery-fill" style={{ width: `${selectedInfo.pct}%` }} />
                      </div>
                    </div>
                  </div>

                  <div className="battle-start">
                    <p>
                      Your card fights at its real level: <strong>Lv {selectedInfo.level}</strong>. Its
                      stats, strain bonus and Signature Move set its power in the arena.
                    </p>
                    <p>
                      You can change your card any time before Tuesday 22:20 UTC. The server checks that
                      your wallet holds the card when you join and again at the lock. A sold card is
                      removed before the fight.
                    </p>
                    {myEntry && (
                      <p className="royal-entry-note">
                        Your entry: {myEntry.pal} #{pad(myEntry.tokenId)} (Lv {myEntry.level}).
                        {myEntry.tokenId !== selectedId
                          ? ' Pick another card and save to change it.'
                          : ' This is your card for this week.'}
                      </p>
                    )}
                    {!address ? (
                      <button
                        type="button"
                        className="btn btn-pink"
                        onClick={() => onConnect?.()}
                        disabled={connecting}
                      >
                        {connecting ? 'Connecting…' : 'Connect wallet to join'}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-pink"
                        onClick={join}
                        disabled={busy || !data.open || isSameEntry}
                      >
                        {isSameEntry
                          ? 'Entry saved'
                          : busy
                            ? busyLabel || 'Approve in your wallet…'
                            : myEntry
                              ? 'Change to this card'
                              : 'Join Weekly Royal'}
                      </button>
                    )}
                    <p className="royal-fine">
                      Free entry. One entry per wallet. No battle rest needed. Your wallet signs a
                      0 ALGO message to confirm the entry. Nothing is sent to the network.
                    </p>
                  </div>
                </div>
              )}
            </>
          )}

          <div className="royal-board">
            <div className="royal-panel">
              <h3>This week&apos;s entries</h3>
              {data.entries.length === 0 ? (
                <p className="leader-empty">No entries yet. Be the first to join.</p>
              ) : (
                <ol className="royal-list">
                  {data.entries.map((entry) => {
                    const token = tokenById.get(entry.tokenId);
                    const art = token?.thumb || token?.image || '';
                    const you = Boolean(address) && entry.address === address;
                    return (
                      <li key={entry.address} className={`royal-row ${you ? 'is-you' : ''}`}>
                        <span className="royal-row-art">
                          {art ? <img src={art} alt="" width="36" height="36" loading="lazy" /> : null}
                        </span>
                        <span className="royal-row-main">
                          <strong>
                            {entry.pal} <span>#{pad(entry.tokenId)}</span>
                          </strong>
                          <span>Lv {entry.level}</span>
                        </span>
                        <span className="royal-row-wallet">
                          {explorer ? (
                            <a
                              href={`${explorer}/address/${entry.address}/`}
                              target="_blank"
                              rel="noreferrer"
                              title={entry.address}
                            >
                              {shortAddress(entry.address)}
                            </a>
                          ) : (
                            <b title={entry.address}>{shortAddress(entry.address)}</b>
                          )}
                          {you && <span className="leader-tag">You</span>}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>

            <div className="royal-panel">
              <h3>Last Royal result</h3>
              {!latest ? (
                <p className="leader-empty">
                  No finished Royal yet. The first result lands after entries lock on Tuesday 22:20 UTC.
                </p>
              ) : latest.void ? (
                <p className="leader-empty">
                  Week of {weekLabel(latest.startAt)} did not run: {latest.entryCount}{' '}
                  {latest.entryCount === 1 ? 'entry' : 'entries'} (at least {data.minEntries} needed).
                  No prizes were paid.
                </p>
              ) : (
                <>
                  <p className="royal-result-note">
                    Week of {weekLabel(latest.startAt)} · {latest.entryCount} entries
                  </p>
                  <ol className="royal-list">
                    {(latest.standings || []).slice(0, 5).map((row) => {
                      const token = tokenById.get(row.tokenId);
                      const art = token?.thumb || token?.image || '';
                      const you = Boolean(address) && row.address === address;
                      return (
                        <li
                          key={`${row.place}-${row.address}`}
                          className={`royal-row rank-${row.place} ${you ? 'is-you' : ''}`}
                        >
                          <span className="royal-rank">{row.place}</span>
                          <span className="royal-row-art">
                            {art ? (
                              <img src={art} alt="" width="36" height="36" loading="lazy" />
                            ) : null}
                          </span>
                          <span className="royal-row-main">
                            <strong>
                              {row.pal} <span>#{pad(row.tokenId)}</span>
                            </strong>
                            <span>
                              Lv {row.level} · {shortAddress(row.address)}
                              {you && <span className="leader-tag">You</span>}
                            </span>
                          </span>
                          <span className="royal-payout">
                            +{formatSeeds(row.prize)} <small>HSED</small>
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                  {(latest.payouts || []).some((payout) => !payout.paid) && (
                    <p className="royal-pending">Prize payouts are finishing. Refresh in a moment.</p>
                  )}
                </>
              )}
            </div>
          </div>
        </>
      )}
    </section>
  );
}
